// DemoFixture.swift — Strictly synthetic offline fixture, launch-argument parser,
// Demo Inspector bar, and SwiftUI #Preview helpers.
//
// Zero disk reads from ~/.claude, ~/.codex, ~/.tokmeter, or live daemon HTTP.

import AppKit
import SwiftUI

enum DemoSolarPhase: String, CaseIterable {
    case day, golden, dusk, night

    var representativeHour: Double {
        switch self {
        case .day:    return 11.5
        case .golden: return 17.5
        case .dusk:   return 18.8
        case .night:  return 22.5
        }
    }
}

struct DemoLaunchOptions: Equatable {
    let isDemo: Bool
    let theme: AppTheme?
    let hour: Double
    let activeBurn: Bool
    let captureDir: String?

    static let disabled = DemoLaunchOptions(
        isDemo: false,
        theme: nil,
        hour: 11.5,
        activeBurn: true,
        captureDir: nil
    )

    static let current = parse(ProcessInfo.processInfo.arguments)

    static func parse(_ arguments: [String]) -> DemoLaunchOptions {
        let isDemo = arguments.contains("--demo")
        guard isDemo else { return .disabled }

        func value(after flag: String) -> String? {
            guard let idx = arguments.firstIndex(of: flag), idx + 1 < arguments.count else {
                return nil
            }
            return arguments[idx + 1]
        }

        let theme = value(after: "--theme").flatMap { AppTheme.resolveIfKnown(rawValue: $0) }
        var hour = 11.5
        if let rawPhase = value(after: "--phase"),
           let phase = DemoSolarPhase(rawValue: rawPhase.lowercased()) {
            hour = phase.representativeHour
        }
        if let rawHour = value(after: "--hour"), let parsedHour = Double(rawHour) {
            hour = min(24, max(0, parsedHour))
        }

        var activeBurn = true
        if let rawBurn = value(after: "--active-burn")?.lowercased() {
            activeBurn = !(rawBurn == "false" || rawBurn == "0" || rawBurn == "no")
        }

        let captureDir = value(after: "--capture-dir")
        return DemoLaunchOptions(
            isDemo: true,
            theme: theme,
            hour: hour,
            activeBurn: activeBurn,
            captureDir: captureDir
        )
    }
}

enum DemoFixture {
    @MainActor
    static func makeLoader(activeBurn: Bool = true) -> TokmeterLoader {
        let loader = TokmeterLoader(startPolling: false)
        apply(to: loader, activeBurn: activeBurn)
        return loader
    }

