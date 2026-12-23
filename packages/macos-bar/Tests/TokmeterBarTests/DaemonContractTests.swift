import Foundation
import XCTest
@testable import TokmeterBar

final class DaemonContractTests: XCTestCase {
    private func loadContractSections() throws -> [String: Any] {
        // packages/macos-bar/Tests/TokmeterBarTests/DaemonContractTests.swift -> repo root
        let contractURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // TokmeterBarTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // macos-bar
            .deletingLastPathComponent() // packages
            .deletingLastPathComponent() // repo root
            .appendingPathComponent("contracts")
            .appendingPathComponent("daemon-api-contract.json")

        let rawData = try Data(contentsOf: contractURL)
        let parsed = try JSONSerialization.jsonObject(with: rawData)
        guard let sections = parsed as? [String: Any] else {
            XCTFail("Expected top-level dictionary in daemon-api-contract.json")
            return [:]
        }
        return sections
    }

    private func decodeSection<T: Decodable>(
        _ type: T.Type,
        from sections: [String: Any],
        key: String
    ) throws -> T {
        guard let section = sections[key] else {
            throw NSError(
                domain: "DaemonContractTests",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Missing section '\(key)' in contract JSON"]
            )
        }
        let sectionData = try JSONSerialization.data(withJSONObject: section)
        return try JSONDecoder().decode(T.self, from: sectionData)
    }

    func testAllSwiftWireModelsDecodeCanonicalDaemonContract() throws {
        let sections = try loadContractSections()

        let ready = try decodeSection(ReadyResponse.self, from: sections, key: "ready")
        XCTAssertTrue(ready.ready)
        XCTAssertEqual(ready.apiVersion, 1)

        let quick = try decodeSection(QuickResponse.self, from: sections, key: "quick")
        XCTAssertTrue(quick.ready)
        XCTAssertGreaterThan(quick.stats.totalCost, 0)
        XCTAssertEqual(quick.liveContextFillPct, 42.5)
        XCTAssertEqual(quick.blockElapsedPct, 60.0)

        let daily = try decodeSection([DailyData].self, from: sections, key: "daily")
        XCTAssertEqual(daily.count, 1)
        XCTAssertEqual(daily.first?.inputTokens, 3000)

        let models = try decodeSection([ModelData].self, from: sections, key: "models")
        XCTAssertEqual(models.first?.provider, "claude-code")

        let sessions = try decodeSection([ProjectData].self, from: sections, key: "sessions")
        XCTAssertEqual(sessions.first?.project, "alpha-app")
        XCTAssertEqual(sessions.first?.agents.first?.provider, "claude-code")
        XCTAssertEqual(sessions.first?.agentModels.first?.model, "claude-sonnet-4-5")

        let projectDetail = try decodeSection(ProjectDetailData.self, from: sections, key: "projectDetail")
        XCTAssertEqual(projectDetail.project, "alpha-app")
        XCTAssertFalse(projectDetail.models.isEmpty)

        let pricing = try decodeSection(PricingStatus.self, from: sections, key: "pricingStatus")
        XCTAssertGreaterThan(pricing.registryMtime, 0)

        let cron = try decodeSection(CronStatus.self, from: sections, key: "cronStatus")
        XCTAssertEqual(cron.lastRunOk, true)

        let health = try decodeSection(HealthStatus.self, from: sections, key: "health")
        XCTAssertEqual(health.unpricedRecords, 0)

        let anomalies = try decodeSection(AnomaliesResponse.self, from: sections, key: "anomalies")
        XCTAssertEqual(anomalies.total, 1)
        XCTAssertEqual(anomalies.anomalies.first?.field, "input")

        let signals = try decodeSection(StatbarSignals.self, from: sections, key: "statbarSignals")
        XCTAssertNotNil(signals.costBasisToday)
        XCTAssertNotNil(signals.contextPressure)
        XCTAssertNotNil(signals.billingWindow)
        XCTAssertNotNil(signals.liveSession)
        XCTAssertNotNil(signals.timeOfDay?.busiestLine)

        let crossTool = try decodeSection(CrossToolComparison.self, from: sections, key: "crossTool")
        XCTAssertEqual(crossTool.projections.first?.model, "gpt-5")

        let quota = try decodeSection(QuotaResponse.self, from: sections, key: "quota")
        XCTAssertEqual(quota.windows.first?.verdict, "resets-first")

        let rates = try decodeSection(RatesResponse.self, from: sections, key: "rates")
        XCTAssertEqual(rates.scope, "all")
        XCTAssertEqual(rates.models.first?.source.tier, "seeded")
        XCTAssertEqual(rates.models.first?.rates.cacheWrite1h.derived, true)

        let antigravity = try decodeSection(AntigravityLiveResponse.self, from: sections, key: "antigravityLive")
        XCTAssertEqual(antigravity.latestSnapshot?.availablePromptCredits, 450)
        XCTAssertEqual(antigravity.creditsUsedToday?.promptCreditsUsed, 50)

        let agents = try decodeSection(AgentMissionPayload.self, from: sections, key: "agents")
        XCTAssertEqual(agents.scope, "today")
        XCTAssertEqual(agents.nodes.count, 2)
        XCTAssertEqual(agents.nodes.reduce(0.0) { $0 + $1.cost }, agents.totalCost, accuracy: 1e-9)
        XCTAssertEqual(agents.nodes.reduce(0) { $0 + $1.totalTokens }, agents.totalTokens)
        XCTAssertEqual(agents.nodes.reduce(0) { $0 + $1.responses }, agents.totalResponses)
        XCTAssertNil(agents.nodes[0].name)
        XCTAssertNil(agents.nodes[0].group)
        XCTAssertEqual(agents.nodes[1].parentId, "claude-code:sess-main")
        XCTAssertEqual(agents.nodes[1].name, "Scout")
        XCTAssertEqual(agents.nodes[1].role, "Explore")
        XCTAssertEqual(agents.nodes[1].group, "alpha-team")

        let snapshot = try decodeSection(BarSnapshotResponse.self, from: sections, key: "barSnapshot")
        XCTAssertFalse(snapshot.daily?.isEmpty ?? true)
        XCTAssertEqual(snapshot.partialErrors, [])
        XCTAssertNotNil(snapshot.statbarSignals)
        XCTAssertEqual(snapshot.refreshing, false)
        XCTAssertNotNil(snapshot.computedAt)
        let snapAgents = try XCTUnwrap(snapshot.agents)
        XCTAssertEqual(snapAgents.nodes.count, 1)
        XCTAssertNil(snapAgents.nodes[0].parentId)
        XCTAssertNil(snapAgents.nodes[0].name)
        XCTAssertNil(snapAgents.nodes[0].role)
        XCTAssertNil(snapAgents.nodes[0].group)
        XCTAssertNil(snapAgents.nodes[0].subtreeCost)

        let dailyResult = DailyFetchResult(days: daily, computedAt: snapshot.computedAt, refreshing: true, refreshFailed: false)
        XCTAssertEqual(dailyResult.days.count, 1)
        XCTAssertEqual(dailyResult.computedAt, snapshot.computedAt)
        XCTAssertTrue(dailyResult.refreshing)
        XCTAssertFalse(dailyResult.refreshFailed)
    }
}
