import AppKit
import SwiftUI
import XCTest
@testable import TokmeterBar

final class PopoverLayoutTests: XCTestCase {
    @MainActor
    func testFullPopoverHasUsageContentOnFirstLayout() throws {
        for theme in AppTheme.allCases {
            for expanded in [false, true] {
                try checkFullPopover(expanded: expanded, theme: theme)
            }
        }
    }

    @MainActor
    private func checkFullPopover(expanded: Bool, theme: AppTheme) throws {
        let loader = TokmeterLoader(startPolling: false)
        loader.isWarming = false
        loader.pricingMtime = Date().timeIntervalSince1970 * 1000
        loader.healthStatus = HealthStatus(unpricedModels: ["sample-missing-a", "sample-missing-b"], unpricedRecords: 2)
        loader.pricingAnomalies = AnomaliesResponse(anomalies: (1...5).map {
            PricingAnomaly(ts: 0, key: "sample-model-\($0)", field: "input", side: "increase",
                           previous: 1, current: 2, deltaPct: 100)
        }, total: 5, cappedAt: 100)
        let preferences = try XCTUnwrap(UserDefaults(suiteName: "TokmeterPopoverLayoutTests"))
        let host = NSHostingView(rootView:
            TokmeterBarView(loader: loader, updater: UpdaterController(startingUpdater: false),
                            theme: theme, usageDetailsExpanded: expanded)
                .defaultAppStorage(preferences)
                .environment(\.colorScheme, theme.backgroundMode.isLight ? .light : .dark))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 1),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        func settle() -> CGFloat {
            for _ in 0..<10 {
                host.layoutSubtreeIfNeeded()
                window.setContentSize(host.fittingSize)
                RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            }
            return host.fittingSize.height
        }
        // Even with no usage records, the explanation and disclosure must fit
        // between the actual production hero and footer on the first opening.
        let emptyHeight = settle()
        XCTAssertGreaterThan(emptyHeight, 200, "\(theme.rawValue) empty height")
        XCTAssertLessThan(emptyHeight, theme.skin == nil ? 450 : 500, "\(theme.rawValue) empty height")
        loader.todayModels = [ModelUsage(model: "sample-model", provider: "codex", cost: 1,
                                        tokens: 100, inputTokens: 80, outputTokens: 20,
                                        cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0)]
        loader.topModels = loader.todayModels
        loader.todayProjects = [ProjectData(project: "sample-project", totalCost: 1,
                                           totalTokens: 100, activeDays: 1, lastUsed: nil)]
        let populatedHeight = settle()
        XCTAssertGreaterThan(populatedHeight, emptyHeight + 100)
        if let directory = ProcessInfo.processInfo.environment["TOKMETER_UI_QA_DIR"] {
            let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                .write(to: URL(fileURLWithPath: directory)
                    .appendingPathComponent("full-\(theme.rawValue)-popover-\(expanded ? "expanded" : "collapsed").png"))
        }
        loader.todayModels = []
        loader.topModels = []
        loader.todayProjects = []
        XCTAssertEqual(settle(), emptyHeight, accuracy: 1)
        window.contentView = nil
    }

    @MainActor
    func testUsageDisclosureResizesAndAdaptsToAvailableHeight() {
        let model = DisclosureModel()
        let loader = TokmeterLoader(startPolling: false)
        loader.isWarming = false
        let host = NSHostingView(rootView: DisclosureFixture(model: model, loader: loader))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 1),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = host
        func settle() -> CGFloat {
            for _ in 0..<10 {
                host.layoutSubtreeIfNeeded()
                window.setContentSize(host.fittingSize)
                RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            }
            return host.fittingSize.height
        }
        let collapsed = settle()
        XCTAssertGreaterThan(collapsed, 30)
        model.expanded = true
        let expanded = settle()
        XCTAssertGreaterThan(expanded, collapsed + 80)
        model.maximumHeight = 100
        XCTAssertEqual(settle(), 100, accuracy: 1)
        model.maximumHeight = 600
        XCTAssertEqual(settle(), expanded, accuracy: 1)
        model.expanded = false
        XCTAssertEqual(settle(), collapsed, accuracy: 1)
        window.contentView = nil
    }

    @MainActor
    func testScrollAreaGrowsCapsAndShrinksWithContent() {
        let model = HeightModel()
        let host = NSHostingView(rootView: LayoutFixture(model: model))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 600),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = host
        func measuredHeight() -> CGFloat {
            // Geometry preferences commit on the next layout/run-loop turn.
            for _ in 0..<5 {
                host.layoutSubtreeIfNeeded()
                RunLoop.main.run(until: Date().addingTimeInterval(0.02))
            }
            return host.fittingSize.height
        }
        XCTAssertEqual(measuredHeight(), 160, accuracy: 1)
        model.height = 900
        XCTAssertEqual(measuredHeight(), 360, accuracy: 1)
        model.height = 100
        XCTAssertEqual(measuredHeight(), 160, accuracy: 1)
        window.contentView = nil
    }

    @MainActor
    func testInlineFlowLayoutWrapsWithinProposedWidth() {
        let view = InlineFlowLayout(horizontalSpacing: 8, verticalSpacing: 3) {
            Text("gemini-4-hydrogen $9.77").font(.system(size: 9, design: .monospaced))
            Text("gemini-4-neon $2.09").font(.system(size: 9, design: .monospaced))
            Text("gemini-flash-worker-preview $0.85").font(.system(size: 9, design: .monospaced))
            Text("+1").font(.system(size: 9, design: .monospaced))
        }
        .frame(width: 200, alignment: .leading)

        let host = NSHostingView(rootView: view)
        host.layoutSubtreeIfNeeded()
        XCTAssertLessThanOrEqual(host.fittingSize.width, 200.5)
        XCTAssertGreaterThan(host.fittingSize.height, 20, "Wrapped flow layout should expand onto multiple rows")

        let clampedSingleItem = InlineFlowLayout(horizontalSpacing: 8, verticalSpacing: 3) {
            Text("super-long-single-model-identifier-without-spaces $12.34")
                .font(.system(size: 9, design: .monospaced))
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .frame(width: 120, alignment: .leading)
        let singleHost = NSHostingView(rootView: clampedSingleItem)
        singleHost.layoutSubtreeIfNeeded()
        XCTAssertLessThanOrEqual(singleHost.fittingSize.width, 120.5)

        let unconstrained = InlineFlowLayout(horizontalSpacing: 8, verticalSpacing: 3) {
            Text("short-a $1.00").font(.system(size: 9, design: .monospaced))
            Text("short-b $2.00").font(.system(size: 9, design: .monospaced))
        }
        let unconstrainedHost = NSHostingView(rootView: unconstrained)
        unconstrainedHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(unconstrainedHost.fittingSize.width, 80)
        XCTAssertLessThanOrEqual(unconstrainedHost.fittingSize.height, 20)
    }

    @MainActor
    func testSplitBarSegmentWidthsNeverExceedTotalWidth() {
        let shares = [0.82, 0.18, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
        let spacing: CGFloat = 2
        let totalWidth: CGFloat = 340
        let widths = SplitBarLayout.segmentWidths(shares: shares, totalWidth: totalWidth, spacing: spacing, minWidth: 2)
        XCTAssertEqual(widths.count, shares.count)
        for width in widths {
            XCTAssertGreaterThanOrEqual(width, 2)
        }
        let gaps = CGFloat(shares.count - 1) * spacing
        XCTAssertLessThanOrEqual(widths.reduce(0, +) + gaps, totalWidth + 0.01)
    }

    @MainActor
    func testLongMultiModelProjectNeverOverflowsPopoverHorizontally() throws {
        let aurivaJson = #"""
        {"project":"AUriva","totalCost":26.78,"totalTokens":2890000000,"activeDays":1,"lastUsed":1,
         "subagentTokens":2716000000,"subagentCost":25.17,"subagentRecords":13468,
         "providers":[{"provider":"antigravity","totalTokens":2890000000,"cost":26.78,"models":[],"percentageOfTotal":1}],
         "models":[
           {"provider":"antigravity","model":"gemini-4-hydrogen","totalTokens":2700000000,"cost":19.77},
           {"provider":"antigravity","model":"gemini-4-neon","totalTokens":150000000,"cost":6.09},
           {"provider":"antigravity","model":"gemini-flash-worker-preview","totalTokens":30000000,"cost":0.92},
           {"provider":"antigravity","model":"deepseek-flash-v3-experimental","totalTokens":10000000,"cost":0.0}
         ]}
        """#
        let swarmJson = #"""
        {"project":"swarm-omega-1000-ann-b28b1503-extra-long-project-name","totalCost":14.03,"totalTokens":198000000,"activeDays":1,"lastUsed":1,
         "subagentTokens":74000000,"subagentCost":5.20,"subagentRecords":42,
         "providers":[
           {"provider":"claude-code","totalTokens":132000000,"cost":10.02,"models":["opus-5-5"],"percentageOfTotal":0.7142},
           {"provider":"antigravity","totalTokens":66000000,"cost":4.01,"models":["opus-5-5"],"percentageOfTotal":0.2858}
         ],
         "models":[
           {"provider":"claude-code","model":"opus-5-5","totalTokens":132000000,"cost":10.02},
           {"provider":"antigravity","model":"opus-5-5","totalTokens":66000000,"cost":4.01}
         ]}
        """#
        let auriva = try JSONDecoder().decode(ProjectData.self, from: Data(aurivaJson.utf8))
        let swarm = try JSONDecoder().decode(ProjectData.self, from: Data(swarmJson.utf8))
        XCTAssertEqual(auriva.subagentSummaryLabel, "94% subagents")
        XCTAssertEqual(swarm.subagentSummaryLabel, "37% subagents")
        // Same project and model, separate providers. The subagent share is
        // already included in the project total.
        XCTAssertEqual(swarm.agentModels.map(\.id), ["claude-code::opus-5-5", "antigravity::opus-5-5"])
        XCTAssertEqual(swarm.uniqueModels.count, 1)
        let summary = try XCTUnwrap(swarm.uniqueModels.first)
        XCTAssertEqual(summary.providers, ["claude-code", "antigravity"])
        XCTAssertEqual(summary.totalTokens, swarm.totalTokens)
        XCTAssertEqual(summary.cost, swarm.totalCost, accuracy: 0.000001)
        let nowSec = Date().timeIntervalSince1970
        let preferences = try XCTUnwrap(UserDefaults(suiteName: "TokmeterPopoverLayoutTests"))

        for theme in AppTheme.allCases {
            let loader = TokmeterLoader(startPolling: false)
            loader.isWarming = false
            loader.pricingMtime = (nowSec - 1200) * 1000
            loader.statbarSignals = StatbarSignals(
                burnRate: BurnRate(costPerHour: 12.40, tokensPerHour: 850_000_000, windowMinutes: 60, recordsInWindow: 312),
                cacheHitToday: CacheHitToday(rate: 0.94, canonicalRate: 0.94, readShare: 0.94, missRate: 0.06, freshInputShare: 0.06, cacheWriteShare: 0, cacheReadTokens: 2_600_000_000, cacheWriteTokens: 0, inputTokens: 170_000_000, freshInputTokens: 170_000_000, totalInputTokens: 2_770_000_000),
                contextPressure: nil,
                projectContextToday: nil,
                pace: PaceSignal(multiple: 1.4, typicalCostByNow: 22.0, actualCostByNow: 31.0, daysOfHistory: 7),
                compactionToday: CompactionToday(cost: 0, tokens: 0, share: 0, events: 0),
                subagentToday: SubagentToday(cost: 30.37, tokens: 2_790_000_000, records: 13510, share: 0.75),
                reasoningToday: ReasoningToday(tokens: 6_500_000, outputTokens: 16_000_000, share: 0.41, records: 900),
                toolCallsToday: ToolCallsToday(byTool: [], totalCost: 0, callCount: 0, turnsWithTools: 0),
                billingWindow: nil,
                liveSession: LiveSession(provider: "antigravity", model: "gemini-4-hydrogen", project: "AUriva", ageSeconds: 18, lastRecordCost: 0.04)
            )
            loader.quotaWindows = [
                QuotaWindow(
                    agent: "claude-code", window: "7d", windowMinutes: 10_080, usedPct: 14,
                    windowStart: nowSec - 86_400, resetsAt: nowSec + 5 * 86_400, sampledAt: (nowSec - 3_600) * 1000,
                    plan: "max", creditsBalance: nil, avgPctPerHour: 0.6, recentPctPerHour: 0.5,
                    hitsLimitAt: nil, verdict: "resets-first"
                ),
                QuotaWindow(
                    agent: "codex", window: "7d", windowMinutes: 10_080, usedPct: 9,
                    windowStart: nowSec - 36_000, resetsAt: nowSec + 6 * 86_400, sampledAt: (nowSec - 7_200) * 1000,
                    plan: "pro", creditsBalance: nil, avgPctPerHour: 3.1, recentPctPerHour: 3.1,
                    hitsLimitAt: nowSec + 2 * 86_400, verdict: "hits-limit"
                ),
                QuotaWindow(
                    agent: "grok-bot", window: "7d", windowMinutes: 10_080, usedPct: 81,
                    windowStart: nowSec - 4 * 86_400, resetsAt: nowSec + 2 * 86_400, sampledAt: (nowSec - 10_800) * 1000,
                    plan: nil, creditsBalance: nil, avgPctPerHour: 0.8, recentPctPerHour: nil,
                    hitsLimitAt: nil, verdict: "resets-first"
                ),
            ]
            loader.todayModels = [
                ModelUsage(model: "gemini-4-hydrogen", provider: "antigravity", cost: 9.77,
                           tokens: 210_000_000, inputTokens: 200_000_000, outputTokens: 10_000_000,
                           cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0),
                ModelUsage(model: "opus-5-5", provider: "claude-code", cost: 8.12,
                           tokens: 120_000_000, inputTokens: 90_000_000, outputTokens: 10_000_000,
                           cacheReadTokens: 20_000_000, cacheWriteTokens: 0, reasoningTokens: 0),
                ModelUsage(model: "gemini-4-neon", provider: "antigravity", cost: 2.09,
                           tokens: 150_000_000, inputTokens: 140_000_000, outputTokens: 10_000_000,
                           cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0),
                ModelUsage(model: "openai/gpt-6-codex", provider: "codex", cost: 0.94,
                           tokens: 45_000_000, inputTokens: 40_000_000, outputTokens: 5_000_000,
                           cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0),
                ModelUsage(model: "gemini-4-hydrogen-preview", provider: "antigravity", cost: 0.42,
                           tokens: 30_000_000, inputTokens: 25_000_000, outputTokens: 5_000_000,
                           cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0),
                ModelUsage(model: "deepseek-flash-v3-experimental", provider: "openrouter", cost: 0.0,
                           tokens: 39_000_000, inputTokens: 35_000_000, outputTokens: 4_000_000,
                           cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0),
            ]
            loader.topModels = loader.todayModels
            loader.todayProjects = [auriva, swarm]

            let isLight = theme.backgroundMode.isLight
            let host = NSHostingView(rootView:
                TokmeterBarView(loader: loader, updater: UpdaterController(startingUpdater: false),
                                theme: theme, usageDetailsExpanded: false)
                    .defaultAppStorage(preferences)
                    .environment(\.colorScheme, isLight ? .light : .dark))
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 1),
                                  styleMask: [.borderless], backing: .buffered, defer: false)
            window.appearance = NSAppearance(named: isLight ? .aqua : .darkAqua)
            window.contentView = host
            for _ in 0..<10 {
                host.layoutSubtreeIfNeeded()
                window.setContentSize(host.fittingSize)
                RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            }

            XCTAssertLessThanOrEqual(host.fittingSize.width, 401, "Popover widened past 400pt on theme \(theme.rawValue)")
            let scrollView = try XCTUnwrap(findFirstScrollView(in: host), "Expected NSScrollView in popover")
            let docWidth = scrollView.documentView?.frame.width ?? 0
            let clipWidth = scrollView.contentView.bounds.width
            XCTAssertGreaterThanOrEqual(
                docWidth,
                350,
                "ScrollView document (\(docWidth)pt) collapsed inside viewport (\(clipWidth)pt) on theme \(theme.rawValue)"
            )
            XCTAssertLessThanOrEqual(
                docWidth,
                clipWidth + 1,
                "ScrollView document (\(docWidth)pt) overflowed viewport (\(clipWidth)pt) on theme \(theme.rawValue)"
            )
            if let directory = ProcessInfo.processInfo.environment["TOKMETER_UI_QA_DIR"] {
                try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
                let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
                host.cacheDisplay(in: host.bounds, to: bitmap)
                try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                    .write(to: URL(fileURLWithPath: directory)
                        .appendingPathComponent("multimodel-\(theme.rawValue).png"))
            }
            window.contentView = nil
        }
    }

    @MainActor
    func testColdStartZeroFramePopoverExpandsScrollDocumentToViewport() throws {
        for theme in AppTheme.allCases {
            try checkColdStartZeroFramePopover(theme: theme)
        }
    }

    @MainActor
    private func checkColdStartZeroFramePopover(theme: AppTheme) throws {
        let loader = TokmeterLoader(startPolling: false)
        loader.isWarming = false
        let preferences = try XCTUnwrap(UserDefaults(suiteName: "TokmeterPopoverLayoutTests"))

        let host = NSHostingView(rootView:
            TokmeterBarView(loader: loader, updater: UpdaterController(startingUpdater: false),
                            theme: theme, usageDetailsExpanded: false)
                .defaultAppStorage(preferences)
                .environment(\.colorScheme, theme.backgroundMode.isLight ? .light : .dark))
        let window = NSWindow(contentRect: .zero, styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: theme.backgroundMode.isLight ? .aqua : .darkAqua)
        window.contentView = host
        for _ in 0..<5 {
            host.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }

        loader.todayModels = [
            ModelUsage(model: "gemini-4-hydrogen", provider: "antigravity", cost: 2.94,
                       tokens: 210_000_000, inputTokens: 200_000_000, outputTokens: 10_000_000,
                       cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0),
        ]
        loader.topModels = loader.todayModels
        loader.todayProjects = [
            ProjectData(project: "inkling", totalCost: 2.94, totalTokens: 746_400_000, activeDays: 1, lastUsed: nil),
        ]
        for _ in 0..<10 {
            host.layoutSubtreeIfNeeded()
            window.setContentSize(host.fittingSize)
            RunLoop.main.run(until: Date().addingTimeInterval(0.03))
        }

        let scrollView = try XCTUnwrap(findFirstScrollView(in: host), "Expected NSScrollView in popover (\(theme.rawValue))")
        let docWidth = scrollView.documentView?.frame.width ?? 0
        let clipWidth = scrollView.contentView.bounds.width
        XCTAssertGreaterThanOrEqual(docWidth, 350, "ScrollView document collapsed on zero-frame cold start (\(theme.rawValue))")
        XCTAssertLessThanOrEqual(docWidth, clipWidth + 1, "ScrollView overflowed on \(theme.rawValue)")
        window.contentView = nil
    }

    @MainActor
    func testUpdaterDisablesChecksWhenFeedUrlIsMissing() {
        let controller = UpdaterController(startingUpdater: true, bundle: Bundle(for: Self.self))
        XCTAssertFalse(UpdaterController.hasConfiguredFeed(in: Bundle(for: Self.self)))
        XCTAssertFalse(controller.canCheckForUpdates)
    }

    func testProjectSubagentShareAndUnpricedTokenFallback() {
        let unpricedSwarm = ProjectData(
            project: "unpriced-swarm",
            totalCost: 0,
            totalTokens: 1_000_000,
            activeDays: 1,
            lastUsed: 1,
            subagentTokens: 920_000,
            subagentCost: 0,
            subagentRecords: 120
        )
        XCTAssertEqual(unpricedSwarm.subagentShare ?? -1, 0.92, accuracy: 0.001)
        XCTAssertEqual(unpricedSwarm.subagentSummaryLabel, "92% subagents")

        let negligible = ProjectData(
            project: "tiny-sub",
            totalCost: 10.0,
            totalTokens: 100_000,
            activeDays: 1,
            lastUsed: 1,
            subagentTokens: 100,
            subagentCost: 0.01,
            subagentRecords: 1
        )
        XCTAssertNil(negligible.subagentSummaryLabel)
    }

    func testSubagentTodayLineFormatsPricedUnpricedAndZeroStates() {
        XCTAssertNil(SubagentTodayLine.summaryText(for: nil))
        XCTAssertNil(SubagentTodayLine.summaryText(for: SubagentToday(cost: 0, tokens: 0, records: 0, share: 0)))
        XCTAssertNil(SubagentTodayLine.summaryText(for: SubagentToday(cost: 0.10, tokens: 1_000, records: 2, share: 0.03)))

        let priced = SubagentTodayLine.summaryText(
            for: SubagentToday(cost: 30.37, tokens: 2_790_000_000, records: 13_510, share: 0.75)
        )
        XCTAssertEqual(priced, "Subagents · 75% of today · $30.37 · 13,510 turns")

        let unpriced = SubagentTodayLine.summaryText(
            for: SubagentToday(cost: 0, tokens: 668_000_000, records: 3_229, share: 0.97)
        )
        XCTAssertEqual(unpriced, "Subagents · 97% of today · 668.0M tok · 3,229 turns")
        XCTAssertFalse(
            SubagentToday(cost: 0, tokens: 668_000_000, records: 3_229, share: 0.97).tooltipText.contains("$0.00")
        )
        XCTAssertTrue(
            SubagentToday(cost: 0, tokens: 668_000_000, records: 3_229, share: 0.97).tooltipText.contains("unpriced")
        )
    }

    private func findFirstScrollView(in view: NSView) -> NSScrollView? {
        if let sv = view as? NSScrollView { return sv }
        for sub in view.subviews {
            if let found = findFirstScrollView(in: sub) { return found }
        }
        return nil
    }
}

private final class DisclosureModel: ObservableObject {
    @Published var expanded = false
    @Published var maximumHeight: CGFloat = 600
}

private struct DisclosureFixture: View {
    @ObservedObject var model: DisclosureModel
    @ObservedObject var loader: TokmeterLoader
    var body: some View {
        // The production container: PanelStack with a tagged scroll area.
        PanelStack(maxHeight: model.maximumHeight) {
            ScrollView(.vertical, showsIndicators: true) {
                UsageOverview(loader: loader, theme: .terminal, showUsageDetails: $model.expanded)
                    .padding(16)
            }
            .panelScrollArea()
        }
        .frame(width: 400)
        .fixedSize(horizontal: false, vertical: true)
    }
}

private final class HeightModel: ObservableObject {
    @Published var height: CGFloat = 100
}

private struct LayoutFixture: View {
    @ObservedObject var model: HeightModel
    var body: some View {
        // 40 + up to 300 of scroll area + 20 = a 360pt cap.
        PanelStack(maxHeight: 360) {
            Color.clear.frame(height: 40)
            ScrollView(.vertical) {
                Color.blue.frame(height: model.height)
            }
            .panelScrollArea()
            Color.clear.frame(height: 20)
        }
        .frame(width: 400)
        .fixedSize(horizontal: false, vertical: true)
    }
}