    @MainActor
    static func apply(to loader: TokmeterLoader, activeBurn: Bool) {
        let now = Date()
        let todayKey = LocalDay.todayKey(now)
        let cal = Calendar.current
        let daily: [DailyUsage] = (0..<30).reversed().map { offset in
            let date = cal.date(byAdding: .day, value: -offset, to: now) ?? now
            let key = LocalDay.todayKey(date)
            if offset == 0 {
                return DailyUsage(date: todayKey, tokens: 3_180_000, cost: 14.82)
            }
            let wave = Double((offset * 7 + 3) % 11)
            let tokens = 1_450_000 + Int(wave * 320_000)
            let cost = 6.40 + wave * 1.45
            return DailyUsage(date: key, tokens: tokens, cost: cost)
        }

        let models: [ModelUsage] = [
            ModelUsage(
                model: "claude-sonnet-4-6",
                provider: "claude-code",
                cost: 8.42,
                tokens: 1_840_000,
                inputTokens: 107_800,
                outputTokens: 64_000,
                cacheReadTokens: 1_602_360,
                cacheWriteTokens: 65_840,
                reasoningTokens: 0
            ),
            ModelUsage(
                model: "gpt-6-astra",
                provider: "codex",
                cost: 4.18,
                tokens: 920_000,
                inputTokens: 140_000,
                outputTokens: 48_000,
                cacheReadTokens: 620_000,
                cacheWriteTokens: 0,
                reasoningTokens: 112_000
            ),
            ModelUsage(
                model: "claude-opus-4-6",
                provider: "claude-code",
                cost: 2.22,
                tokens: 420_000,
                inputTokens: 45_000,
                outputTokens: 28_000,
                cacheReadTokens: 325_000,
                cacheWriteTokens: 22_000,
                reasoningTokens: 0
            ),
        ]

        let projects: [ProjectData] = [
            ProjectData(
                project: "sample-web",
                totalCost: 8.95,
                totalTokens: 1_960_000,
                activeDays: 18,
                lastUsed: now.timeIntervalSince1970 * 1000,
                subagentTokens: 620_000,
                subagentCost: 2.84,
                subagentRecords: 14,
                providers: [
                    ProjectAgent(provider: "claude-code", totalTokens: 1_410_000, cost: 6.45),
                    ProjectAgent(provider: "codex", totalTokens: 550_000, cost: 2.50),
                ],
                models: [
                    ProjectAgentModel(provider: "claude-code", model: "claude-sonnet-4-6", totalTokens: 1_410_000, cost: 6.45),
                    ProjectAgentModel(provider: "codex", model: "gpt-6-astra", totalTokens: 550_000, cost: 2.50),
                ]
            ),
            ProjectData(
                project: "tokmeter-demo",
                totalCost: 4.12,
                totalTokens: 890_000,
                activeDays: 12,
                lastUsed: (now.timeIntervalSince1970 - 420) * 1000,
                subagentTokens: 210_000,
                subagentCost: 0.94,
                subagentRecords: 6,
                providers: [
                    ProjectAgent(provider: "claude-code", totalTokens: 610_000, cost: 2.85),
                    ProjectAgent(provider: "codex", totalTokens: 280_000, cost: 1.27),
                ],
                models: [
                    ProjectAgentModel(provider: "claude-code", model: "claude-opus-4-6", totalTokens: 320_000, cost: 1.75),
                    ProjectAgentModel(provider: "claude-code", model: "claude-sonnet-4-6", totalTokens: 290_000, cost: 1.10),
                    ProjectAgentModel(provider: "codex", model: "gpt-6-astra", totalTokens: 280_000, cost: 1.27),
                ]
            ),
            ProjectData(
                project: "api-gateway",
                totalCost: 1.75,
                totalTokens: 330_000,
                activeDays: 7,
                lastUsed: (now.timeIntervalSince1970 - 1800) * 1000,
                subagentTokens: nil,
                subagentCost: nil,
                subagentRecords: nil,
                providers: [
                    ProjectAgent(provider: "codex", totalTokens: 330_000, cost: 1.75),
                ],
                models: [
                    ProjectAgentModel(provider: "codex", model: "gpt-6-astra", totalTokens: 330_000, cost: 1.75),
                ]
            ),
        ]

        let blockStartMs = (now.timeIntervalSince1970 - 2.9 * 3600) * 1000
        let blockEndMs = blockStartMs + 5 * 3600 * 1000

        let signals = StatbarSignals(
            costBasisToday: CostBasis(
                estimatedCost: 14.82,
                reportedCost: 0,
                unclassifiedCost: 0,
                estimatedRecords: 42,
                reportedRecords: 0,
                unavailableRecords: 0
            ),
            modelCostBasisToday: [
                "claude-code::claude-sonnet-4-6": CostBasis(
                    estimatedCost: 8.42, reportedCost: 0, unclassifiedCost: 0,
                    estimatedRecords: 24, reportedRecords: 0, unavailableRecords: 0
                ),
                "codex::gpt-6-astra": CostBasis(
                    estimatedCost: 4.18, reportedCost: 0, unclassifiedCost: 0,
                    estimatedRecords: 12, reportedRecords: 0, unavailableRecords: 0
                ),
                "claude-code::claude-opus-4-6": CostBasis(
                    estimatedCost: 2.22, reportedCost: 0, unclassifiedCost: 0,
                    estimatedRecords: 6, reportedRecords: 0, unavailableRecords: 0
                ),
            ],
            burnRate: BurnRate(
                costPerHour: activeBurn ? 9.65 : 0,
                tokensPerHour: activeBurn ? 1_920_000 : 0,
                windowMinutes: 60,
                recordsInWindow: activeBurn ? 18 : 0
            ),
            cacheHitToday: CacheHitToday(
                hasCacheTelemetry: true,
                rate: 2_547_360.0 / 2_840_160.0,
                canonicalRate: 0.87,
                readShare: 2_547_360.0 / 2_840_160.0,
                missRate: 0.10,
                freshInputShare: 0.13,
                cacheWriteShare: 0.03,
                cacheReadTokens: 2_547_360,
                cacheWriteTokens: 87_840,
                inputTokens: 292_800,
                freshInputTokens: 292_800,
                totalInputTokens: 2_928_000
            ),
            contextPressure: ContextPressure(
                status: "medium",
                dragShare: 0.18,
                dragTokens: 54_000,
                currentInputTokens: 142_000,
                baselineInputTokens: 88_000,
                turnCount: 16,
                sessionAgeMinutes: 42,
                source: "project_provider_model",
                provider: "claude-code",
                model: "claude-sonnet-4-6",
                project: "sample-web",
                provenance: "estimated",
                reason: "Steady session context growth across 16 turns."
            ),
            projectContextToday: nil,
            pace: PaceSignal(
                multiple: 1.18,
                typicalCostByNow: 12.55,
                actualCostByNow: 14.82,
                daysOfHistory: 28
            ),
            compactionToday: CompactionToday(cost: 0.74, tokens: 124_000, share: 0.05, events: 2),
            subagentToday: SubagentToday(cost: 3.78, tokens: 830_000, records: 20, share: 0.255, shareBasis: "cost"),
            reasoningToday: ReasoningToday(tokens: 112_000, outputTokens: 140_000, share: 0.36, records: 12),
            toolCallsToday: ToolCallsToday(
                byTool: [
                    ToolCallEntry(tool: "Read", cost: 2.84, share: 0.42, calls: 48),
                    ToolCallEntry(tool: "Edit", cost: 2.02, share: 0.30, calls: 22),
                    ToolCallEntry(tool: "Bash", cost: 1.89, share: 0.28, calls: 19),
                ],
                totalCost: 6.75,
                callCount: 89,
                turnsWithTools: 27
            ),
            billingWindow: BillingWindow(
                blockNumber: 1,
                blockStart: blockStartMs,
                blockEnd: blockEndMs,
                remainingSec: 7560,
                elapsedPct: 58.0,
                cost: 11.40,
                tokens: 2_380_000,
                records: 31
            ),
            liveSession: activeBurn
                ? LiveSession(
                    provider: "claude-code",
                    model: "claude-sonnet-4-6",
                    project: "sample-web",
                    ageSeconds: 4,
                    lastRecordCost: 0.14
                )
                : nil,
            timeOfDay: TimeOfDayProfile(
                status: "ok",
                windowDays: 30,
                minDays: 7,
                daysCounted: 28,
                daysSkipped: 2,
                totalCost: 342.18,
                blocks: [
                    TimeOfDayBlock(startHour: 0, endHour: 3, cost: 10.2, share: 0.03),
                    TimeOfDayBlock(startHour: 3, endHour: 6, cost: 6.8, share: 0.02),
                    TimeOfDayBlock(startHour: 6, endHour: 9, cost: 27.4, share: 0.08),
                    TimeOfDayBlock(startHour: 9, endHour: 12, cost: 75.3, share: 0.22),
                    TimeOfDayBlock(startHour: 12, endHour: 15, cost: 68.4, share: 0.20),
                    TimeOfDayBlock(startHour: 15, endHour: 18, cost: 92.4, share: 0.27),
                    TimeOfDayBlock(startHour: 18, endHour: 21, cost: 44.5, share: 0.13),
                    TimeOfDayBlock(startHour: 21, endHour: 24, cost: 17.1, share: 0.05),
                ],
                peak: TimeOfDayBlock(startHour: 15, endHour: 18, cost: 92.4, share: 0.27)
            )
        )

        loader.isWarming = false
        loader.hasFreshData = true
        loader.isDaemonAlive = true
        loader.lastError = nil
        loader.lastSuccessfulFetchAt = now
        loader.pricingMtime = (now.timeIntervalSince1970 - 3600) * 1000
        loader.totalTokens = 64_250_000
        loader.totalCost = 342.18
        loader.todayTokens = 3_180_000
        loader.todayCost = 14.82
        loader.todayInputTokens = 292_800
        loader.todayOutputTokens = 140_000
        loader.todayCachedTokens = 2_635_200
        loader.stats = StatsData(
            totalCost: 342.18,
            totalTokens: 64_250_000,
            activeDays: 42,
            projects: projects.count,
            longestStreak: 14
        )
        loader.allDaily = daily
        loader.recentDaily = Array(daily.suffix(7))
        loader.todayModels = models
        loader.topModels = models
        loader.todayProjects = projects
        loader.sessions = projects
        loader.statbarSignals = signals
        loader.liveContextFillPct = activeBurn ? 48.0 : 12.0
        loader.blockPct = 58.0
        loader.crossToolComparison = CrossToolComparison(
            todayActualCost: 14.82,
            todayTokens: CrossToolTokens(
                input: 292_800,
                output: 140_000,
                cacheRead: 2_547_360,
                cacheWrite: 87_840,
                reasoning: 112_000
            ),
            projections: [
                CrossToolProjection(model: "claude-sonnet-4-6", provider: "claude-code", projectedCost: 12.90),
                CrossToolProjection(model: "gpt-6-astra", provider: "codex", projectedCost: 14.15),
                CrossToolProjection(model: "claude-opus-4-6", provider: "claude-code", projectedCost: 38.40),
            ]
        )

        let nowMs = now.timeIntervalSince1970 * 1000
        let nodes: [AgentAttributionNode] = [
            AgentAttributionNode(
                id: "claude-code:sess-sample-web",
                agentId: "sess-sample-web",
                parentId: nil,
                provider: "claude-code",
                project: "sample-web",
                name: nil,
                role: "main",
                group: nil,
                isSubagent: false,
                models: ["claude-sonnet-4-6"],
                inputTokens: 77_800,
                outputTokens: 42_000,
                cacheReadTokens: 1_232_360,
                cacheWriteTokens: 47_840,
                reasoningTokens: 0,
                totalTokens: 1_400_000,
                cost: 6.11,
                responses: 18,
                cacheEfficiency: 1_232_360.0 / 1_358_000.0,
                cacheMissRate: 125_640.0 / 1_358_000.0,
                costPerResponse: 6.11 / 18.0,
                firstSeen: nowMs - 7_200_000,
                lastSeen: nowMs - 120_000,
                subtreeTokens: 1_960_000,
                subtreeCost: 8.95,
                subtreeResponses: 32
            ),
            AgentAttributionNode(
                id: "claude-code:sub-scout",
                agentId: "sub-scout",
                parentId: "claude-code:sess-sample-web",
                provider: "claude-code",
                project: "sample-web",
                name: "Scout",
                role: "Explore",
                group: "alpha-swarm",
                isSubagent: true,
                models: ["claude-sonnet-4-6"],
                inputTokens: 20_000,
                outputTokens: 14_000,
                cacheReadTokens: 310_000,
                cacheWriteTokens: 16_000,
                reasoningTokens: 0,
                totalTokens: 360_000,
                cost: 1.82,
                responses: 9,
                cacheEfficiency: 310_000.0 / 346_000.0,
                cacheMissRate: 36_000.0 / 346_000.0,
                costPerResponse: 1.82 / 9.0,
                firstSeen: nowMs - 5_400_000,
                lastSeen: nowMs - 240_000,
                subtreeTokens: nil,
                subtreeCost: nil,
                subtreeResponses: nil
            ),
            AgentAttributionNode(
                id: "claude-code:sub-a8f31c90",
                agentId: "sub-a8f31c90",
                parentId: "claude-code:sess-sample-web",
                provider: "claude-code",
                project: "sample-web",
                name: nil,
                role: "Plan",
                group: nil,
                isSubagent: true,
                models: ["claude-sonnet-4-6"],
                inputTokens: 22_000,
                outputTokens: 8_000,
                cacheReadTokens: 162_000,
                cacheWriteTokens: 8_000,
                reasoningTokens: 0,
                totalTokens: 200_000,
                cost: 1.02,
                responses: 5,
                cacheEfficiency: 162_000.0 / 192_000.0,
                cacheMissRate: 30_000.0 / 192_000.0,
                costPerResponse: 1.02 / 5.0,
                firstSeen: nowMs - 4_800_000,
                lastSeen: nowMs - 360_000,
                subtreeTokens: nil,
                subtreeCost: nil,
                subtreeResponses: nil
            ),
            AgentAttributionNode(
                id: "codex:thread-builder",
                agentId: "thread-builder",
                parentId: nil,
                provider: "codex",
                project: "tokmeter-demo",
                name: "Builder",
                role: "cli",
                group: nil,
                isSubagent: false,
                models: ["gpt-6-astra"],
                inputTokens: 105_000,
                outputTokens: 36_000,
                cacheReadTokens: 520_000,
                cacheWriteTokens: 0,
                reasoningTokens: 89_000,
                totalTokens: 750_000,
                cost: 3.55,
                responses: 9,
                cacheEfficiency: 520_000.0 / 625_000.0,
                cacheMissRate: 105_000.0 / 625_000.0,
                costPerResponse: 3.55 / 9.0,
                firstSeen: nowMs - 3_600_000,
                lastSeen: nowMs - 180_000,
                subtreeTokens: 920_000,
                subtreeCost: 4.18,
                subtreeResponses: 12
            ),
            AgentAttributionNode(
                id: "codex:thread-reviewer",
                agentId: "thread-reviewer",
                parentId: "codex:thread-builder",
                provider: "codex",
                project: "tokmeter-demo",
                name: "Reviewer",
                role: "subagent",
                group: nil,
                isSubagent: true,
                models: ["gpt-6-astra"],
                inputTokens: 35_000,
                outputTokens: 12_000,
                cacheReadTokens: 100_000,
                cacheWriteTokens: 0,
                reasoningTokens: 23_000,
                totalTokens: 170_000,
                cost: 0.63,
                responses: 3,
                cacheEfficiency: 100_000.0 / 135_000.0,
                cacheMissRate: 35_000.0 / 135_000.0,
                costPerResponse: 0.63 / 3.0,
                firstSeen: nowMs - 2_400_000,
                lastSeen: nowMs - 200_000,
                subtreeTokens: nil,
                subtreeCost: nil,
                subtreeResponses: nil
            ),
            AgentAttributionNode(
                id: "claude-code:sess-opus-gate",
                agentId: "sess-opus-gate",
                parentId: nil,
                provider: "claude-code",
                project: "api-gateway",
                name: nil,
                role: nil,
                group: nil,
                isSubagent: false,
                models: ["claude-opus-4-6"],
                inputTokens: 21_000,
                outputTokens: 20_000,
                cacheReadTokens: 168_000,
                cacheWriteTokens: 11_000,
                reasoningTokens: 0,
                totalTokens: 220_000,
                cost: 1.38,
                responses: 4,
                cacheEfficiency: 168_000.0 / 200_000.0,
                cacheMissRate: 32_000.0 / 200_000.0,
                costPerResponse: 1.38 / 4.0,
                firstSeen: nowMs - 1_800_000,
                lastSeen: nowMs - 900_000,
                subtreeTokens: nil,
                subtreeCost: nil,
                subtreeResponses: nil
            ),
            AgentAttributionNode(
                id: "claude-code:sub-orphan-runner",
                agentId: "sub-orphan-runner",
                parentId: "claude-code:yesterday-root",
                provider: "claude-code",
                project: "tokmeter-demo",
                name: nil,
                role: "TestRunner",
                group: nil,
                isSubagent: true,
                models: ["claude-opus-4-6"],
                inputTokens: 12_000,
                outputTokens: 8_000,
                cacheReadTokens: 55_000,
                cacheWriteTokens: 5_000,
                reasoningTokens: 0,
                totalTokens: 80_000,
                cost: 0.31,
                responses: 3,
                cacheEfficiency: 55_000.0 / 72_000.0,
                cacheMissRate: 17_000.0 / 72_000.0,
                costPerResponse: 0.31 / 3.0,
                firstSeen: nowMs - 1_200_000,
                lastSeen: nowMs - 600_000,
                subtreeTokens: nil,
                subtreeCost: nil,
                subtreeResponses: nil
            ),
        ]
        loader.agentMission = AgentMissionPayload(
            scope: "today",
            computedAt: nowMs,
            totalCost: 14.82,
            totalTokens: 3_180_000,
            totalResponses: 51,
            subagentCost: 3.78,
            subagentShare: 3.78 / 14.82,
            nodes: nodes
        )

        let recentOnlyNode = AgentAttributionNode(
            id: "claude-code:yesterday-root",
            agentId: "yesterday-root",
            parentId: nil,
            provider: "claude-code",
            project: "tokmeter-demo",
            name: "NightSweep",
            role: "main",
            group: nil,
            isSubagent: false,
            models: ["claude-opus-4-6"],
            inputTokens: 110_000,
            outputTokens: 52_000,
            cacheReadTokens: 1_180_000,
            cacheWriteTokens: 78_000,
            reasoningTokens: 0,
            totalTokens: 1_420_000,
            cost: 6.45,
            responses: 19,
            cacheEfficiency: 1_180_000.0 / 1_368_000.0,
            cacheMissRate: 188_000.0 / 1_368_000.0,
            costPerResponse: 6.45 / 19.0,
            firstSeen: nowMs - 86_400_000,
            lastSeen: nowMs - 64_800_000,
            subtreeTokens: 1_500_000,
            subtreeCost: 6.76,
            subtreeResponses: 22
        )
        let recentNodes = nodes + [recentOnlyNode]
        let recentTotals = AgentBoardModel.ownTotals(for: recentNodes)
        loader.recentAgentMission = AgentMissionPayload(
            scope: "recent",
            computedAt: nowMs,
            totalCost: recentTotals.cost,
            totalTokens: recentTotals.tokens,
            totalResponses: recentTotals.responses,
            subagentCost: recentTotals.subagentCost,
            subagentShare: recentTotals.cost > 0 ? recentTotals.subagentCost / recentTotals.cost : 0,
            nodes: recentNodes
        )
    }

