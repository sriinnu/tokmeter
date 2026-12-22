import AppKit
import SwiftUI
import XCTest
@testable import TokmeterBar

private final class AgentMockURLProtocol: URLProtocol {
    static var handler: ((URLRequest) -> (Int, Data?, Error?))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let (status, data, error) = Self.handler?(request) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        if let error {
            client?.urlProtocol(self, didFailWithError: error)
            return
        }
        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["X-Tokmeter-API": "tokmeter-api/1"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if let data {
            client?.urlProtocol(self, didLoad: data)
        }
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class AgentBoardAndCelestialTests: XCTestCase {
    private func makeNode(
        id: String,
        agentId: String,
        parentId: String? = nil,
        provider: String = "claude-code",
        project: String = "sample-proj",
        name: String? = nil,
        role: String? = nil,
        group: String? = nil,
        isSubagent: Bool = false,
        tokens: Int = 1000,
        cost: Double = 1.0,
        responses: Int = 2,
        cacheRead: Int = 500,
        cacheWrite: Int = 100,
        input: Int = 400,
        subtreeCost: Double? = nil
    ) -> AgentAttributionNode {
        let denom = input + cacheRead + cacheWrite
        let eff = denom > 0 ? Double(cacheRead) / Double(denom) : 0
        let miss = denom > 0 ? 1.0 - eff : 0
        return AgentAttributionNode(
            id: id,
            agentId: agentId,
            parentId: parentId,
            provider: provider,
            project: project,
            name: name,
            role: role,
            group: group,
            isSubagent: isSubagent,
            models: ["claude-sonnet-4-6"],
            inputTokens: input,
            outputTokens: max(0, tokens - denom),
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheWrite,
            reasoningTokens: 0,
            totalTokens: tokens,
            cost: cost,
            responses: responses,
            cacheEfficiency: eff,
            cacheMissRate: miss,
            costPerResponse: responses > 0 ? cost / Double(responses) : 0,
            firstSeen: 1_764_000_000_000,
            lastSeen: 1_764_003_600_000,
            subtreeTokens: subtreeCost == nil ? nil : tokens,
            subtreeCost: subtreeCost,
            subtreeResponses: subtreeCost == nil ? nil : responses
        )
    }

    func testAgentBoardTreeOrphanSortingZeroDoubleCountingAndAttestedOnlyGroups() {
        let root = makeNode(
            id: "claude-code:root",
            agentId: "root-session-id",
            parentId: nil,
            name: nil,
            role: "main",
            group: nil,
            isSubagent: false,
            tokens: 4000,
            cost: 3.00,
            responses: 6,
            cacheRead: 3000,
            cacheWrite: 200,
            input: 800,
            subtreeCost: 5.50
        )
        let childA = makeNode(
            id: "claude-code:child-a",
            agentId: "child-a",
            parentId: "claude-code:root",
            name: "Scout",
            role: "Explore",
            group: "alpha-swarm",
            isSubagent: true,
            tokens: 1500,
            cost: 1.50,
            responses: 3,
            cacheRead: 900,
            cacheWrite: 100,
            input: 500
        )
        let childB = makeNode(
            id: "claude-code:child-b",
            agentId: "child-b",
            parentId: "claude-code:root",
            name: nil,
            role: nil,
            group: "   ",
            isSubagent: true,
            tokens: 2500,
            cost: 1.00,
            responses: 10,
            cacheRead: 200,
            cacheWrite: 200,
            input: 1600
        )
        let orphan = makeNode(
            id: "codex:orphan-1",
            agentId: "orphan-thread-identifier-1234",
            parentId: "codex:yesterday-parent",
            provider: "codex",
            name: nil,
            role: "subagent",
            group: nil,
            isSubagent: true,
            tokens: 6000,
            cost: 0.75,
            responses: 2,
            cacheRead: 100,
            cacheWrite: 0,
            input: 4900
        )

        let nodes = [root, childA, childB, orphan]
        let own = AgentBoardModel.ownTotals(for: nodes)
        XCTAssertEqual(own.cost, 6.25, accuracy: 1e-9)
        XCTAssertEqual(own.tokens, 14000)
        XCTAssertEqual(own.responses, 21)
        XCTAssertEqual(own.subagentCost, 3.25, accuracy: 1e-9)

        let payload = AgentMissionPayload(
            scope: "today",
            computedAt: 1_764_003_600_000,
            totalCost: own.cost,
            totalTokens: own.tokens,
            totalResponses: own.responses,
            subagentCost: own.subagentCost,
            subagentShare: own.subagentCost / own.cost,
            nodes: nodes
        )
        let summary = AgentBoardModel.summarize(payload)
        XCTAssertEqual(summary.totalCost, 6.25, accuracy: 1e-9)
        XCTAssertEqual(summary.activeAgentCount, 4)
        XCTAssertEqual(summary.maxNodeCost, 3.00, accuracy: 1e-9)
        XCTAssertEqual(summary.maxNodeTokens, 6000)

        // Default cost sort: root (3.00) first, orphan (0.75) second; children sorted (1.50, 1.00)
        let costTree = AgentBoardModel.buildTree(from: nodes, sortBy: .cost)
        XCTAssertEqual(costTree.map(\.id), ["claude-code:root", "codex:orphan-1"])
        XCTAssertFalse(costTree[0].isOrphanSubagent)
        XCTAssertTrue(costTree[1].isOrphanSubagent, "Subagent with missing parent in window must flag orphan")
        XCTAssertEqual(costTree[0].children.map(\.id), ["claude-code:child-a", "claude-code:child-b"])

        // Token sort: orphan (6000) before root (4000), childB (2500) before childA (1500)
        let tokenTree = AgentBoardModel.buildTree(from: nodes, sortBy: .tokens)
        XCTAssertEqual(tokenTree.map(\.id), ["codex:orphan-1", "claude-code:root"])
        XCTAssertEqual(tokenTree[1].children.map(\.id), ["claude-code:child-b", "claude-code:child-a"])

        // Responses sort: childB (10) before childA (3)
        let responseTree = AgentBoardModel.buildTree(from: nodes, sortBy: .responses)
        XCTAssertEqual(responseTree[0].children.map(\.id), ["claude-code:child-b", "claude-code:child-a"])

        // Cache-miss sort: orphan (98% miss) rises to top, childB (90% miss) before childA (40% miss)
        let missTree = AgentBoardModel.buildTree(from: nodes, sortBy: .cacheMiss)
        XCTAssertEqual(missTree.map(\.id), ["codex:orphan-1", "claude-code:root"])
        XCTAssertEqual(missTree[1].children.map(\.id), ["claude-code:child-b", "claude-code:child-a"])

        // Attested-only labels and groups (nil stays nil; no fabricated teams/swarms)
        XCTAssertNil(AgentBoardModel.attestedGroup(for: root))
        XCTAssertNil(AgentBoardModel.attestedGroup(for: childB))
        XCTAssertEqual(AgentBoardModel.attestedGroup(for: childA), "alpha-swarm")
        XCTAssertEqual(AgentBoardModel.displayName(for: childA), "Scout")
        XCTAssertEqual(AgentBoardModel.displayName(for: root), "main")
        XCTAssertEqual(AgentBoardModel.displayName(for: childB), "child-b")
        XCTAssertEqual(AgentBoardModel.shortAgentId("orphan-thread-identifier-1234"), "orphan-t…1234")
    }

    func testDisplayRoleBadgeDeduplicatesSubagentAndTitle() {
        let subLower = makeNode(id: "s1", agentId: "s1", name: "Reviewer", role: "subagent", isSubagent: true)
        XCTAssertNil(AgentBoardModel.displayRoleBadge(for: subLower))

        let subMixed = makeNode(id: "s2", agentId: "s2", name: "Reviewer", role: " Subagent ", isSubagent: true)
        XCTAssertNil(AgentBoardModel.displayRoleBadge(for: subMixed))

        let dupTitle = makeNode(id: "s3", agentId: "s3", name: "explore", role: "Explore", isSubagent: true)
        XCTAssertNil(AgentBoardModel.displayRoleBadge(for: dupTitle))

        let nonSubWithSubRole = makeNode(id: "s4", agentId: "s4", name: "Helper", role: "subagent", isSubagent: false)
        XCTAssertEqual(AgentBoardModel.displayRoleBadge(for: nonSubWithSubRole), "subagent")

        let distinctSub = makeNode(id: "s5", agentId: "s5", name: "Scout", role: "Explore", isSubagent: true)
        XCTAssertEqual(AgentBoardModel.displayRoleBadge(for: distinctSub), "Explore")

        let distinctMain = makeNode(id: "s6", agentId: "s6", name: "Builder", role: "cli", isSubagent: false)
        XCTAssertEqual(AgentBoardModel.displayRoleBadge(for: distinctMain), "cli")
    }

    func testAgentBoardTreeSurvivesCyclesSafely() {
        let a = makeNode(id: "a", agentId: "a", parentId: "b", isSubagent: true, cost: 2.0)
        let b = makeNode(id: "b", agentId: "b", parentId: "a", isSubagent: true, cost: 1.0)
        let tree = AgentBoardModel.buildTree(from: [a, b], sortBy: .cost)
        XCTAssertEqual(tree.count, 1)
        XCTAssertEqual(tree.first?.id, "a")
        XCTAssertEqual(tree.first?.children.map(\.id), ["b"])
    }

    func testAgentBoardTreeLollipopCycleNeverDuplicatesNodes() {
        // X (highest cost) points into a B <-> C cycle: X must appear at most once in the tree.
        let x = makeNode(id: "x", agentId: "x", parentId: "b", isSubagent: true, cost: 5.0)
        let b = makeNode(id: "b", agentId: "b", parentId: "c", isSubagent: true, cost: 2.0)
        let c = makeNode(id: "c", agentId: "c", parentId: "b", isSubagent: true, cost: 1.0)
        let tree = AgentBoardModel.buildTree(from: [x, b, c], sortBy: .cost)

        func collectIDs(_ nodes: [AgentTreeNode]) -> [String] {
            nodes.flatMap { [$0.id] + collectIDs($0.children) }
        }
        let allIDs = collectIDs(tree)
        XCTAssertEqual(allIDs.count, Set(allIDs).count, "Lollipop cycle must not duplicate node IDs: \(allIDs)")
        XCTAssertEqual(Set(allIDs), Set(["x", "b", "c"]))
    }

    func testSolarDayAndDayClockSurvivePolarLatitudesAndDSTBoundaries() throws {
        let tromso = try XCTUnwrap(SkyPlace(69.65, 18.96, "Tromsø"))
        let osloZone = try XCTUnwrap(TimeZone(identifier: "Europe/Oslo"))
        var osloCal = Calendar(identifier: .gregorian)
        osloCal.timeZone = osloZone

        // Tromsø summer solstice (polar day) & winter solstice (polar night)
        for month in [6, 12] {
            let day = osloCal.date(from: DateComponents(year: 2026, month: month, day: 21, hour: 12, minute: 0))!
            let solar = SolarDay(on: day, place: tromso, zone: osloZone)
            XCTAssertGreaterThan(solar.lastIndex, 0)
            for minute in [0, 360, 720, 1080, solar.lastIndex] {
                let instant = solar.instant(minute)
                let p = solar.progress(instant)
                let frac = solar.daylightFraction(at: instant)
                let alt = SolarDay.altitude(instant, tromso)
                XCTAssertTrue(p.isFinite && p >= 0 && p <= 1, "Invalid polar progress \(p) at month \(month)")
                XCTAssertTrue(frac.isFinite && frac >= 0 && frac <= 1, "Invalid daylightFraction \(frac)")
                XCTAssertTrue(alt.isFinite, "NaN solar altitude at month \(month)")
                _ = solar.solarPhase(at: instant)
            }
            if month == 6 {
                XCTAssertTrue(solar.isDay(solar.at(0)))
                XCTAssertNil(solar.rise)
                XCTAssertNil(solar.set)
            } else {
                XCTAssertFalse(solar.isDay(solar.at(720)))
                XCTAssertNil(solar.rise)
                XCTAssertNil(solar.set)
            }
        }

        // DST transitions in America/Los_Angeles (23h spring-forward & 25h fall-back)
        let laZone = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
        var laCal = Calendar(identifier: .gregorian)
        laCal.timeZone = laZone
        let sf = try XCTUnwrap(SkyPlace(37.77, -122.42, "San Francisco"))

        let springForward = laCal.date(from: DateComponents(year: 2026, month: 3, day: 8, hour: 12, minute: 0))!
        let springSolar = SolarDay(on: springForward, place: sf, zone: laZone)
        XCTAssertEqual(springSolar.lastIndex, 23 * 60 - 1)
        XCTAssertTrue(springSolar.progress(springSolar.at(2 * 60 + 30)).isFinite)

        let fallBack = laCal.date(from: DateComponents(year: 2026, month: 11, day: 1, hour: 12, minute: 0))!
        let fallSolar = SolarDay(on: fallBack, place: sf, zone: laZone)
        XCTAssertEqual(fallSolar.lastIndex, 25 * 60 - 1)
        XCTAssertTrue(fallSolar.progress(fallSolar.at(1 * 60 + 30)).isFinite)
    }

    func testDeckAndRamsMathSurviveNegativeZeroExtremeAndNaNInputs() {
        let activeLive = LiveSession(provider: "codex", model: "gpt-5.4", project: "p", ageSeconds: 10, lastRecordCost: 0.1)
        let negativeBurn = BurnRate(costPerHour: -5, tokensPerHour: -100, windowMinutes: 60, recordsInWindow: 3)
        let zeroBurn = BurnRate(costPerHour: 0, tokensPerHour: 0, windowMinutes: 60, recordsInWindow: 2)
        let extremeBurn = BurnRate(costPerHour: 1e6, tokensPerHour: 1e9, windowMinutes: 60, recordsInWindow: 100)
        let nanBurn = BurnRate(costPerHour: .nan, tokensPerHour: .nan, windowMinutes: 60, recordsInWindow: 1)

        XCTAssertFalse(DeckTransportMath.isActivelyBurning(liveSession: activeLive, burnRate: negativeBurn))
        XCTAssertFalse(DeckTransportMath.isActivelyBurning(liveSession: activeLive, burnRate: zeroBurn))
        XCTAssertFalse(DeckTransportMath.isActivelyBurning(liveSession: activeLive, burnRate: nanBurn))
        XCTAssertTrue(DeckTransportMath.isActivelyBurning(liveSession: activeLive, burnRate: extremeBurn))

        let extremeRps = DeckTransportMath.revolutionsPerSecond(burnRate: extremeBurn, isActivelyBurning: true)
        XCTAssertEqual(extremeRps, DeckTransportMath.maxRevPerSecond, accuracy: 1e-9)
        XCTAssertEqual(DeckTransportMath.revolutionsPerSecond(burnRate: negativeBurn, isActivelyBurning: true), DeckTransportMath.minRevPerSecond, accuracy: 1e-9)
        XCTAssertTrue(DeckTransportMath.revolutionsPerSecond(burnRate: nanBurn, isActivelyBurning: true).isFinite)

        let overWindow = BillingWindow(blockNumber: 1, blockStart: 0, blockEnd: 100, remainingSec: 0, elapsedPct: 250.0, cost: 1, tokens: 1, records: 1)
        let negWindow = BillingWindow(blockNumber: 1, blockStart: 0, blockEnd: 100, remainingSec: 0, elapsedPct: -20.0, cost: 1, tokens: 1, records: 1)
        let nanWindow = BillingWindow(blockNumber: 1, blockStart: 0, blockEnd: 100, remainingSec: 0, elapsedPct: .nan, cost: 1, tokens: 1, records: 1)

        XCTAssertEqual(DeckTransportMath.tapePackBalance(billingWindow: overWindow).takeUp, 0.92, accuracy: 1e-9)
        XCTAssertEqual(DeckTransportMath.tapePackBalance(billingWindow: negWindow).takeUp, 0.08, accuracy: 1e-9)
        XCTAssertTrue(DeckTransportMath.tapePackBalance(billingWindow: nanWindow).takeUp.isFinite)
        XCTAssertEqual(RamsDialMath.billingBezelFraction(overWindow) ?? -1, 1.0, accuracy: 1e-9)
        XCTAssertEqual(RamsDialMath.billingBezelFraction(negWindow) ?? -1, 0.0, accuracy: 1e-9)
        XCTAssertTrue((RamsDialMath.billingBezelFraction(nanWindow) ?? -1).isFinite)
        XCTAssertNil(RamsDialMath.billingBezelFraction(nil))
    }

    @MainActor
    func testTokmeterLoaderAndDaemonEventStreamDeallocateAfterSleepWakeOpenCloseCycles() async {
        weak var weakLoader: TokmeterLoader?
        weak var weakStream: DaemonEventStream?

        AgentMockURLProtocol.handler = { _ in
            (404, Data("{}".utf8), nil)
        }
        defer { AgentMockURLProtocol.handler = nil }

        do {
            let cfg = URLSessionConfiguration.ephemeral
            cfg.protocolClasses = [AgentMockURLProtocol.self]
            let client = DaemonClient(pidPaths: [], tokenPaths: [], session: URLSession(configuration: cfg))
            let loader = TokmeterLoader(client: client, startPolling: true)
            weakLoader = loader
            weakStream = loader.eventStream

            for _ in 0..<5 {
                await loader.handlePopoverOpened()
                NSWorkspace.shared.notificationCenter.post(name: NSWorkspace.willSleepNotification, object: nil)
                await Task.yield()
                NSWorkspace.shared.notificationCenter.post(name: NSWorkspace.didWakeNotification, object: nil)
                await Task.yield()
                loader.eventStream?.reconnectNow()
                loader.eventStream?.stop()
            }
            loader.cancelRecoveryRetry()
            loader.cancelDailyRefreshFollowUp()
        }

        for _ in 0..<10 {
            try? await Task.sleep(nanoseconds: 20_000_000)
            await Task.yield()
        }
        XCTAssertNil(weakLoader, "TokmeterLoader must deallocate after sleep/wake and open/close cycles")
        XCTAssertNil(weakStream, "DaemonEventStream must deallocate with its loader")
    }

    func testSolarDayPhasesAndDaylightFractionAcrossCycle() {
        var cal = Calendar(identifier: .gregorian)
        let zone = TimeZone(identifier: "America/Los_Angeles")!
        cal.timeZone = zone
        let dayStart = cal.date(from: DateComponents(year: 2026, month: 6, day: 21, hour: 0, minute: 0))!
        let place = SkyPlace(37.77, -122.42, "San Francisco")!
        let solar = SolarDay(on: dayStart, place: place, zone: zone)

        let midnight = solar.at(60)
        let noon = solar.at(12 * 60 + 30)
        let rise = try? XCTUnwrap(solar.rise)
        let set = try? XCTUnwrap(solar.set)

        XCTAssertFalse(solar.isDay(midnight))
        XCTAssertEqual(solar.solarPhase(at: midnight), .night)
        XCTAssertEqual(solar.daylightFraction(at: midnight), 0, accuracy: 0.01)

        XCTAssertTrue(solar.isDay(noon))
        XCTAssertEqual(solar.solarPhase(at: noon), .day)
        XCTAssertEqual(solar.daylightFraction(at: noon), 1.0, accuracy: 0.01)

        if let set {
            let golden = set.addingTimeInterval(-35 * 60)
            let dusk = set.addingTimeInterval(15 * 60)
            XCTAssertEqual(solar.solarPhase(at: golden), .goldenHour)
            XCTAssertEqual(solar.solarPhase(at: dusk), .dusk)
            XCTAssertGreaterThan(solar.daylightFraction(at: golden), solar.daylightFraction(at: dusk))
            XCTAssertTrue(solar.solarPhase(at: dusk).isEveningWindDown)
        }
        if let rise {
            let dawn = rise.addingTimeInterval(10 * 60)
            XCTAssertEqual(solar.solarPhase(at: dawn), .dawn)
        }
    }

    @MainActor
    func testStandaloneAlmanacSealRendersWithoutEnvironmentObject() throws {
        for solar in [true, false] {
            let seal = AlmanacSeal(solar: solar).frame(width: 96, height: 96)
            let renderer = ImageRenderer(content: seal)
            renderer.scale = 2
            let image = try XCTUnwrap(renderer.nsImage, "AlmanacSeal(solar: \(solar)) failed to render")
            XCTAssertGreaterThan(image.size.width, 90)
            XCTAssertGreaterThan(image.size.height, 90)
        }
    }

    func testDeckTransportMathIdleActiveBalanceAndVFD() {
        let activeLive = LiveSession(provider: "claude-code", model: "claude-sonnet-4-6", project: "app", ageSeconds: 10, lastRecordCost: 0.05)
        let staleLive = LiveSession(provider: "claude-code", model: "claude-sonnet-4-6", project: "app", ageSeconds: 900, lastRecordCost: 0.05)
        let lowBurn = BurnRate(costPerHour: 1.0, tokensPerHour: 60_000, windowMinutes: 60, recordsInWindow: 2)
        let highBurn = BurnRate(costPerHour: 40.0, tokensPerHour: 8_000_000, windowMinutes: 60, recordsInWindow: 30)
        let zeroBurn = BurnRate(costPerHour: 0, tokensPerHour: 0, windowMinutes: 60, recordsInWindow: 0)

        // Idle -> 0 rev/s
        XCTAssertFalse(DeckTransportMath.isActivelyBurning(liveSession: nil, burnRate: highBurn))
        XCTAssertFalse(DeckTransportMath.isActivelyBurning(liveSession: staleLive, burnRate: highBurn))
        XCTAssertFalse(DeckTransportMath.isActivelyBurning(liveSession: activeLive, burnRate: zeroBurn))
        XCTAssertEqual(DeckTransportMath.revolutionsPerSecond(burnRate: highBurn, isActivelyBurning: false), 0)

        // Active -> clamped [0.25, 1.80], higher burn faster
        XCTAssertTrue(DeckTransportMath.isActivelyBurning(liveSession: activeLive, burnRate: lowBurn))
        let lowRps = DeckTransportMath.revolutionsPerSecond(burnRate: lowBurn, isActivelyBurning: true)
        let highRps = DeckTransportMath.revolutionsPerSecond(burnRate: highBurn, isActivelyBurning: true)
        XCTAssertGreaterThanOrEqual(lowRps, DeckTransportMath.minRevPerSecond)
        XCTAssertLessThanOrEqual(highRps, DeckTransportMath.maxRevPerSecond)
        XCTAssertGreaterThan(highRps, lowRps)

        // 5h billing window tape balance clamped [0.08, 0.92]
        let earlyWindow = BillingWindow(blockNumber: 1, blockStart: 0, blockEnd: 18_000_000, remainingSec: 17_800, elapsedPct: 1.0, cost: 0.2, tokens: 1000, records: 1)
        let lateWindow = BillingWindow(blockNumber: 1, blockStart: 0, blockEnd: 18_000_000, remainingSec: 100, elapsedPct: 99.0, cost: 20.0, tokens: 500_000, records: 50)
        let earlyBal = DeckTransportMath.tapePackBalance(billingWindow: earlyWindow)
        let lateBal = DeckTransportMath.tapePackBalance(billingWindow: lateWindow)
        XCTAssertEqual(earlyBal.takeUp, 0.08, accuracy: 1e-6)
        XCTAssertEqual(earlyBal.supply, 0.92, accuracy: 1e-6)
        XCTAssertEqual(lateBal.takeUp, 0.92, accuracy: 1e-6)
        XCTAssertEqual(lateBal.supply, 0.08, accuracy: 1e-6)

        // Fallback to local day progress when billingWindow is nil
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0)!
        let noonUTC = cal.date(from: DateComponents(year: 2026, month: 6, day: 1, hour: 12, minute: 0))!
        let dayBal = DeckTransportMath.tapePackBalance(billingWindow: nil, date: noonUTC, calendar: cal)
        XCTAssertEqual(dayBal.takeUp, 0.5, accuracy: 0.01)
        XCTAssertEqual(dayBal.supply, 0.5, accuracy: 0.01)

        // VFD levels
        let idleBars = DeckTransportMath.vfdBarLevels(burnRate: lowBurn, isActivelyBurning: false, phaseSeconds: 1.0)
        let activeBars = DeckTransportMath.vfdBarLevels(burnRate: highBurn, isActivelyBurning: true, phaseSeconds: 1.0)
        XCTAssertEqual(idleBars.count, 14)
        XCTAssertEqual(activeBars.count, 14)
        XCTAssertGreaterThan(activeBars.max() ?? 0, idleBars.max() ?? 0)
    }

    func testRamsDialMathSunsetFlipAndBillingBezelArc() {
        var cal = Calendar(identifier: .gregorian)
        let zone = TimeZone(identifier: "America/Los_Angeles")!
        cal.timeZone = zone
        let dayStart = cal.date(from: DateComponents(year: 2026, month: 6, day: 21, hour: 0, minute: 0))!
        let place = SkyPlace(37.77, -122.42, "San Francisco")!
        let solar = SolarDay(on: dayStart, place: place, zone: zone)

        XCTAssertFalse(RamsDialMath.isNightFace(solarDay: solar, date: solar.at(12 * 60)))
        XCTAssertTrue(RamsDialMath.isNightFace(solarDay: solar, date: solar.at(23 * 60)))

        XCTAssertNil(RamsDialMath.billingBezelFraction(nil))
        let midWindow = BillingWindow(blockNumber: 1, blockStart: 0, blockEnd: 18_000_000, remainingSec: 7200, elapsedPct: 60.0, cost: 5.0, tokens: 100_000, records: 10)
        let nearLimitWindow = BillingWindow(blockNumber: 1, blockStart: 0, blockEnd: 18_000_000, remainingSec: 600, elapsedPct: 92.0, cost: 15.0, tokens: 400_000, records: 30)
        XCTAssertEqual(RamsDialMath.billingBezelFraction(midWindow) ?? -1, 0.60, accuracy: 1e-6)
        XCTAssertEqual(RamsDialMath.bezelColor(elapsedFraction: 0.60), RamsDialMath.signalOrange)
        XCTAssertEqual(RamsDialMath.bezelColor(elapsedFraction: 0.92), RamsDialMath.warningAmber)
        XCTAssertEqual(RamsDialMath.billingBezelFraction(nearLimitWindow) ?? -1, 0.92, accuracy: 1e-6)
    }

    @MainActor
    func testSkyLocatorAndDayClockDeinitTeardownAndCelestialAutoPairing() async {
        weak var weakLocator: SkyLocator?
        do {
            let locator = SkyLocator()
            weakLocator = locator
            locator.cancel()
        }
        await Task.yield()
        XCTAssertNil(weakLocator, "SkyLocator must deallocate cleanly")

        weak var weakClock: DayClock?
        do {
            let clock = DayClock(startTimer: true)
            weakClock = clock
            clock.setDemoHour(12.0)
            XCTAssertEqual(clock.resolvedTheme(for: .soma, autoDayNight: true), .surya)
            XCTAssertEqual(clock.resolvedTheme(for: .terminal, autoDayNight: true), .terminal)
            clock.setDemoHour(23.0)
            XCTAssertEqual(clock.resolvedTheme(for: .surya, autoDayNight: true), .soma)
            XCTAssertEqual(clock.resolvedTheme(for: .surya, autoDayNight: false), .surya)
            clock.stop()
        }
        await Task.yield()
        XCTAssertNil(weakClock, "DayClock must release timers and observers on stop/deinit")
    }

    @MainActor
    func testIdleAnimationViewsDefaultToInvisibleAndNonAnimating() {
        let mascot = TokMascot(theme: .terminal)
        XCTAssertFalse(mascot.isVisible)
        XCTAssertFalse(mascot.isActive)

        let face = TokFace(theme: .terminal)
        XCTAssertFalse(face.isVisible)
        XCTAssertFalse(face.isActive)

        let quiet = QuietDoodle(theme: .terminal)
        XCTAssertFalse(quiet.isVisible)
        XCTAssertFalse(quiet.isActive)

        let dot = ConnectionDot(status: .live, theme: .terminal)
        XCTAssertFalse(dot.isVisible)
        XCTAssertFalse(dot.isActivelyRefreshing)

        let tape = TapeMechanism()
        XCTAssertFalse(tape.isVisible)

        let clockView = StationClock()
        XCTAssertFalse(clockView.isVisible)
    }

    @MainActor
    func testDayClockPublishesDaylightOnlyOnTransitions() {
        let clock = DayClock(startTimer: false)
        var daylightFlips = 0
        let sub = clock.$isDaylightNow.dropFirst().sink { _ in daylightFlips += 1 }
        defer { sub.cancel() }

        clock.setDemoHour(11.0)
        let afterMidday = daylightFlips
        clock.setDemoHour(12.0)
        clock.setDemoHour(13.0)
        XCTAssertEqual(daylightFlips, afterMidday, "Midday scrubbing must not republish isDaylightNow")
        XCTAssertTrue(clock.isDaylightNow)

        clock.setDemoHour(23.0)
        XCTAssertEqual(daylightFlips, afterMidday + 1, "Crossing sunset must publish isDaylightNow once")
        XCTAssertFalse(clock.isDaylightNow)

        clock.setDemoHour(1.0)
        XCTAssertEqual(daylightFlips, afterMidday + 1, "Night scrubbing must not republish isDaylightNow")
    }

    @MainActor
    func testDemoLoaderFetchAgentsPayloadNeverHitsDaemonClientAndUsesSyntheticRecent() async throws {
        var requestCount = 0
        AgentMockURLProtocol.handler = { _ in
            requestCount += 1
            return (500, nil, URLError(.cannotConnectToHost))
        }
        defer { AgentMockURLProtocol.handler = nil }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [AgentMockURLProtocol.self]
        let client = DaemonClient(pidPaths: [], tokenPaths: [], session: URLSession(configuration: cfg))
        let loader = TokmeterLoader(client: client, startPolling: false)
        DemoFixture.apply(to: loader, activeBurn: true)

        XCTAssertFalse(loader.isPollingEnabled)
        XCTAssertTrue(loader.isDaemonAlive)

        let recentPayload = await loader.fetchAgentsPayload(scope: "recent")
        let todayPayload = await loader.fetchAgentsPayload(scope: "today")
        let recent = try XCTUnwrap(recentPayload)
        let today = try XCTUnwrap(todayPayload)

        XCTAssertEqual(requestCount, 0, "Demo / non-polling loader must never touch DaemonClient or network")
        XCTAssertEqual(recent.scope, "recent")
        XCTAssertEqual(today.scope, "today")
        XCTAssertGreaterThan(recent.nodes.count, today.nodes.count)

        let own = AgentBoardModel.ownTotals(for: recent.nodes)
        XCTAssertEqual(recent.totalCost, own.cost, accuracy: 1e-9)
        XCTAssertEqual(recent.totalTokens, own.tokens)
        XCTAssertEqual(recent.totalResponses, own.responses)
    }

    @MainActor
    func testPollingLoaderFetchAgentsPayloadRoutesThroughInjectedClientAndGatesOnDaemonAlive() async throws {
        var agentRequests: [URL] = []
        let recentJSON = """
        {
          "scope": "recent",
          "computedAt": 1764003600000,
          "totalCost": 2.5,
          "totalTokens": 5000,
          "totalResponses": 4,
          "subagentCost": 0.5,
          "subagentShare": 0.2,
          "nodes": [
            {
              "id": "codex:recent-node",
              "agentId": "recent-node",
              "parentId": null,
              "provider": "codex",
              "project": "demo",
              "name": "Tail",
              "role": "main",
              "group": null,
              "isSubagent": false,
              "models": ["gpt-6-astra"],
              "inputTokens": 1000,
              "outputTokens": 500,
              "cacheReadTokens": 3500,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0,
              "totalTokens": 5000,
              "cost": 2.5,
              "responses": 4,
              "cacheEfficiency": 0.777,
              "cacheMissRate": 0.223,
              "costPerResponse": 0.625,
              "firstSeen": 1764000000000,
              "lastSeen": 1764003600000
            }
          ]
        }
        """
        AgentMockURLProtocol.handler = { request in
            if request.url?.path == "/api/agents" {
                if let url = request.url { agentRequests.append(url) }
                return (200, Data(recentJSON.utf8), nil)
            }
            return (404, Data("{}".utf8), nil)
        }
        defer { AgentMockURLProtocol.handler = nil }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [AgentMockURLProtocol.self]
        let client = DaemonClient(pidPaths: [], tokenPaths: [], session: URLSession(configuration: cfg))
        let loader = TokmeterLoader(client: client, startPolling: true)
        XCTAssertTrue(loader.isPollingEnabled)

        loader.isDaemonAlive = false
        let offlineFetch = await loader.fetchAgentsPayload(scope: "recent")
        XCTAssertNil(offlineFetch)
        XCTAssertTrue(agentRequests.isEmpty, "Should not fetch /api/agents while daemon is offline")

        loader.isDaemonAlive = true
        let fetchedPayload = await loader.fetchAgentsPayload(scope: "recent")
        let fetched = try XCTUnwrap(fetchedPayload)
        XCTAssertEqual(agentRequests.count, 1)
        XCTAssertEqual(agentRequests.first?.query, "scope=recent")
        XCTAssertEqual(fetched.scope, "recent")
        XCTAssertEqual(fetched.nodes.first?.id, "codex:recent-node")
        XCTAssertEqual(loader.recentAgentMission?.nodes.first?.id, "codex:recent-node")
    }
}
