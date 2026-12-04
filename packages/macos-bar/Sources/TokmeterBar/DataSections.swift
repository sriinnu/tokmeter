// DataSections.swift — the three scrolling sections under the stats grid:
//
//   • TOP MODELS — bar per model, width by cost share
//   • LAST 7 DAYS — Swift Charts line + area
//   • SESSIONS — project rows with cost, with "show all" expansion
//
// Each section is its own small View struct so the parent body stays flat.
// Data changes animate with spring easings so refreshes feel live, not
// abrupt — matching the ECG heartbeat in the hero.

import Charts
import SwiftUI

// MARK: - Models section

/// Per-model cost bars. Each row is [icon + name] [bar] [cost].
/// A small "All time / Today" pill toggle switches between the two views.
struct ModelsSection: View {
    @ObservedObject var loader: TokmeterLoader
    let theme: AppTheme
    /// Opens the Rates panel ($ per million per model, and the price source).
    var showRates: Binding<Bool>? = nil

    @State private var showToday: Bool = true
    @State private var showAllModels: Bool = false

    private var c: ThemeColors { theme.colors }
    /// Claude Code logs `<synthetic>` placeholder turns with no tokens and no
    /// cost; they're not a model anyone chose, so they're left out of the list.
    private var availableModels: [ModelUsage] {
        (showToday ? loader.todayModels : loader.topModels)
            .filter { !Fmt.isEmptySynthetic(model: $0.model, tokens: $0.tokens, cost: $0.cost) }
    }
    private var activeModels: [ModelUsage] {
        if showAllModels { return Self.byCostThenTokens(availableModels) }
        // All time spans too many providers to list each one; "Show all" has them.
        guard showToday else { return Array(Self.byCostThenTokens(availableModels).prefix(5)) }
        let ranked = Self.rankedWithEveryProvider(availableModels)
        return ranked + Self.zeroCostSlots(availableModels, excluding: ranked)
    }

    /// Cost first, then tokens, so free models order by the work they did
    /// rather than by whatever order they arrived in.
    static func byCostThenTokens(_ models: [ModelUsage]) -> [ModelUsage] {
        models.sorted {
            if $0.cost != $1.cost { return $0.cost > $1.cost }
            if $0.tokens != $1.tokens { return $0.tokens > $1.tokens }
            return $0.id < $1.id
        }
    }

    /// The top models, plus each remaining provider's top model, free or not.
    /// Cheap and free providers never reach a cost-ranked cut, so one that did
    /// real work would otherwise vanish from the list.
    static func rankedWithEveryProvider(_ models: [ModelUsage], limit: Int = 5) -> [ModelUsage] {
        let sorted = byCostThenTokens(models)
        var seenProviders = Set(sorted.prefix(limit).map(\.provider))
        return sorted.enumerated().filter { index, model in
            let isNewProvider = seenProviders.insert(model.provider).inserted
            return index < limit || isNewProvider
        }.map(\.element)
    }