    /// Exports synthetic PNG snapshots for all 8 flagship themes into `directory`
    /// when launched with `--demo --capture-dir <path>`.
    @MainActor
    static func exportCaptures(to directory: String, activeBurn: Bool) throws {
        let root = URL(fileURLWithPath: directory)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        DayClock.shared.setDemoHour(DemoLaunchOptions.current.hour)
        let loader = makeLoader(activeBurn: activeBurn)
        for theme in AppTheme.allCases {
            for expanded in [false, true] {
                let popover = VStack(alignment: .leading, spacing: 0) {
                    HeroHeader(
                        loader: loader,
                        theme: theme,
                        breathToggle: false,
                        isVisible: false,
                        showCachePanel: .constant(false)
                    )
                    UsageOverview(
                        loader: loader,
                        theme: theme,
                        showUsageDetails: .constant(expanded),
                        isVisible: false
                    )
                    .padding(16)
                }
                .frame(width: 400)
                .background(
                    LinearGradient(
                        colors: theme.backgroundMode.gradientColors(),
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                )
                .environment(\.colorScheme, theme.backgroundMode.isLight ? .light : .dark)

                let renderer = ImageRenderer(content: popover)
                renderer.scale = 2
                if let image = renderer.nsImage,
                   let tiff = image.tiffRepresentation,
                   let bitmap = NSBitmapImageRep(data: tiff),
                   let png = bitmap.representation(using: .png, properties: [:]) {
                    let suffix = expanded ? "expanded" : "collapsed"
                    try png.write(to: root.appendingPathComponent("demo-\(theme.rawValue)-\(suffix).png"))
                }
            }
        }
    }
}

/// Interactive controls shown ONLY when `--demo` is active.
struct DemoInspectorBar: View {
    @ObservedObject var loader: TokmeterLoader
    @Binding var theme: AppTheme
    @Binding var solarHour: Double
    @Binding var activeBurn: Bool

