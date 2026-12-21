// Sky provides offline settings and usage for the shared native views.
import AppKit
import Combine
import Foundation
import SwiftUI

@MainActor
final class TokmeterLoader: ObservableObject {
    // Phase 1 — fast: populated from /api/quick within ~50ms even on a cold daemon
    @Published var totalCost: Double = 0
    @Published var totalTokens: Int = 0
    @Published var todayCost: Double = 0
    @Published var todayTokens: Int = 0
    /// Today's per-tier split for the hero breakdown line. Zero when the
    /// daemon response predates the breakdown fields.
    @Published var todayInputTokens: Int = 0
    @Published var todayOutputTokens: Int = 0
    @Published var todayCachedTokens: Int = 0
    @Published var stats: StatsData?

    // Phase 2 — details: populated from /api/models, /api/daily, /api/sessions
    // after the fast phase succeeds. Each is independent so partial failure
    // is graceful.
    @Published var topModels: [ModelUsage] = []
    @Published var todayModels: [ModelUsage] = []
    @Published var recentDaily: [DailyUsage] = []
    @Published var allDaily: [DailyUsage] = []
    @Published var sessions: [ProjectData] = []
    @Published var todayProjects: [ProjectData] = []
    /// Live "right now" signals — burn rate, cache hit, pace vs typical,
    /// compaction tax, live session. nil until the first phase-2 fetch.
    @Published var statbarSignals: StatbarSignals?

    /// Worst live context-window fill % across sessions (from /api/quick).
    /// nil when no live session reports a context window.
    @Published var liveContextFillPct: Double?
    /// Current Claude 5-hour billing-block elapsed % (from /api/quick).
    /// nil when there's no active block or the daemon is unreachable.
    @Published var blockPct: Double?

    // State flags
    @Published var lastError: String?
    @Published var isLoading: Bool = false
    @Published var isRefreshingPricing: Bool = false
    @Published var pricingRefreshError: String?
    /// True while a Hub-triggered deep rescan is rebuilding the relay from raw.
    @Published var isRescanning: Bool = false
    @Published var rescanError: String?
    @Published var rescanStartedNotice: Bool = false
    /// Epoch ms of the last kosha registry write, 0 if unknown. Drives the
    /// "Pricing fetched 2h ago" footer badge.
    @Published var pricingMtime: Double = 0
    /// Daily-cron install + last-run state for the Settings panel.
    @Published var cronStatus: CronStatus?
    /// Today's unpriced-records signal — drives the amber "X models unpriced"
    /// pill in the popover/Hub when non-empty.
    @Published var healthStatus: HealthStatus?
    /// Kosha-detected pricing anomalies (rate moves >25% in last 24h). Drives
    /// the "⚠ N price changes" pill that catches the WORST failure mode —
    /// a wrong rate slipping through every other defense.
    @Published var pricingAnomalies: AnomaliesResponse?
    /// Plan windows per agent (Codex weekly, Claude Code 5h/7d), from /api/quota.
    @Published var quotaWindows: [QuotaWindow] = []
    /// Projection of today's tokens against the user's top lifetime models.
    /// Drives the Hub's "If today ran on..." card.
    @Published var crossToolComparison: CrossToolComparison?
    /// Antigravity's live credit/model status — whatever the background poll
    /// (if the user turned it on) or a manual "Fetch now" last captured.
    /// Refreshed on every regular loadData() tick since the read itself is
    /// cache-only and cheap; nil until something has actually fetched once.
    @Published var antigravityLive: AntigravityLiveResponse?
    /// True while a manual "Fetch now" request is in flight.
    @Published var isFetchingAntigravityLiveNow: Bool = false
    @Published var antigravityLiveFetchError: String?
    /// Incremented each time a fetch of `antigravityLive` is *issued* — by
    /// the regular loadData() 30s poll OR by fetchAntigravityLiveNow().
    /// Two independent network requests can resolve out of order: the
    /// routine poll can be issued first but its response can land AFTER a
    /// user-triggered manual fetch's response, silently overwriting the
    /// fresher result the user just asked for and watched land. Each
    /// completing request only applies its result if it's still the most
    /// recently ISSUED one — whichever request was issued last always wins,
    /// regardless of which one's network round-trip finishes last.
    private var antigravityLiveGeneration = 0
    /// True while `tokmeter install-cron` is running. Drives the install
    /// button's spinner.
    @Published var isInstallingCron: Bool = false
    /// Last error from install-cron / uninstall-cron, surfaced in the UI.
    @Published var cronInstallError: String?
    @Published var hasFreshData: Bool = false
    /// True while the daemon is still doing its first cold scan. The UI
    /// shows a shimmer/skeleton instead of "0" zeros.
    @Published var isWarming: Bool = false
    /// Whether the daemon process is currently alive. Updated on each
    /// `loadData()` call so the view never does sync I/O in its body.
    @Published var isDaemonAlive: Bool = false
    /// Section names that failed or returned partial errors in the latest refresh.
    @Published var partialStaleSections: [String] = []