    /// Today's busiest other $0 models: free tiers and activity whose cost isn't
    /// exposed. A provider's first free model already has its row above.
    static func zeroCostSlots(_ models: [ModelUsage], excluding ranked: [ModelUsage], limit: Int = 3) -> [ModelUsage] {
        let rankedIDs = Set(ranked.map(\.id))
        return Array(byCostThenTokens(models).filter { $0.cost == 0 && !rankedIDs.contains($0.id) }.prefix(limit))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if theme == .paper { InkRule().padding(.bottom, -2) }
            HStack(alignment: .center) {
                SectionHeader(
                    label: showToday ? "TODAY'S MODELS" : "TOP MODELS",
                    count: availableModels.count,
                    theme: theme,
                    ruled: false
                )
                Spacer()
                if let showRates {
                    RatesButton(isPresented: showRates, theme: theme)
                }
                modelTabPill
            }

            if loader.daemonPhase == .warming {
                ForEach(0..<3, id: \.self) { _ in
                    ShimmerBar(width: 280, height: 14, breathToggle: true)
                }
            } else if activeModels.isEmpty {
                Text(showToday ? "No model activity yet today." : "No model data.")
                    .font(.system(size: 10, design: theme.fonts.bodyDesign))
                    .foregroundColor(theme.backgroundMode.secondaryTextColor)
            } else {
                let maxCost = activeModels.first?.cost ?? 1
                let maxTokens = max(activeModels.map(\.tokens).max() ?? 1, 1)
                // The same model can appear under two providers (codex +
                // codex-desktop) — those rows are otherwise byte-identical
                // (glyph and label derive from the model name), so surface
                // the provider on exactly the ambiguous ones.
                let dupNames = Set(
                    Dictionary(grouping: activeModels, by: { Fmt.rowModelName($0.model) })
                        .filter { $0.value.count > 1 }.keys
                )
                ForEach(activeModels) { model in
                    modelRow(model, maxCost: maxCost, maxTokens: maxTokens, showProvider: dupNames.contains(Fmt.rowModelName(model.model)))
                }
                if showAllModels || availableModels.count > activeModels.count {
                    Button(showAllModels ? "Show fewer" : "Show all \(availableModels.count) models") {
                        showAllModels.toggle()
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 10, design: theme.fonts.bodyDesign))
                    .foregroundColor(theme.backgroundMode.secondaryTextColor)
                }
            }
        }
    }

    @ViewBuilder
    private var modelTabPill: some View {
        if let custom = theme.skin?.spec.modelTabs(showToday: $showToday, theme: theme) {
            custom
        } else {
            standardTabPill
        }
    }

    private var standardTabPill: some View {
        HStack(spacing: 0) {
            tabButton(label: "All", active: !showToday) { showToday = false }
            tabButton(label: "Today", active: showToday)  { showToday = true }
        }
        .background(theme == .paper ? nil : Capsule().fill(Color.primary.opacity(0.06)))
    }

    private func tabButton(label: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: { withAnimation(.spring(response: 0.25, dampingFraction: 0.80)) { action() } }) {
            Text(label)
                .font(.system(size: 9, weight: active ? .semibold : .regular, design: theme.fonts.bodyDesign))
                .foregroundColor(active ? theme.backgroundMode.primaryTextColor : theme.backgroundMode.secondaryTextColor)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(active && theme != .paper ? Capsule().fill(c.accent.opacity(0.18)) : nil)
                .overlay(alignment: .bottom) {
                    if active && theme == .paper { InkRule(weight: 1.5).padding(.horizontal, 7) }
                }
        }
        .buttonStyle(.plain)
    }

    /// True whenever cost is honestly $0 rather than guessed — covers both
    /// quota-billed/activity-only clients (VS Code Copilot, Antigravity —
    /// zero tokens AND zero cost, nothing local to measure) and a real-but-
    /// unpriced total (Codex Desktop's SQLite fallback — a genuine non-zero
    /// token count with cost intentionally left unexposed rather than
    /// guessing an input/output split to price it from). Drawn distinctly so
    /// neither case reads as "$0.00 = confirmed free."
    private func isActivityOnly(_ model: ModelUsage) -> Bool {
        Self.hidesPrice(model, basis: showToday ? loader.statbarSignals?.modelCostBasisToday?[model.id] : nil)
    }

    /// True when a row has no dollars to show. A free model's $0 is reported,
    /// so the check for it comes before the cost basis would call it priced.
    static func hidesPrice(_ model: ModelUsage, basis: CostBasis?) -> Bool {
        guard model.cost == 0 else { return false }
        if Fmt.isFreeModel(model.model) { return true }
        if let basis {
            return basis.unavailableRecords > 0 || basis.estimatedRecords + basis.reportedRecords == 0
        }
        return true
    }

    private func modelRow(_ model: ModelUsage, maxCost: Double, maxTokens: Int, showProvider: Bool = false) -> some View {
        styledModelRow(model, maxCost: maxCost, maxTokens: maxTokens, showProvider: showProvider)
            // Names truncate; hovering shows the full id in every theme.
            .modelNamePill(model.model, provider: model.provider, theme: theme)
            .accessibilityHint(model.model)
    }

    @ViewBuilder
    private func styledModelRow(_ model: ModelUsage, maxCost: Double, maxTokens: Int, showProvider: Bool) -> some View {
        let activityOnly = isActivityOnly(model)
        let subtitle = rowSubtitle(model, activityOnly: activityOnly, showProvider: showProvider)
        if let skin = theme.skin {
            let activityShare = activityOnly
                ? (model.tokens > 0 ? max(0.12, min(1.0, Double(model.tokens) / Double(maxTokens))) : 0)
                : min(model.cost / max(maxCost, 0.01), 1.0)
            SkinModelRow(skin: skin, row: ModelRowData(
                model: model,
                name: Fmt.rowModelName(model.model),
                provider: subtitle,
                share: activityShare,
                activityOnly: activityOnly,
                help: modelHelp(model, activityOnly: activityOnly)
            ), theme: theme)
        } else if theme == .paper {
            paperModelRow(model, maxCost: maxCost, maxTokens: maxTokens, subtitle: subtitle, activityOnly: activityOnly)
        } else {
            standardModelRow(model, maxCost: maxCost, maxTokens: maxTokens, subtitle: subtitle, activityOnly: activityOnly)
        }
    }

    /// Paper: a newspaper column chart. Serif name, a thin ink bar on a
    /// hairline track, the figure in ink. The token mix stays in the tooltip.
    private func paperModelRow(_ model: ModelUsage, maxCost: Double, maxTokens: Int, subtitle: String?, activityOnly: Bool) -> some View {
        let isFree = Fmt.isFreeModel(model.model)
        let pct = activityOnly
            ? (model.tokens > 0 ? max(0.12, min(1.0, Double(model.tokens) / Double(maxTokens))) : 0.12)
            : min(model.cost / max(maxCost, 0.01), 1.0)
        return HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 0) {
                Text(Fmt.rowModelName(model.model))
                    .font(Broadsheet.display(12.5, weight: .semibold))
                    .foregroundColor(Broadsheet.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if let subtitle {
                    Text(subtitle)
                        .font(.system(size: 9, design: .serif).italic())
                        .foregroundColor(Broadsheet.muted)
                        .lineLimit(1)
                }
            }
            .frame(width: 132, alignment: .leading)
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Rectangle().fill(Broadsheet.ink.opacity(0.18)).frame(height: 0.5)
                    Rectangle()
                        .fill(activityOnly ? Broadsheet.muted.opacity(0.5) : Broadsheet.ink)
                        .frame(width: safeDim(geo.size.width * CGFloat(pct), floor: 3), height: 4)
                }
                .frame(maxHeight: .infinity)
                .animation(.spring(response: 0.6, dampingFraction: 0.75), value: pct)
            }
            .frame(height: 8)
            .help(modelHelp(model, activityOnly: activityOnly))
            Text(activityOnly ? (isFree ? "free" : "n/a") : Fmt.money(model.cost))
                .font(activityOnly
                      ? .system(size: 10, design: .serif).italic()
                      : Broadsheet.display(12.5, weight: .bold).monospacedDigit())
                .foregroundColor(activityOnly ? Broadsheet.muted : Broadsheet.ink)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
                .frame(width: 56, alignment: .trailing)
                .help(activityOnly ? (isFree ? "Free model: \(model.tokens.formatted()) tokens" : "Price unavailable") : "")
        }
        .padding(.vertical, 1)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(activityOnly
            ? "\(Fmt.rowModelName(model.model)): \(isFree ? "free" : "price unavailable")\(model.tokens > 0 ? ", \(Fmt.number(model.tokens)) tokens" : "")"
            : "\(Fmt.rowModelName(model.model)): \(Fmt.money(model.cost))")
    }

    /// The line under a row's name: which route served it, and token volume
    /// when a row has no dollar cost to show (free tier or unpriced model).
    private func rowSubtitle(_ model: ModelUsage, activityOnly: Bool, showProvider: Bool) -> String? {
        let route = Fmt.servedBy(model.model)
        let provider = (showProvider || route != nil) ? (route ?? model.provider) : nil
        guard activityOnly, model.tokens > 0 else { return provider }
        // The name column is narrow, so "tokens" only fits when it's alone.
        let tokens = Fmt.number(model.tokens)
        return provider.map { "\($0) · \(tokens)" } ?? "\(tokens) tokens"
    }

    private func modelHelp(_ model: ModelUsage, activityOnly: Bool) -> String {
        if activityOnly, Fmt.isFreeModel(model.model) {
            return "\(model.tokens.formatted()) tokens. Free model: the provider lists it at $0."
        }
        return activityOnly
            ? (model.tokens > 0
                ? "\(Fmt.number(model.tokens)) tokens. Cost is unavailable because pricing or a reliable token breakdown is missing."
                : "This provider doesn't expose token counts or cost locally — only that you used it.")
            : "\(model.tokens.formatted()) tokens · \(Fmt.moneyExact(model.cost)) cost\n" + compositionTooltip(
                output: model.outputTokens,
                cacheRead: model.cacheReadTokens,
                cacheWrite: model.cacheWriteTokens,
                input: model.inputTokens,
                reasoning: model.reasoningTokens
            )
    }

    private func standardModelRow(_ model: ModelUsage, maxCost: Double, maxTokens: Int, subtitle: String?, activityOnly: Bool) -> some View {
        let pct = activityOnly
            ? (model.tokens > 0 ? max(0.12, min(1.0, Double(model.tokens) / Double(maxTokens))) : 0.12)
            : min(model.cost / max(maxCost, 0.01), 1.0)
        return HStack(spacing: 8) {
            HStack(spacing: 3) {
                ProviderMark(provider: model.provider, size: 12, color: c.accent)
                VStack(alignment: .leading, spacing: 0) {
                    Text(Fmt.rowModelName(model.model))
                        .font(.system(size: 11, weight: .medium, design: .monospaced))
                        .foregroundColor(theme.backgroundMode.primaryTextColor)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if let subtitle {
                        Text(subtitle)
                            .font(.system(size: 8, design: theme.fonts.bodyDesign))
                            .foregroundColor(theme.backgroundMode.secondaryTextColor)
                            .lineLimit(1)
                    }
                }
            }
            .frame(width: 136, alignment: .leading)
            GeometryReader { geo in
                Capsule()
                    .fill(Color.gray.opacity(0.15))
                    .overlay(
                        HStack {
                            Capsule()
                                .fill(
                                    activityOnly
                                        ? AnyShapeStyle(Color.gray.opacity(0.35))
                                        : AnyShapeStyle(compositionFill(
                                            output: model.outputTokens,
                                            cacheRead: model.cacheReadTokens,
                                            cacheWrite: model.cacheWriteTokens,
                                            input: model.inputTokens,
                                            reasoning: model.reasoningTokens,
                                            theme: theme,
                                            fallback: LinearGradient(
                                                colors: [c.secondary, c.warm],
                                                startPoint: .leading, endPoint: .trailing
                                            )
                                        ))
                                )
                                .frame(width: safeDim(geo.size.width * CGFloat(pct), floor: 4))
                            Spacer(minLength: 0)
                        }
                    )
                    .frame(height: 6)
                    .animation(.spring(response: 0.6, dampingFraction: 0.75), value: pct)
            }
            .frame(height: 6)
            .help(modelHelp(model, activityOnly: activityOnly))
            if activityOnly {
                let isFree = Fmt.isFreeModel(model.model)
                Text(isFree ? "free" : "—")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundColor(isFree ? c.accent : theme.backgroundMode.secondaryTextColor)
                    .lineLimit(1)
                    .frame(width: 56, alignment: .trailing)
                    .help(isFree ? "Free model: \(model.tokens.formatted()) tokens" : (model.tokens > 0 ? "Price unavailable: \(model.tokens.formatted()) tokens" : "Price unavailable"))
                    .accessibilityLabel(isFree ? "Free" : (model.tokens > 0 ? "Price unavailable, \(Fmt.number(model.tokens)) tokens" : "Price unavailable"))
            } else {
                Text(Fmt.money(model.cost))
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundColor(theme.costInk)
                    .frame(width: 56, alignment: .trailing)
            }
        }
    }

    // MARK: - Provider glyph (extension C)

}

