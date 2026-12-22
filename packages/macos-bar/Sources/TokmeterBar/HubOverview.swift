// HubOverview.swift — The Hub's dashboard pane (orchestrator).

import SwiftUI

struct HubOverviewPanel: View {
    @ObservedObject var loader: TokmeterLoader
    let theme: AppTheme
    var isVisible: Bool = true
    @ObservedObject private var restNudge = RestNudgeMonitor.shared

    private var c: ThemeColors { theme.colors }
    private var bg: BackgroundMode { theme.backgroundMode }

    private var last30: [DailyUsage] {
        Array(loader.allDaily.suffix(30))
    }

    private var topProjectsByCost: [ProjectData] {
        loader.sessions.sorted { $0.totalCost > $1.totalCost }.prefix(6).map { $0 }
    }

    var body: some View {
        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 20) {
                header
                    .cascadeIn(delay: 0.06)
                kpiRow
                    .cascadeIn(delay: 0.12)
                if let signals = loader.statbarSignals,
                   HubPulseCard.hasContent(signals) {
                    HubPulseCard(signals: signals, theme: theme)
                        .cascadeIn(delay: 0.18)
                }
                if let signals = loader.statbarSignals,
                   !signals.toolCallsToday.byTool.isEmpty {
                    HubToolCallsCard(tools: signals.toolCallsToday, theme: theme)
                        .cascadeIn(delay: 0.22)
                }
                activityCard
                    .cascadeIn(delay: 0.26)
                HubActivityCard(
                    daily: loader.allDaily,
                    lastSuccessfulFetchAt: loader.lastSuccessfulFetchAt,
                    theme: theme
                )
                    .cascadeIn(delay: 0.30)
                if let comp = loader.crossToolComparison,
                   !comp.projections.isEmpty {
                    HubCrossToolCard(comparison: comp, theme: theme)
                        .cascadeIn(delay: 0.34)
                }
                bottomRow
                    .cascadeIn(delay: 0.42)
            }
            .padding(28)
        }
        .scrollIndicators(.never)
    }

    // MARK: - Per-Theme Hub Headers (zero chibi mascots)

    @ViewBuilder
    private var header: some View {
        if theme == .deck || theme == .rams {
            MachineHeader(
                theme: theme,
                title: "Overview",
                subtitle: "Usage across your projects. Costs include estimates and tool reports.",
                dateline: BroadsheetDateline.date() + " · "
                    + BroadsheetDateline.edition(daysRecorded: loader.stats?.activeDays ?? 0),
                isVisible: isVisible,
                liveSession: loader.liveSession,
                burnRate: loader.statbarSignals?.burnRate,
                billingWindow: loader.statbarSignals?.billingWindow
            )
        } else if theme.skin != nil {
            HubSkinPageHeader(
                theme: theme,
                title: "Overview",
                subtitle: "Usage across your projects. Costs include estimates and tool reports.",
                dateline: BroadsheetDateline.date() + " · "
                    + BroadsheetDateline.edition(daysRecorded: loader.stats?.activeDays ?? 0)
            )
        } else if theme == .paper {
            HubPaperPageHeader(
                title: "Overview",
                subtitle: "Usage across your projects. Costs include estimates and tool reports.",
                dateline: BroadsheetDateline.date() + " · "
                    + BroadsheetDateline.edition(daysRecorded: loader.stats?.activeDays ?? 0)
            )
        } else if theme.celestial {
            AlmanacHeader(
                theme: theme,
                subtitle: "Usage across your projects. Costs include estimates and tool reports.",
                eveningWindDownVisible: restNudge.isShowingEveningCue
            )
        } else {
            switch theme {
            case .terminal: terminalHeader
            case .nocturne: carbonHeader
            case .index:    indexHeader
            default:        carbonHeader
            }
        }
    }

    private var terminalHeader: some View {
        let isActiveBurn = (loader.statbarSignals?.burnRate.recordsInWindow ?? 0) > 0
            && ((loader.statbarSignals?.burnRate.tokensPerHour ?? 0) > 0
                || (loader.statbarSignals?.burnRate.costPerHour ?? 0) > 0)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(">_ OVERVIEW")
                        .font(.system(size: 22, weight: .bold, design: .monospaced))
                        .foregroundColor(c.secondary)
                    Text("Usage across your projects. Costs include estimates and tool reports.")
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundColor(bg.secondaryTextColor)
                }
                Spacer()
                TerminalStatusBadge(
                    isLive: loader.isDaemonAlive,
                    isActiveBurn: isActiveBurn,
                    daily: last30,
                    theme: theme
                )
            }
            Rectangle()
                .fill(c.secondary.opacity(0.35))
                .frame(height: 1)
        }
    }

    private var carbonHeader: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Rectangle().fill(theme.costInk).frame(width: 14, height: 2)
                        Text("CARBON // OVERVIEW")
                            .font(.system(size: 10, weight: .bold, design: .monospaced))
                            .tracking(1.6)
                            .foregroundColor(theme.costInk)
                    }
                    Text("Overview")
                        .font(.system(size: 24, weight: .bold, design: theme.fonts.heroDesign))
                        .foregroundColor(bg.primaryTextColor)
                    Text("Usage across your projects. Costs include estimates and tool reports.")
                        .font(.system(size: 12, design: theme.fonts.bodyDesign))
                        .foregroundColor(bg.secondaryTextColor)
                }
                Spacer()
                CarbonCaliperMark(accent: theme.costInk, ink: c.secondary)
                    .frame(width: 44, height: 44)
            }
            Rectangle()
                .fill(Color.white.opacity(0.14))
                .frame(height: 1)
        }
    }

    private var indexHeader: some View {
        let days = loader.stats?.activeDays ?? loader.allDaily.count
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 8) {
                        Text("INDEX // NO. \(max(1, days))")
                            .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                            .tracking(1.3)
                            .foregroundColor(c.accent)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .overlay(Rectangle().strokeBorder(c.accent.opacity(0.7), lineWidth: 0.8))
                        Text(BroadsheetDateline.date().uppercased())
                            .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                            .foregroundColor(bg.secondaryTextColor)
                    }
                    Text("Overview")
                        .font(.system(size: 26, weight: .black, design: theme.fonts.heroDesign))
                        .foregroundColor(bg.primaryTextColor)
                    Text("Usage across your projects. Costs include estimates and tool reports.")
                        .font(.system(size: 12, design: theme.fonts.bodyDesign))
                        .foregroundColor(bg.secondaryTextColor)
                }
                Spacer()
                IndexMark()
                    .foregroundColor(c.accent)
                    .frame(width: 36, height: 36)
                    .padding(6)
                    .overlay(Rectangle().strokeBorder(c.primary.opacity(0.45), lineWidth: 1))
            }
            Rectangle()
                .fill(c.primary.opacity(0.85))
                .frame(height: 1.5)
        }
    }

    // MARK: - KPI row

    private var kpiRow: some View {
        BalancedGrid(columnCounts: [4, 2, 1], minimumColumnWidth: 145) {
            HubKpiTile(
                label: "Total cost",
                value: Fmt.cost(loader.totalCost),
                icon: "dollarsign.circle.fill",
                accent: c.highlight,
                theme: theme
            )
            HubKpiTile(
                label: "Total tokens",
                value: Fmt.number(loader.totalTokens),
                icon: "cube.fill",
                accent: c.secondary,
                theme: theme
            )
            HubKpiTile(
                label: "Today · est. + tool",
                value: Fmt.cost(loader.todayCost),
                icon: "sun.max.fill",
                accent: c.accent,
                theme: theme
            )
            HubKpiTile(
                label: "Projects",
                value: "\(loader.stats?.projects ?? 0)",
                icon: "folder.fill",
                accent: c.warm,
                theme: theme
            )
        }
    }

    // MARK: - 30-day activity

    private var activityCard: some View {
        HubCard(theme: theme) {
            VStack(alignment: .leading, spacing: 12) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 10) {
                        activityTitle
                        Spacer(minLength: 8)
                        HubChartLegend(theme: theme).fixedSize()
                        activityDateRange
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        activityTitle
                        HStack(spacing: 8) {
                            HubChartLegend(theme: theme).fixedSize()
                            Spacer(minLength: 4)
                            activityDateRange
                        }
                    }
                }
                HubActivityChart(daily: last30, theme: theme)
                    .frame(height: 180)
            }
        }
    }

    @ViewBuilder
    private var activityTitle: some View {
        if theme.skin != nil {
            HubSkinTitle(text: "Last 30 recorded days", theme: theme)
        } else if theme == .paper {
            HubPaperTitle(text: "Last 30 recorded days")
        } else {
            Text("Last 30 recorded days")
                .font(.system(size: 13, weight: .semibold, design: theme.fonts.labelDesign))
                .foregroundColor(bg.primaryTextColor)
                .lineLimit(1)
        }
    }

    @ViewBuilder
    private var activityDateRange: some View {
        if let first = last30.first, let last = last30.last {
            Text("\(first.date) — \(last.date)")
                .font(.system(size: 10, design: theme == .paper ? .serif : theme.fonts.bodyDesign))
                .foregroundColor(theme == .paper ? Broadsheet.muted : bg.secondaryTextColor)
                .lineLimit(1)
                .fixedSize()
        }
    }

    // MARK: - Top projects + Top models

    private var bottomRow: some View {
        HStack(alignment: .top, spacing: theme == .paper ? 24 : 12) {
            HubCard(theme: theme) {
                HubTopProjectsList(projects: topProjectsByCost, theme: theme)
            }
            HubCard(theme: theme) {
                HubTopModelsList(models: Array(loader.topModels.prefix(6)), theme: theme)
            }
        }
    }
}