    @Published var lastSuccessfulFetchAt: Date? = Date()
    @Published var isStartingDaemon = false
    @Published var needsNodeSetup = false

    @Published private(set) var isSnapshot = false
    var source: SampleSet { SampleSet.active }
    private var auditing: Bool { CommandLine.arguments.contains { $0.hasPrefix("--audit=") } }
    init() {
        let demo = UserDefaults.standard.bool(forKey:"showSampleData")
        select(snapshot: !auditing && (!demo || CommandLine.arguments.contains("--snapshot")))
    }
    func select(snapshot: Bool) {
        let data = snapshot ? (SampleSet.snapshot ?? SampleSet.shared) : SampleSet.shared
        SampleSet.active = data
        isSnapshot = data.stamp != nil
        if !auditing { UserDefaults.standard.set(!isSnapshot,forKey:"showSampleData") }
        lastSuccessfulFetchAt = data.captured
        hasFreshData = true
        isDaemonAlive = true
        todayProjects = data.projects
        sessions = data.allProjects
        todayModels = data.models.map(Self.toUsage)
        topModels = data.allModels.map(Self.toUsage)
        statbarSignals = data.signals
        allDaily = data.daily.map { DailyUsage(date: $0.date, tokens: $0.totalTokens, cost: $0.cost) }
        recentDaily = Array(allDaily.suffix(7))
        totalTokens = data.daily.reduce(0) { $0 + $1.totalTokens }
        totalCost = data.daily.reduce(0) { $0 + $1.cost }
        stats = StatsData(totalCost: totalCost, totalTokens: totalTokens, activeDays: allDaily.count, projects: sessions.count, longestStreak: data.streak)
        todayTokens = data.daily.last!.totalTokens
        todayCost = data.daily.last!.cost
        todayInputTokens = data.daily.last!.inputTokens ?? 0
        todayOutputTokens = data.daily.last!.outputTokens ?? 0
        todayCachedTokens = data.daily.last!.cacheReadTokens ?? 0
        pricingMtime = data.rates.registryMtime
    }
    func startDaemonFromUI() {}
    func restartDaemon() {}
    func handlePopoverOpened() async {}
    func userRefresh() async {}
    func loadData() async {}
    func refreshPricing() async {}
    func deepRescan() async {}
    func installCron() async {}
    func uninstallCron() async {}
    func fetchAntigravityLiveNow() async {}
    func refreshColorSignals() async {}

    enum DaemonPhase { case live, warming, offline, needsNode }

    /// The live agent session, only while the daemon answers. The signals
    /// survive going offline (the last reading stays on screen), so reading
    /// `statbarSignals?.liveSession` directly kept a pulsing "live · 5s" badge
    /// next to DAEMON OFFLINE.
    var liveSession: LiveSession? {
        isDaemonAlive ? statbarSignals?.liveSession : nil
    }

    var showWarmingSkeleton: Bool {
        isWarming && !hasFreshData
    }

    var daemonPhase: DaemonPhase {
        if needsNodeSetup { return .needsNode }
        // The daemon PROCESS being up (isDaemonAlive) does not mean its first
        // scan is done: /api/quick returns ready=false (and zero stats) during
        // a cold scan, which sets isWarming. Treat alive-but-not-ready as
        // .warming only when no prior fresh numbers exist; if we already hold
        // live values, stay .live so a brief warmup doesn't flash skeletons.
        if isDaemonAlive { return showWarmingSkeleton ? .warming : .live }
        // Not reachable: a start genuinely in flight is .warming, else
        // offline. This used to return .live when hasFreshData was still set,
        // so a hero could say LIVE while the footer (isDaemonAlive) said
        // OFFLINE. Every offline path clears hasFreshData anyway; the lamps
        // and the footer now read the same truth.
        if isStartingDaemon { return .warming }
        return .offline
    }

    static func toUsage(_ d: ModelData) -> ModelUsage {
        ModelUsage(
            model: d.model,
            provider: d.provider ?? "unknown",
            cost: d.cost,
            tokens: d.totalTokens,
            inputTokens: d.inputTokens ?? 0,
            outputTokens: d.outputTokens ?? 0,
            cacheReadTokens: d.cacheReadTokens ?? 0,
            cacheWriteTokens: d.cacheWriteTokens ?? 0,
            reasoningTokens: d.reasoningTokens ?? 0
        )
    }
}