// MARK: - Week section

/// Last-7-days chart. Style (line / bars / area) comes from
/// `bar.weekChartStyle` in config.json, switchable from the settings popover.
/// Data changes animate with a spring curve so new values glide into place
/// instead of snapping.
struct WeekSection: View {
    @ObservedObject var loader: TokmeterLoader
    @ObservedObject private var configStore = HubConfigStore.shared
    let theme: AppTheme

    /// 0→1 over ~0.9s on first appear. Drives a leading-edge mask so the
    /// chart reveals left-to-right like an ink pen drawing the line.
    @State private var drawProgress: CGFloat = 0
    @State private var hoveredDate: String?

    private var c: ThemeColors { theme.colors }
    private var style: WeekChartStyle { configStore.config.chartStyle }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionHeader(label: "LAST 7 RECORDED DAYS", count: loader.recentDaily.count, theme: theme)

            if loader.daemonPhase == .warming {
                ShimmerBar(width: 340, height: 60, breathToggle: true)
            } else if let custom = theme.skin?.spec.weekChart(
                days: loader.recentDaily, style: style, theme: theme) {
                custom
            } else {
                Chart(loader.recentDaily) { day in
                    if style == .bars {
                        BarMark(
                            x: .value("Date", day.date),
                            y: .value("Cost", day.cost)
                        )
                        .foregroundStyle(theme == .paper ? AnyShapeStyle(Broadsheet.ink) : AnyShapeStyle(LinearGradient(
                            colors: [c.accent, c.accent.opacity(0.45)],
                            startPoint: .top, endPoint: .bottom)))
                        .cornerRadius(theme == .paper ? 0 : 3)
                    } else if style == .area {
                        AreaMark(
                            x: .value("Date", day.date),
                            y: .value("Cost", day.cost)
                        )
                        .foregroundStyle(theme == .paper ? AnyShapeStyle(Broadsheet.ink.opacity(0.12)) : AnyShapeStyle(LinearGradient(
                            colors: [c.accent.opacity(0.55), c.accent.opacity(0.06)],
                            startPoint: .top, endPoint: .bottom)))
                        .interpolationMethod(.catmullRom)

                        LineMark(
                            x: .value("Date", day.date),
                            y: .value("Cost", day.cost)
                        )
                        .foregroundStyle(theme == .paper ? AnyShapeStyle(Broadsheet.ink) : AnyShapeStyle(LinearGradient(
                            colors: [c.accent, c.warm],
                            startPoint: .leading, endPoint: .trailing)))
                        .interpolationMethod(.catmullRom)
                        .lineStyle(StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round))
                    } else {
                        LineMark(
                            x: .value("Date", day.date),
                            y: .value("Cost", day.cost)
                        )
                        .foregroundStyle(theme == .paper ? AnyShapeStyle(Broadsheet.ink) : AnyShapeStyle(LinearGradient(
                            colors: [c.accent, c.warm],
                            startPoint: .leading, endPoint: .trailing)))
                        .interpolationMethod(.catmullRom)
                        .lineStyle(StrokeStyle(lineWidth: theme == .paper ? 1.5 : 2.5, lineCap: .round, lineJoin: .round))

                        AreaMark(
                            x: .value("Date", day.date),
                            y: .value("Cost", day.cost)
                        )
                        .foregroundStyle(theme == .paper ? AnyShapeStyle(Color.clear) : AnyShapeStyle(LinearGradient(
                            colors: [c.accent.opacity(0.3), .clear],
                            startPoint: .top, endPoint: .bottom)))
                        .interpolationMethod(.catmullRom)
                    }

                    // Today, when it's among the recorded days, is the still-
                    // accumulating point — usually a flat tail next to full
                    // days, so give it a marker + its dollar reading or it
                    // reads as "no data for today". The last recorded day is
                    // not necessarily today; after a quiet day it isn't.
                    if LocalDay.isToday(day.date) {
                        PointMark(
                            x: .value("Date", day.date),
                            y: .value("Cost", day.cost)
                        )
                        .foregroundStyle(theme == .paper ? Broadsheet.ink : c.warm)
                        .symbolSize(style == .bars ? 0 : 28)
                        .annotation(
                            position: .top,
                            spacing: 3,
                            overflowResolution: .init(x: .fit(to: .chart), y: .fit(to: .chart))
                        ) {
                            Text(Fmt.cost(day.cost))
                                .font(theme == .paper
                                      ? Broadsheet.display(10, weight: .bold).monospacedDigit()
                                      : .system(size: 8, weight: .semibold, design: .rounded))
                                .foregroundColor(theme.backgroundMode.secondaryTextColor)
                        }
                    }
                }
                .frame(height: 60)
                .chartYAxis(.hidden)
                .chartXAxis {
                    AxisMarks { value in
                        AxisValueLabel {
                            Text(String((value.as(String.self) ?? "").suffix(5)))
                                .font(theme == .paper
                                      ? .system(size: 9, design: .serif).monospacedDigit()
                                      : .system(size: 9, design: .rounded))
                                .foregroundColor(theme.backgroundMode.secondaryTextColor)
                        }
                    }
                }
                // Leading-edge mask animates from 0 to full width on first render.
                // Wrapped here so the chart's own animation modifier still handles
                // data updates after the initial draw-in.
                .mask(
                    GeometryReader { geo in
                        Rectangle()
                            .frame(width: safeDim(geo.size.width * drawProgress))
                    }
                )
                .animation(.spring(response: 0.7, dampingFraction: 0.80), value: loader.recentDaily.map(\.cost))
                .animation(.spring(response: 0.5, dampingFraction: 0.80), value: style)
                .onAppear {
                    withAnimation(.easeOut(duration: 0.9)) { drawProgress = 1.0 }
                }
                .chartOverlay { proxy in
                    GeometryReader { geometry in
                        Color.clear.contentShape(Rectangle())
                            .onContinuousHover { phase in
                                switch phase {
                                case .active(let point):
                                    guard let anchor = proxy.plotFrame else { hoveredDate = nil; return }
                                    let frame = geometry[anchor]
                                    guard frame.contains(point) else { hoveredDate = nil; return }
                                    hoveredDate = proxy.value(atX: point.x - frame.minX, as: String.self)
                                case .ended: hoveredDate = nil
                                }
                            }
                    }
                }
                .overlay(alignment: .topTrailing) {
                    if let day = loader.recentDaily.first(where: { $0.date == hoveredDate }) {
                        DailyUsageTooltip(day: day, theme: theme).offset(y: -30)
                    }
                }

            }
        }
    }
}

