import XCTest
@testable import TokmeterBar

final class SupportMenuTests: XCTestCase {
    private func makeStats(
        totalCost: Double = 0,
        totalTokens: Int = 0,
        activeDays: Int = 0,
        projects: Int = 0,
        longestStreak: Int = 0
    ) -> StatsData {
        StatsData(
            totalCost: totalCost,
            totalTokens: totalTokens,
            activeDays: activeDays,
            projects: projects,
            longestStreak: longestStreak
        )
    }

    func testSupportLinksUseCanonicalSriinnuNamespace() {
        XCTAssertEqual(SupportLinks.repoURL.absoluteString, "https://github.com/sriinnu/tokmeter")
        XCTAssertEqual(SupportLinks.sponsorURL.absoluteString, "https://github.com/sponsors/sriinnu")
    }

    func testNilStatsOrDayOneReturnNil() {
        XCTAssertNil(MilestoneWhisper.evaluate(stats: nil, totalTokens: 0, hasDismissed: false))
        XCTAssertNil(MilestoneWhisper.evaluate(stats: nil, totalTokens: 50_000_000, hasDismissed: false))
        let dayOne = makeStats(totalTokens: 500_000, activeDays: 1, projects: 1, longestStreak: 1)
        XCTAssertNil(MilestoneWhisper.evaluate(stats: dayOne, totalTokens: 500_000, hasDismissed: false))
    }

    func testDismissedAlwaysSuppressesPrompt() {
        let stats = makeStats(totalTokens: 100_000_000, activeDays: 30, projects: 5, longestStreak: 14)
        XCTAssertNil(MilestoneWhisper.evaluate(stats: stats, totalTokens: 100_000_000, hasDismissed: true))
    }

    func testStreakMilestoneTakesHighestPriority() {
        let stats = makeStats(totalTokens: 50_000_000, activeDays: 20, projects: 4, longestStreak: 7)
        let prompt = MilestoneWhisper.evaluate(stats: stats, totalTokens: 50_000_000, hasDismissed: false)
        XCTAssertEqual(prompt?.message, "7-day streak · Enjoying Tokmeter?")
    }

    func testTokenMilestoneTriggersAtTenMillionUsingBestCount() {
        let stats = makeStats(totalTokens: 4_000_000, activeDays: 5, projects: 2, longestStreak: 3)
        let prompt = MilestoneWhisper.evaluate(stats: stats, totalTokens: 12_500_000, hasDismissed: false)
        XCTAssertEqual(prompt?.message, "12.5M tracked · Enjoying Tokmeter?")
    }

    func testActiveDaysMilestoneTriggersAtFourteenDays() {
        let stats = makeStats(totalTokens: 1_000_000, activeDays: 14, projects: 2, longestStreak: 4)
        let prompt = MilestoneWhisper.evaluate(stats: stats, totalTokens: 1_000_000, hasDismissed: false)
        XCTAssertEqual(prompt?.message, "14 days tracked · Enjoying Tokmeter?")
    }

    func testDismissalPersistsInUserDefaults() {
        let suite = "tokmeter.tests.support.\(UUID().uuidString)"
        guard let defaults = UserDefaults(suiteName: suite) else {
            return XCTFail("Could not create test UserDefaults suite")
        }
        defer { defaults.removePersistentDomain(forName: suite) }

        XCTAssertFalse(MilestoneWhisper.isDismissed(defaults: defaults))
        MilestoneWhisper.dismiss(defaults: defaults)
        XCTAssertTrue(MilestoneWhisper.isDismissed(defaults: defaults))
    }
}
