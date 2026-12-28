import Foundation
import XCTest
@testable import TokmeterBar

private final class SequenceURLProtocol: URLProtocol {
    static var handler: ((URLRequest, Int) -> (Int, [String: String], Data?, Error?))?
    private static var attempt = 0
    private static let lock = NSLock()

    static func reset() {
        lock.lock()
        attempt = 0
        lock.unlock()
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.lock.lock()
        Self.attempt += 1
        let current = Self.attempt
        Self.lock.unlock()

        guard let (status, extraHeaders, data, error) = Self.handler?(request, current) else {
            client?.urlProtocol(self, didFailWithError: URLError(.unknown))
            return
        }
        if let error {
            client?.urlProtocol(self, didFailWithError: error)
            return
        }
        var headers = ["X-Tokmeter-API": "tokmeter-api/1"]
        for (k, v) in extraHeaders {
            headers[k] = v
        }
        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if let data {
            client?.urlProtocol(self, didLoad: data)
        }
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class TokmeterLoaderRecoveryTests: XCTestCase {
    @MainActor
    func testRecoveryDelayUsesShortExponentialBackoffEvenWhenRefreshSecondsIsLarge() {
        XCTAssertEqual(TokmeterLoader.recoveryDelay(attempt: 1, refreshSeconds: 300), 2)
        XCTAssertEqual(TokmeterLoader.recoveryDelay(attempt: 2, refreshSeconds: 300), 4)
        XCTAssertEqual(TokmeterLoader.recoveryDelay(attempt: 3, refreshSeconds: 300), 8)
        XCTAssertEqual(TokmeterLoader.recoveryDelay(attempt: 4, refreshSeconds: 300), 16)
        XCTAssertEqual(TokmeterLoader.recoveryDelay(attempt: 5, refreshSeconds: 300), 30)
        XCTAssertEqual(TokmeterLoader.recoveryDelay(attempt: 5, refreshSeconds: 10), 10)
    }

    @MainActor
    func testShouldReloadOnPopoverOpenDetectsWarmingOfflineStaleAndDayRollover() {
        let loader = TokmeterLoader(startPolling: false)
        let now = Date(timeIntervalSince1970: 1_795_760_000)

        // Fresh healthy state (< 15s old) skips redundant reloads
        loader.isDaemonAlive = true
        loader.isWarming = false
        loader.lastError = nil
        loader.partialStaleSections = []
        loader.lastSuccessfulFetchAt = now.addingTimeInterval(-5)
        XCTAssertFalse(loader.shouldReloadOnPopoverOpen(now: now))

        // Older than 15s reloads
        loader.lastSuccessfulFetchAt = now.addingTimeInterval(-20)
        XCTAssertTrue(loader.shouldReloadOnPopoverOpen(now: now))

        // Reset to fresh and test day rollover (>24h / different calendar day)
        loader.lastSuccessfulFetchAt = now.addingTimeInterval(-86_400)
        XCTAssertTrue(loader.shouldReloadOnPopoverOpen(now: now))

        // Partial failures, errors, warming, or offline trigger reload
        loader.lastSuccessfulFetchAt = now.addingTimeInterval(-2)
        loader.partialStaleSections = ["bar-snapshot"]
        XCTAssertTrue(loader.shouldReloadOnPopoverOpen(now: now))

        loader.partialStaleSections = []
        loader.lastError = "Network lost"
        XCTAssertTrue(loader.shouldReloadOnPopoverOpen(now: now))

        loader.lastError = nil
        loader.isWarming = true
        XCTAssertTrue(loader.shouldReloadOnPopoverOpen(now: now))

        loader.isWarming = false
        loader.isDaemonAlive = false
        XCTAssertTrue(loader.shouldReloadOnPopoverOpen(now: now))
    }

    @MainActor
    func testDaemonEventStreamParsesPushEventsAndIgnoresOtherFrames() {
        let warmed = DaemonEventStream.parseEvent(
            from: #"{"type":"daemon_event","event":"core_warmed","computedAt":1795760000000,"localDate":"2026-11-27"}"#
        )
        XCTAssertEqual(
            warmed,
            DaemonPushEvent(type: "daemon_event", event: "core_warmed", computedAt: 1_795_760_000_000, localDate: "2026-11-27")
        )
        XCTAssertNil(DaemonEventStream.parseEvent(from: #"{"type":"ack","success":true}"#))
        XCTAssertNil(DaemonEventStream.parseEvent(from: "not json"))
    }

    func testDaemonClientRetriesOnceOnTransientNetworkConnectionLost() async throws {
        SequenceURLProtocol.reset()
        SequenceURLProtocol.handler = { request, attempt in
            XCTAssertEqual(request.timeoutInterval, DaemonClient.fastGetTimeout)
            if attempt == 1 {
                return (0, [:], nil, URLError(.networkConnectionLost))
            }
            let payload = #"{"ready":true,"warming":false,"apiVersion":1}"#
            return (200, [:], Data(payload.utf8), nil)
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [SequenceURLProtocol.self]
        let client = DaemonClient(pidPaths: [], tokenPaths: [], session: URLSession(configuration: cfg))

        let ready = try await client.fetchReady()
        XCTAssertTrue(ready.ready)
        XCTAssertEqual(ready.apiVersion, 1)
    }

    func testBarSnapshotResponseDecodesWithAndWithoutRefreshingMetadata() throws {
        let legacyJSON = #"{"daily":[],"models":[],"todayModels":[],"sessions":[],"todayProjects":[],"partialErrors":[]}"#
        let legacy = try JSONDecoder().decode(BarSnapshotResponse.self, from: Data(legacyJSON.utf8))
        XCTAssertNil(legacy.refreshing)
        XCTAssertNil(legacy.computedAt)

        let liveJSON = #"{"daily":[],"models":[],"todayModels":[],"sessions":[],"todayProjects":[],"partialErrors":[],"refreshing":true,"computedAt":1795760000123}"#
        let live = try JSONDecoder().decode(BarSnapshotResponse.self, from: Data(liveJSON.utf8))
        XCTAssertEqual(live.refreshing, true)
        XCTAssertEqual(live.computedAt, 1_795_760_000_123)
    }

    @MainActor
    func testDaemonPhaseStaysLiveWhenWarmingWithExistingFreshData() {
        let loader = TokmeterLoader(startPolling: false)
        loader.isDaemonAlive = true
        loader.isWarming = true
        loader.hasFreshData = false
        XCTAssertTrue(loader.showWarmingSkeleton)
        XCTAssertEqual(loader.daemonPhase, .warming)

        loader.hasFreshData = true
        XCTAssertFalse(loader.showWarmingSkeleton)
        XCTAssertEqual(loader.daemonPhase, .live)
    }

    @MainActor
    func testDaemonEventStreamDoesNotRetainSelfAcrossStartStopCycle() async {
        var stream: DaemonEventStream? = DaemonEventStream(
            wsURL: URL(string: "ws://127.0.0.1:1")!,
            tokenProvider: { _ in nil },
            onEvent: { _ in }
        )
        let weakStream: () -> DaemonEventStream? = { [weak stream] in stream }
        stream?.start()
        try? await Task.sleep(nanoseconds: 30_000_000)
        stream?.stop()
        stream = nil
        await Task.yield()
        XCTAssertNil(weakStream())
    }

    func testFetchDailyWithMetadataParsesFreshnessHeaders() async throws {
        SequenceURLProtocol.reset()
        SequenceURLProtocol.handler = { request, _ in
            XCTAssertEqual(request.url?.path, "/api/daily")
            let body = #"[{"date":"2026-11-24","totalTokens":12000,"inputTokens":3000,"outputTokens":900,"cacheReadTokens":7500,"cacheWriteTokens":400,"reasoningTokens":200,"cost":3.25,"records":14}]"#
            return (
                200,
                [
                    "x-tokmeter-computed-at": "1795760000123",
                    "X-Tokmeter-Refreshing": "true",
                    "x-tokmeter-refresh-failed": "true",
                ],
                Data(body.utf8),
                nil
            )
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [SequenceURLProtocol.self]
        let client = DaemonClient(pidPaths: [], tokenPaths: [], session: URLSession(configuration: cfg))

        let result = try await client.fetchDailyWithMetadata()
        XCTAssertEqual(result.days.count, 1)
        XCTAssertEqual(result.days.first?.date, "2026-11-24")
        XCTAssertEqual(result.computedAt, 1_795_760_000_123)
        XCTAssertTrue(result.refreshing)
        XCTAssertTrue(result.refreshFailed)
    }

    @MainActor
    func testLoadPhase2LegacyPropagatesDailyHeadersPreservesValidDataAndTriggersFollowUp() async throws {
        let originalDelay = TokmeterLoader.dailyRefreshFollowUpDelay
        TokmeterLoader.dailyRefreshFollowUpDelay = 0.05
        defer { TokmeterLoader.dailyRefreshFollowUpDelay = originalDelay }

        let quickJSON = """
        {
          "ready": true,
          "stats": {
            "totalTokens": 12000, "totalCost": 3.25, "inputTokens": 3000, "outputTokens": 900,
            "cacheReadTokens": 7500, "cacheWriteTokens": 400, "reasoningTokens": 200,
            "totalRecords": 14, "projects": 1, "models": 1, "providers": 1,
            "activeDays": 1, "longestStreak": 1, "firstUsed": 1763300000000, "lastUsed": 1764003600000
          }
        }
        """
        let dailyJSON = #"[{"date":"2026-11-24","totalTokens":12000,"inputTokens":3000,"outputTokens":900,"cacheReadTokens":7500,"cacheWriteTokens":400,"reasoningTokens":200,"cost":3.25,"records":14}]"#

        var dailyCallCount = 0
        SequenceURLProtocol.reset()
        SequenceURLProtocol.handler = { request, _ in
            switch request.url?.path {
            case "/api/quick":
                return (200, [:], Data(quickJSON.utf8), nil)
            case "/api/bar-snapshot":
                return (404, [:], Data("{}".utf8), nil)
            case "/api/daily":
                dailyCallCount += 1
                if dailyCallCount == 1 {
                    return (
                        200,
                        [
                            "X-Tokmeter-Computed-At": "1795760000100",
                            "X-Tokmeter-Refreshing": "true",
                            "X-Tokmeter-Refresh-Failed": "true",
                        ],
                        Data(dailyJSON.utf8),
                        nil
                    )
                } else {
                    return (
                        200,
                        [
                            "X-Tokmeter-Computed-At": "1795760000900",
                            "X-Tokmeter-Refreshing": "false",
                            "X-Tokmeter-Refresh-Failed": "false",
                        ],
                        Data(dailyJSON.utf8),
                        nil
                    )
                }
            default:
                return (404, [:], Data("{}".utf8), nil)
            }
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [SequenceURLProtocol.self]
        let client = DaemonClient(pidPaths: [], tokenPaths: [], session: URLSession(configuration: cfg))
        let loader = TokmeterLoader(client: client, startPolling: false)

        await loader.loadData()

        XCTAssertEqual(dailyCallCount, 1)
        XCTAssertEqual(loader.allDaily.count, 1)
        XCTAssertEqual(loader.recentDaily.count, 1)
        XCTAssertEqual(loader.dailyComputedAt, 1_795_760_000_100)
        XCTAssertTrue(loader.isRefreshingHistory)
        XCTAssertTrue(loader.dailyRefreshFailed)
        XCTAssertTrue(loader.partialStaleSections.contains("refresh"))

        // Follow-up re-poll should fire automatically and transition refreshing -> false
        // while keeping valid daily records intact even after a prior refresh failure.
        for _ in 0..<20 where dailyCallCount < 2 {
            try? await Task.sleep(nanoseconds: 25_000_000)
        }
        try? await Task.sleep(nanoseconds: 30_000_000)

        XCTAssertGreaterThanOrEqual(dailyCallCount, 2)
        XCTAssertEqual(loader.allDaily.count, 1)
        XCTAssertEqual(loader.recentDaily.count, 1)
        XCTAssertEqual(loader.dailyComputedAt, 1_795_760_000_900)
        XCTAssertFalse(loader.isRefreshingHistory)
        XCTAssertFalse(loader.dailyRefreshFailed)
    }

    func testDaemonClientMapsURLErrorTimedOutToDaemonErrorTimedOut() async {
        SequenceURLProtocol.reset()
        SequenceURLProtocol.handler = { _, _ in
            (0, [:], nil, URLError(.timedOut))
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [SequenceURLProtocol.self]
        let client = DaemonClient(pidPaths: [], tokenPaths: [], session: URLSession(configuration: cfg))

        do {
            _ = try await client.fetchQuick()
            XCTFail("Expected DaemonError.timedOut")
        } catch DaemonError.timedOut {
            // Expected
        } catch {
            XCTFail("Expected DaemonError.timedOut, got \(error)")
        }
    }

    @MainActor
    func testTimeoutWithFreshDataKeepsLiveStateAndShowsDelayedHeroPill() async {
        let quickJSON = """
        {
          "ready": true,
          "stats": {
            "totalTokens": 12000, "totalCost": 3.25, "inputTokens": 3000, "outputTokens": 900,
            "cacheReadTokens": 7500, "cacheWriteTokens": 400, "reasoningTokens": 200,
            "totalRecords": 14, "projects": 1, "models": 1, "providers": 1,
            "activeDays": 1, "longestStreak": 1, "firstUsed": 1763300000000, "lastUsed": 1764003600000
          }
        }
        """
        var shouldTimeOut = false
        SequenceURLProtocol.reset()
        SequenceURLProtocol.handler = { request, _ in
            if shouldTimeOut {
                return (0, [:], nil, URLError(.timedOut))
            }
            if request.url?.path == "/api/quick" {
                return (200, [:], Data(quickJSON.utf8), nil)
            }
            return (404, [:], Data("{}".utf8), nil)
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [SequenceURLProtocol.self]
        let client = DaemonClient(pidPaths: [], tokenPaths: [], session: URLSession(configuration: cfg))
        let loader = TokmeterLoader(client: client, startPolling: false)

        // Initial healthy load
        await loader.loadData()
        XCTAssertTrue(loader.isDaemonAlive)
        XCTAssertTrue(loader.hasFreshData)
        XCTAssertFalse(loader.isDaemonDelayed)

        // Timeout should preserve live state & fresh data, marking delayed instead of offline
        shouldTimeOut = true
        await loader.loadData()
        XCTAssertTrue(loader.isDaemonAlive)
        XCTAssertTrue(loader.hasFreshData)
        XCTAssertTrue(loader.isDaemonDelayed)
        XCTAssertEqual(loader.consecutiveTimeouts, 1)
        XCTAssertNil(loader.lastError)
        XCTAssertEqual(loader.daemonPhase, .live)

        let header = HeroHeader(
            loader: loader,
            theme: .terminal,
            breathToggle: false,
            isVisible: true,
            showCachePanel: .constant(false)
        )
        XCTAssertEqual(header.resolvedStatusKind, .delayed)

        // Recovery clears delayed flag and timeout counter
        shouldTimeOut = false
        await loader.loadData()
        XCTAssertFalse(loader.isDaemonDelayed)
        XCTAssertEqual(loader.consecutiveTimeouts, 0)
        XCTAssertEqual(loader.daemonPhase, .live)
    }

    func testBarSnapshotResponseDecodesWithAndWithoutCatchupProgress() throws {
        let withoutJSON = #"{"daily":[],"models":[],"todayModels":[],"sessions":[],"todayProjects":[],"partialErrors":[]}"#
        let without = try JSONDecoder().decode(BarSnapshotResponse.self, from: Data(withoutJSON.utf8))
        XCTAssertNil(without.catchup)

        let withJSON = #"{"daily":[],"models":[],"todayModels":[],"sessions":[],"todayProjects":[],"partialErrors":[],"catchup":{"active":true,"sealed":3,"total":10,"gapStart":"2026-12-17","through":"2026-12-26"}}"#
        let withCatchup = try JSONDecoder().decode(BarSnapshotResponse.self, from: Data(withJSON.utf8))
        XCTAssertEqual(
            withCatchup.catchup,
            CatchupProgress(active: true, sealed: 3, total: 10, gapStart: "2026-12-17", through: "2026-12-26")
        )
    }

    @MainActor
    func testLoaderTracksAndClearsCatchupProgress() async {
        let originalDelay = TokmeterLoader.dailyRefreshFollowUpDelay
        TokmeterLoader.dailyRefreshFollowUpDelay = 0.05
        defer { TokmeterLoader.dailyRefreshFollowUpDelay = originalDelay }

        let quickJSON = """
        {
          "ready": true,
          "stats": {
            "totalTokens": 12000, "totalCost": 3.25, "inputTokens": 3000, "outputTokens": 900,
            "cacheReadTokens": 7500, "cacheWriteTokens": 400, "reasoningTokens": 200,
            "totalRecords": 14, "projects": 1, "models": 1, "providers": 1,
            "activeDays": 1, "longestStreak": 1, "firstUsed": 1763300000000, "lastUsed": 1764003600000
          }
        }
        """
        var snapCount = 0
        SequenceURLProtocol.reset()
        SequenceURLProtocol.handler = { request, _ in
            if request.url?.path == "/api/quick" {
                return (200, [:], Data(quickJSON.utf8), nil)
            }
            if request.url?.path == "/api/bar-snapshot" {
                snapCount += 1
                let body = snapCount == 1
                    ? #"{"daily":[],"models":[],"todayModels":[],"sessions":[],"todayProjects":[],"partialErrors":[],"catchup":{"active":true,"sealed":2,"total":5,"gapStart":"2026-12-22","through":"2026-12-26"}}"#
                    : #"{"daily":[],"models":[],"todayModels":[],"sessions":[],"todayProjects":[],"partialErrors":[]}"#
                return (200, [:], Data(body.utf8), nil)
            }
            return (404, [:], Data("{}".utf8), nil)
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [SequenceURLProtocol.self]
        let client = DaemonClient(pidPaths: [], tokenPaths: [], session: URLSession(configuration: cfg))
        let loader = TokmeterLoader(client: client, startPolling: false)

        await loader.loadData()
        XCTAssertEqual(
            loader.catchupProgress,
            CatchupProgress(active: true, sealed: 2, total: 5, gapStart: "2026-12-22", through: "2026-12-26")
        )
        XCTAssertTrue(loader.shouldReloadOnPopoverOpen())

        // Follow-up poll clears catchupProgress even without WS events.
        for _ in 0..<20 where loader.catchupProgress != nil {
            try? await Task.sleep(nanoseconds: 25_000_000)
        }
        XCTAssertGreaterThanOrEqual(snapCount, 2)
        XCTAssertNil(loader.catchupProgress)
    }

    @MainActor
    func testPanelVisibilityDropsToFalseWhenWindowOrdersOut() async {
        PanelVisibility.treatOffscreenAsVisibleForTests = false
        let visibility = PanelVisibility(managesWindowFrame: false)
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 200, height: 200),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        visibility.attach(to: window)
        // Simulate MenuBarExtra ordering out right after didResignKeyNotification.
        window.orderFront(nil)
        visibility.isVisible = true
        NotificationCenter.default.post(name: NSWindow.didResignKeyNotification, object: window)
        window.orderOut(nil)
        try? await Task.sleep(nanoseconds: 80_000_000)
        XCTAssertFalse(visibility.isVisible)
        visibility.detach()
    }
}