// MARK: - Sessions section

/// Per-project rows — basename + day count + cost — with a "Show all N" fold.
struct SessionsSection: View {
    @ObservedObject var loader: TokmeterLoader
    let theme: AppTheme
    @Binding var showAll: Bool

    private var c: ThemeColors { theme.colors }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            SectionHeader(label: "TODAY’S PROJECTS", count: loader.todayProjects.count, theme: theme)

            if loader.daemonPhase == .warming {
                ForEach(0..<5, id: \.self) { _ in
                    ShimmerBar(width: 340, height: 28, breathToggle: true)
                }
            } else {
                let visible = showAll ? loader.todayProjects : Array(loader.todayProjects.prefix(8))
                ForEach(visible) { session in
                    row(session)
                }
                if loader.todayProjects.count > 8 {
                    Button {
                        withAnimation(.spring(response: 0.5, dampingFraction: 0.85)) { showAll.toggle() }
                    } label: {
                        HStack(spacing: 4) {
                            Text(showAll ? "Show fewer" : "Show all \(loader.todayProjects.count)")
                                .font(.system(size: 11, weight: .medium, design: theme.fonts.bodyDesign))
                            Image(systemName: showAll ? "chevron.up" : "chevron.down").font(.system(size: 9))
                        }
                        .foregroundColor(c.accent)
                    }
                    .buttonStyle(.borderless)
                    .padding(.top, 4)
                }
            }
        }
    }

    private func row(_ session: ProjectData) -> some View {
        SessionRow(session: session, theme: theme, rowBackground: AnyView(rowBackground))
    }

    /// A single project row. Has its own @State for hover so only THIS row
    /// re-renders when hovered, not the whole session list.
    private struct SessionRow: View {
        let session: ProjectData
        let theme: AppTheme
        let rowBackground: AnyView

        @State private var hovered = false
        @State private var expanded = false

        private var c: ThemeColors { theme.colors }
        private var agents: [ProjectAgent] { session.agents }
        private var uniqueModels: [ProjectModelSummary] { session.uniqueModels }
        private var showModelSplit: Bool { uniqueModels.count > 1 }
        private var showAgentSplit: Bool { !showModelSplit && agents.count > 1 }

        /// Two colours can't tell five agents apart, so they fade by rank.
        private func agentColor(_ index: Int) -> Color {
            let base = index % 2 == 0 ? c.secondary : c.warm
            return base.opacity(max(0.45, 1 - Double(index / 2) * 0.3))
        }

        private var hasSubrows: Bool {
            showModelSplit || showAgentSplit || expanded || (theme.skin != nil && session.subagentSummaryLabel != nil)
        }

        /// Assign a theme-harmonized family color to each model in the codebase split bar.
        /// Never pick `c.primary` here — in dark themes and dark skins it holds the dark hero
        /// background color, making bar segments and legend dots invisible against black cards.
        private func modelColor(_ model: String, rank: Int) -> Color {
            let lower = model.lowercased()
            let base: Color
            if lower.contains("claude") || lower.hasPrefix("opus") || lower.hasPrefix("sonnet") || lower.hasPrefix("haiku") {
                base = c.warm
            } else if lower.contains("gpt") || lower.contains("codex") || lower.hasPrefix("o1") || lower.hasPrefix("o3") || lower.hasPrefix("o4") {
                base = c.secondary
            } else if lower.contains("gemini") {
                base = c.accent
            } else if lower.contains("deepseek") || lower.contains("qwen") || lower.contains("kimi") {
                base = c.tertiary
            } else {
                base = rank % 2 == 0 ? c.secondary : c.warm
            }
            return base.opacity(max(0.45, 1 - Double(rank) * 0.22))
        }

        /// Multi-model split for the codebase, even when a single multi-model harness ran all of them.
        private var modelSplit: some View {
            VStack(alignment: .leading, spacing: 4) {
                GeometryReader { geo in
                    let widths = SplitBarLayout.segmentWidths(
                        shares: uniqueModels.shares,
                        totalWidth: geo.size.width,
                        spacing: 2,
                        minWidth: 2
                    )
                    HStack(spacing: 2) {
                        ForEach(Array(uniqueModels.enumerated()), id: \.element.id) { index, item in
                            Capsule().fill(modelColor(item.model, rank: index))
                                .frame(width: index < widths.count ? widths[index] : 0)
                        }
                    }
                }
                .frame(height: 4)
                .clipped()
                InlineFlowLayout(horizontalSpacing: 8, verticalSpacing: 3) {
                    ForEach(Array(uniqueModels.prefix(3).enumerated()), id: \.element.id) { index, item in
                        HStack(spacing: 3) {
                            Circle()
                                .fill(modelColor(item.model, rank: index))
                                .frame(width: 5.5, height: 5.5)
                            Text("\(item.model) \(item.legendAmount)")
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                    }
                    if uniqueModels.count > 3 {
                        Text("+\(uniqueModels.count - 3)")
                            .lineLimit(1)
                    }
                }
                .font(.system(size: 9, design: .monospaced))
                .foregroundColor(theme.backgroundMode.secondaryTextColor)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(uniqueModels.map { "\($0.model) \($0.legendAmount)" }.joined(separator: ", "))
        }

        /// The split of a shared project: a bar, then who did what.
        private var agentSplit: some View {
            VStack(alignment: .leading, spacing: 4) {
                GeometryReader { geo in
                    let widths = SplitBarLayout.segmentWidths(
                        shares: agents.shares,
                        totalWidth: geo.size.width,
                        spacing: 2,
                        minWidth: 2
                    )
                    HStack(spacing: 2) {
                        ForEach(Array(agents.enumerated()), id: \.element.id) { index, _ in
                            Capsule().fill(agentColor(index))
                                .frame(width: index < widths.count ? widths[index] : 0)
                        }
                    }
                }
                .frame(height: 4)
                .clipped()
                InlineFlowLayout(horizontalSpacing: 10, verticalSpacing: 3) {
                    ForEach(Array(agents.prefix(3).enumerated()), id: \.element.id) { index, agent in
                        HStack(spacing: 3) {
                            ProviderMark(provider: agent.provider, size: 10, color: agentColor(index))
                            Text("\(ProviderLogos.displayName(agent.provider)) \(agent.legendAmount)")
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                    }
                    if agents.count > 3 {
                        Text("+\(agents.count - 3)")
                            .lineLimit(1)
                    }
                }
                .font(.system(size: 9, design: .monospaced))
                .foregroundColor(theme.backgroundMode.secondaryTextColor)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(agents.map { "\(ProviderLogos.displayName($0.provider)) \($0.legendAmount)" }.joined(separator: ", "))
        }

        private var expandedModels: some View {
            VStack(alignment: .leading, spacing: 3) {
                ForEach(session.agentModels.prefix(8)) { row in
                    HStack(spacing: 5) {
                        ProviderMark(provider: row.provider, size: 10, color: c.accent)
                        Text("\(ProviderLogos.displayName(row.provider)) · \(Fmt.rowModelName(row.model))")
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Spacer(minLength: 6)
                        Text(row.cost > 0 ? Fmt.money(row.cost) : (Fmt.isFreeModel(row.model) ? "free" : "—"))
                            .fixedSize()
                    }
                }
                if session.agentModels.count > 8 { Text("+\(session.agentModels.count - 8) more") }
            }
            .font(.system(size: 10, design: .monospaced))
            .foregroundColor(theme.backgroundMode.secondaryTextColor)
            .padding(.leading, 8)
        }

        private var baseSubtitle: String {
            if uniqueModels.count == 1 {
                return "\(Fmt.number(session.totalTokens)) tokens · \(uniqueModels[0].model)"
            }
            return "\(Fmt.number(session.totalTokens)) tokens today"
        }

        private var subagentBadgeColor: Color {
            if (session.subagentShare ?? 0) >= 0.80 { return theme.statusWarning }
            if theme == .paper { return Broadsheet.ink }
            return theme.backgroundMode.secondaryTextColor
        }

        @ViewBuilder
        private func subtitleLine(font: Font, color: Color) -> some View {
            HStack(spacing: 4) {
                Text(baseSubtitle)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if let sub = session.subagentSummaryLabel {
                    Text("·")
                        .fixedSize()
                        .accessibilityHidden(true)
                    Text(sub)
                        .foregroundColor(subagentBadgeColor)
                        .lineLimit(1)
                        .fixedSize()
                        .help(session.subagentTooltip ?? "")
                }
            }
            .font(font)
            .foregroundColor(color)
        }

        private var subagentSkinRow: some View {
            HStack(spacing: 4) {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundColor(subagentBadgeColor)
                    .accessibilityHidden(true)
                if let sub = session.subagentSummaryLabel {
                    Text(sub)
                        .font(.system(size: 9.5, design: theme.skin != nil ? .monospaced : theme.fonts.bodyDesign))
                        .foregroundColor(subagentBadgeColor)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }
            .padding(.leading, theme == .passbook ? 52 : 0)
            .help(session.subagentTooltip ?? "")
            .accessibilityElement(children: .combine)
        }

        private var standardRow: some View {
            HStack(spacing: 10) {
                Circle().fill(c.secondary).frame(width: 6, height: 6)
                VStack(alignment: .leading, spacing: 1) {
                    Text(Fmt.projectBasename(session.project))
                        .font(.system(size: 12, weight: .medium, design: theme.fonts.bodyDesign))
                        .foregroundColor(theme.backgroundMode.primaryTextColor)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .help(session.project)
                    subtitleLine(
                        font: .system(size: 10, design: theme.fonts.bodyDesign),
                        color: theme.backgroundMode.secondaryTextColor
                    )
                }
                Spacer(minLength: 6)
                HStack(spacing: 4) {
                    Text(Fmt.money(session.totalCost))
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                        .foregroundColor(theme.costInk)
                        .lineLimit(1)
                    if !session.agentModels.isEmpty {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 8.5, weight: .semibold))
                            .foregroundColor(theme.backgroundMode.secondaryTextColor.opacity(0.75))
                    }
                }
                .fixedSize()
            }
        }

        /// `tokmeter ……………… $1.05` over a muted token line. Money in ink.
        private var broadsheetRow: some View {
            VStack(alignment: .leading, spacing: 1) {
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text(Fmt.projectBasename(session.project))
                        .font(.system(size: 13, weight: .bold, design: .serif))
                        .foregroundColor(Broadsheet.ink)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .help(session.project)
                    LeaderDots()
                    HStack(spacing: 4) {
                        Text(Fmt.money(session.totalCost))
                            .font(.system(size: 13, weight: .heavy, design: .serif))
                            .monospacedDigit()
                            .foregroundColor(Broadsheet.ink)
                            .lineLimit(1)
                        if !session.agentModels.isEmpty {
                            Image(systemName: expanded ? "chevron.down" : "chevron.right")
                                .font(.system(size: 8.5, weight: .semibold))
                                .foregroundColor(Broadsheet.muted)
                        }
                    }
                    .fixedSize()
                }
                subtitleLine(
                    font: .system(size: 10.5),
                    color: Broadsheet.muted
                )
            }
            .accessibilityElement(children: .combine)
        }

        @ViewBuilder
        private var headerRow: some View {
            if let skin = theme.skin {
                SkinProjectRow(
                    skin: skin,
                    project: session,
                    theme: theme,
                    showDivider: !hasSubrows,
                    canExpand: !session.agentModels.isEmpty,
                    expanded: expanded
                )
            } else if theme == .paper {
                broadsheetRow
            } else {
                standardRow
            }
        }

        var body: some View {
            VStack(alignment: .leading, spacing: 5) {
                if !session.agentModels.isEmpty {
                    Button {
                        withAnimation(.easeOut(duration: 0.15)) { expanded.toggle() }
                    } label: {
                        headerRow
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Shows which agent used which model")
                } else {
                    headerRow
                }
                if theme.skin != nil, session.subagentSummaryLabel != nil { subagentSkinRow }
                if showModelSplit { modelSplit } else if showAgentSplit { agentSplit }
                if expanded { expandedModels }
                if let skin = theme.skin, hasSubrows {
                    SkinProjectDivider(skin: skin)
                }
            }
            .padding(.horizontal, theme == .paper || theme.skin != nil ? 0 : 10)
            .padding(.vertical, 6)
            .background(
                // Hover flourish: a 1.5pt accent bar fades in on the leading
                // edge. Layered under the theme-aware rowBackground so the
                // chrome stays consistent across themes.
                rowBackground
                    .overlay(alignment: .leading) {
                        if hovered && theme != .paper && theme.skin == nil {
                            Rectangle()
                                .fill(c.accent)
                                .frame(width: 1.5)
                                .transition(.opacity)
                        }
                    }
            )
            .offset(y: hovered ? -1 : 0)
            .animation(.spring(response: 0.32, dampingFraction: 0.80), value: hovered)
            .onHover { hovered = $0 }
        }
    }

    /// Row background adapted per theme's card language — ruled on Paper,
    /// black+green-border on Terminal, material on Glass, etc.
    @ViewBuilder
    private var rowBackground: some View {
        let radius: CGFloat = 8
        switch theme.cardMode {
        case .skin:
            Color.clear // the skin's ProjectRow draws its own chrome
        case .lightPaper:
            RoundedRectangle(cornerRadius: radius)
                .fill(Color.white)
                .shadow(color: Color.black.opacity(0.04), radius: 3, x: 0, y: 1)
        case .paperHairline:
            Rectangle().fill(Color.clear)
                .overlay(alignment: .bottom) {
                    Rectangle().fill(Broadsheet.ink.opacity(0.25)).frame(height: 0.5)
                }
        case .terminalPanel:
            RoundedRectangle(cornerRadius: 4)
                .fill(Color.black)
                .overlay(RoundedRectangle(cornerRadius: 4)
                    .strokeBorder(c.secondary.opacity(0.30), lineWidth: 0.6))
        case .hudPanel:
            RoundedRectangle(cornerRadius: 4)
                .fill(Color.gray.opacity(0.08))
                .overlay(RoundedRectangle(cornerRadius: 4)
                    .strokeBorder(c.secondary.opacity(0.22), lineWidth: 0.5))
        case .neonOutlined:
            RoundedRectangle(cornerRadius: radius)
                .fill(Color.black.opacity(0.30))
                .overlay(RoundedRectangle(cornerRadius: radius)
                    .strokeBorder(c.primary.opacity(0.35), lineWidth: 0.8))
        case .glassFrost:
            FrostedGlassPanel(cornerRadius: radius)
        default:
            RoundedRectangle(cornerRadius: radius).fill(Color.gray.opacity(0.10))
        }
    }
}

/// Compact left-to-right wrapping layout for multi-model and multi-agent legends.
/// Never requests a width wider than the proposed container width; any single item
/// wider than the container is constrained to `maxWidth` so it truncates cleanly.
struct InlineFlowLayout: Layout {
    var horizontalSpacing: CGFloat = 8
    var verticalSpacing: CGFloat = 3

    private struct Row {
        var items: [(index: Int, size: CGSize)] = []
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    private func rows(maxWidth: CGFloat, subviews: Subviews) -> [Row] {
        let limit = maxWidth.isFinite && maxWidth > 0 ? maxWidth : .infinity
        let itemProposal = ProposedViewSize(width: limit.isFinite ? limit : nil, height: nil)
        var result: [Row] = []
        var current = Row()

        for (idx, subview) in subviews.enumerated() {
            var size = subview.sizeThatFits(itemProposal)
            if limit.isFinite { size.width = min(size.width, limit) }
            let needed = current.items.isEmpty ? size.width : current.width + horizontalSpacing + size.width
            if !current.items.isEmpty && needed > limit {
                result.append(current)
                current = Row(items: [(idx, size)], width: size.width, height: size.height)
            } else {
                current.items.append((idx, size))
                current.width = needed
                current.height = max(current.height, size.height)
            }
        }
        if !current.items.isEmpty { result.append(current) }
        return result
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let limit = proposal.width ?? .infinity
        let computed = rows(maxWidth: limit, subviews: subviews)
        let maxRowWidth = computed.map(\.width).max() ?? 0
        let totalHeight = computed.enumerated().reduce(CGFloat(0)) { acc, pair in
            acc + pair.element.height + (pair.offset > 0 ? verticalSpacing : 0)
        }
        let width = (limit.isFinite && limit > 0) ? limit : maxRowWidth
        return CGSize(width: width, height: totalHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let computed = rows(maxWidth: bounds.width, subviews: subviews)
        var y = bounds.minY
        for row in computed {
            var x = bounds.minX
            for item in row.items {
                let yOffset = (row.height - item.size.height) / 2
                subviews[item.index].place(
                    at: CGPoint(x: x, y: y + yOffset),
                    anchor: .topLeading,
                    proposal: ProposedViewSize(width: item.size.width, height: item.size.height)
                )
                x += item.size.width + horizontalSpacing
            }
            y += row.height + verticalSpacing
        }
    }
}

enum SplitBarLayout {
    /// Computes capsule segment widths that each get at least `minWidth` (when space allows)
    /// and whose sum plus inter-segment `spacing` never exceeds `totalWidth`.
    static func segmentWidths(
        shares: [Double],
        totalWidth: CGFloat,
        spacing: CGFloat = 2,
        minWidth: CGFloat = 2
    ) -> [CGFloat] {
        guard !shares.isEmpty else { return [] }
        guard totalWidth > 0 else { return Array(repeating: 0, count: shares.count) }
        let gaps = CGFloat(max(0, shares.count - 1)) * spacing
        let available = max(0, totalWidth - gaps)
        guard available > 0 else { return Array(repeating: 0, count: shares.count) }

        let count = CGFloat(shares.count)
        let floorWidth = min(max(0, minWidth), available / count)
        let budget = max(0, available - floorWidth * count)
        let sanitized = shares.map { $0.isFinite && $0 > 0 ? $0 : 0 }
        let shareSum = sanitized.reduce(0, +)

        if shareSum <= 0 {
            let equal = available / count
            return Array(repeating: equal, count: shares.count)
        }
        return sanitized.map { floorWidth + budget * CGFloat($0 / shareSum) }
    }
}