    private var phaseLabel: String {
        switch solarHour {
        case 5.5..<7.5:   return "Dawn"
        case 7.5..<16.5:  return "Day"
        case 16.5..<18.5: return "Golden"
        case 18.5..<20.0: return "Dusk"
        default:          return "Night"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Label("DEMO", systemImage: "sparkles")
                    .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                    .foregroundStyle(theme.colors.accent)
                Picker("Theme", selection: $theme) {
                    ForEach(AppTheme.allCases) { item in
                        Text(item.displayName).tag(item)
                    }
                }
                .labelsHidden()
                .controlSize(.mini)
                .frame(maxWidth: 110)

                Spacer(minLength: 4)

                Toggle("Burn", isOn: $activeBurn)
                    .toggleStyle(.switch)
                    .controlSize(.mini)
                    .font(.system(size: 10, weight: .medium))
            }

            HStack(spacing: 8) {
                Text("Solar \(Int(solarHour)):00 · \(phaseLabel)")
                    .font(.system(size: 9.5, design: .monospaced))
                    .foregroundStyle(theme.backgroundMode.secondaryTextColor)
                    .frame(width: 122, alignment: .leading)
                Slider(value: $solarHour, in: 0...24, step: 0.5)
                    .controlSize(.mini)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(theme.backgroundMode.surfaceColor.opacity(0.92))
        .overlay(alignment: .bottom) {
            Divider().opacity(0.3)
        }
        .onChange(of: activeBurn) { _, isBurning in
            DemoFixture.apply(to: loader, activeBurn: isBurning)
        }
        .onChange(of: solarHour) { _, newHour in
            DayClock.shared.setDemoHour(newHour)
        }
    }
}
