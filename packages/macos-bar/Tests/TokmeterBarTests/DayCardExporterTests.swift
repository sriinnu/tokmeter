import AppKit
import XCTest
@testable import TokmeterBar

final class DayCardExporterTests: XCTestCase {
    private let sampleModels: [ModelUsage] = [
        ModelUsage(
            model: "claude-opus-4-6",
            provider: "claude-code",
            cost: 18.42,
            tokens: 4_200_000,
            inputTokens: 1_200_000,
            outputTokens: 400_000,
            cacheReadTokens: 2_600_000,
            cacheWriteTokens: 0,
            reasoningTokens: 0
        ),
        ModelUsage(
            model: "gpt-5.4-codex",
            provider: "codex",
            cost: 9.15,
            tokens: 2_100_000,
            inputTokens: 900_000,
            outputTokens: 200_000,
            cacheReadTokens: 1_000_000,
            cacheWriteTokens: 0,
            reasoningTokens: 0
        ),
    ]

    private let sampleProjects: [ProjectData] = [
        ProjectData(project: "SecretClientAlpha", totalCost: 19.20, totalTokens: 4_300_000, activeDays: 1, lastUsed: nil),
        ProjectData(project: "ConfidentialCore", totalCost: 8.37, totalTokens: 2_000_000, activeDays: 1, lastUsed: nil),
    ]

    func testRedactionDeterministicallyMasksProjectNames() {
        XCTAssertEqual(DayCardSnapshot.redactedProjectLabel(index: 0), "Project A")
        XCTAssertEqual(DayCardSnapshot.redactedProjectLabel(index: 25), "Project Z")
        XCTAssertEqual(DayCardSnapshot.redactedProjectLabel(index: 26), "Project 27")

        let fixedDate = Date(timeIntervalSince1970: 1_798_718_400)
        let redacted = DayCardSnapshot.build(
            date: fixedDate,
            todayCost: 27.57,
            todayTokens: 6_300_000,
            inputTokens: 2_100_000,
            outputTokens: 600_000,
            cachedTokens: 3_600_000,
            streakDays: 12,
            activeDays: 42,
            burnRatePerHour: 3.4,
            cacheHitPct: 63.2,
            models: sampleModels,
            projects: sampleProjects,
            redacted: true,
            timeZone: TimeZone(secondsFromGMT: 0)!
        )

        XCTAssertTrue(redacted.redacted)
        XCTAssertEqual(redacted.topProjects.map(\.displayName), ["Project A", "Project B"])
        for row in redacted.topProjects {
            XCTAssertFalse(row.displayName.contains("SecretClientAlpha"))
            XCTAssertFalse(row.displayName.contains("ConfidentialCore"))
            XCTAssertFalse(row.id.contains("SecretClientAlpha"))
            XCTAssertFalse(row.id.contains("ConfidentialCore"))
        }

        let unredacted = DayCardSnapshot.build(
            date: fixedDate,
            todayCost: 27.57,
            todayTokens: 6_300_000,
            inputTokens: 2_100_000,
            outputTokens: 600_000,
            cachedTokens: 3_600_000,
            streakDays: 12,
            activeDays: 42,
            burnRatePerHour: 3.4,
            cacheHitPct: 63.2,
            models: sampleModels,
            projects: sampleProjects,
            redacted: false,
            timeZone: TimeZone(secondsFromGMT: 0)!
        )
        XCTAssertEqual(
            unredacted.topProjects.map(\.displayName),
            ["SecretClientAlpha", "ConfidentialCore"]
        )
    }

    @MainActor
    func testRenderPNGProducesRetinaOutputAcrossAllThemes() throws {
        let fixedDate = Date(timeIntervalSince1970: 1_798_718_400)
        let snapshot = DayCardSnapshot.build(
            date: fixedDate,
            todayCost: 27.57,
            todayTokens: 6_300_000,
            inputTokens: 2_100_000,
            outputTokens: 600_000,
            cachedTokens: 3_600_000,
            streakDays: 12,
            activeDays: 42,
            burnRatePerHour: 3.4,
            cacheHitPct: 63.2,
            models: sampleModels,
            projects: sampleProjects,
            redacted: true,
            timeZone: TimeZone(secondsFromGMT: 0)!
        )
        let pngSignature: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]

        for theme in AppTheme.allCases {
            let data = try XCTUnwrap(
                DayCardExporter.renderPNGData(snapshot: snapshot, theme: theme, scale: 2),
                "Failed to render day card for \(theme.rawValue)"
            )
            XCTAssertGreaterThan(data.count, 8)
            XCTAssertEqual(Array(data.prefix(8)), pngSignature, "Invalid PNG header for \(theme.rawValue)")
            let rep = try XCTUnwrap(NSBitmapImageRep(data: data))
            XCTAssertGreaterThanOrEqual(rep.pixelsWide, 800, "Expected 2x Retina width for \(theme.rawValue)")
            XCTAssertGreaterThan(rep.pixelsHigh, 400, "Expected non-trivial height for \(theme.rawValue)")
        }
    }
}
