// HubCrossToolCard.swift — "If today ran on..." card for the Hub.
//
// Projects today's exact token shape against each of the user's top
// lifetime models. Surfaces the "what would my work have cost on a
// different model" question — useful for routing decisions, especially
// when the user is mixing premium + budget tiers.
//
// Honest about what we can/can't compare: we project against models the
// user has actually used (so kosha has their pricing live), not a
// hardcoded popular-models list. The actual today's cost is highlighted
// so the user can spot which projections are upgrades vs. savings.

import SwiftUI

struct HubCrossToolCard: View {
    let comparison: CrossToolComparison
    let theme: AppTheme

    private var c: ThemeColors { theme.colors }
    private var bg: BackgroundMode { theme.backgroundMode }

    private var actualCost: Double { comparison.todayActualCost }

    /// Cheapest projection — anchor for the savings/upgrade delta.
    private var cheapest: Double {
        comparison.projections.map { $0.projectedCost }.min() ?? actualCost
    }

    var body: some View {
        HubCard(theme: theme) {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    if theme.skin != nil {
                        HubSkinTitle(text: "If today ran on…", theme: theme)
                    } else if theme == .paper {
                        HubPaperTitle(text: "If today ran on…")
                    } else {
                        Text("If today ran on…")
                            .font(.system(size: 13, weight: .semibold, design: theme.fonts.labelDesign))
                            .foregroundColor(bg.primaryTextColor)
                    }
                    Spacer()
                    Text("actual today: \(Fmt.money(actualCost))")
                        .font(.system(size: 10, design: theme.fonts.bodyDesign))
                        .foregroundColor(bg.secondaryTextColor)
                        .lineLimit(1)
                        .fixedSize()
                        .contentTransition(.numericText())
                }
                if comparison.projections.isEmpty {
                    HubEmptyState(
                        icon: "shuffle",
                        message: "No usage history yet — projections need at least one model",
                        theme: theme
                    )
                } else {
                    VStack(spacing: 5) {
                        ForEach(comparison.projections) { p in
                            if theme == .paper {
                                paperRow(p)
                            } else {
                                row(p)
                            }
                        }
                    }
                }
            }
        }
    }

    private func row(_ p: CrossToolProjection) -> some View {
        let delta = p.projectedCost - actualCost
        let isSavings = delta < -0.005
        let isUpcharge = delta > 0.005
        let deltaColor: Color =
            isSavings ? theme.statusSuccess
            : isUpcharge ? theme.statusDanger
            : bg.secondaryTextColor
        return HStack(spacing: 10) {
            ProviderMark(provider: p.provider, size: 12, color: c.accent)
            Text(shortModel(p.model))
                .font(.system(size: 11, weight: .medium, design: theme.fonts.labelDesign))
                .foregroundColor(bg.primaryTextColor)
                .lineLimit(1)
                .truncationMode(.middle)
            Spacer()
            Text(Fmt.money(p.projectedCost))
                .font(.system(size: 11, weight: .semibold, design: theme.fonts.valueDesign))
                .foregroundColor(bg.primaryTextColor)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
                .frame(width: 64, alignment: .trailing)
                .contentTransition(.numericText(value: p.projectedCost))
            // "+$2.40" / "−$1.10" / "—"
            Text(deltaText(delta))
                .font(.system(size: 10, weight: .semibold, design: theme.fonts.valueDesign))
                .foregroundColor(deltaColor)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
                .frame(minWidth: 56, alignment: .trailing)
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 3)
        .help(tooltipFor(p, delta: delta))
    }

    /// Paper: model, leaders, projected cost, and the delta; colour only on
    /// the delta, where it means cheaper or dearer.
    private func paperRow(_ p: CrossToolProjection) -> some View {
        let delta = p.projectedCost - actualCost
        let deltaColor: Color =
            delta < -0.005 ? theme.statusSuccess
            : delta > 0.005 ? theme.statusDanger
            : Broadsheet.muted
        return VStack(spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(shortModel(p.model))
                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                    .foregroundColor(Broadsheet.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
                LeaderDots()
                Text(Fmt.money(p.projectedCost))
                    .font(.system(size: 13, weight: .bold, design: .serif))
                    .monospacedDigit()
                    .foregroundColor(Broadsheet.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                    .contentTransition(.numericText(value: p.projectedCost))
                Text(deltaText(delta))
                    .font(.system(size: 11, weight: .bold, design: .serif))
                    .monospacedDigit()
                    .foregroundColor(deltaColor)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                    .frame(minWidth: 60, alignment: .trailing)
            }
            .padding(.vertical, 5)
            InkRule(weight: 0.5, color: Broadsheet.ink.opacity(0.3))
        }
        .help(tooltipFor(p, delta: delta))
    }

    private func deltaText(_ delta: Double) -> String {
        if abs(delta) < 0.005 { return "—" }
        let sign = delta > 0 ? "+" : "−"
        return "\(sign)\(Fmt.money(abs(delta)))"
    }

    private func tooltipFor(_ p: CrossToolProjection, delta: Double) -> String {
        let pct = actualCost > 0.0001 ? abs(delta) / actualCost * 100 : 0
        if delta > 0.005 {
            return String(format: "%@: %.0f%% more expensive than today's actual",
                          p.model, pct)
        }
        if delta < -0.005 {
            return String(format: "%@: %.0f%% cheaper than today's actual",
                          p.model, pct)
        }
        return "\(p.model): same cost as today's actual"
    }

    private func shortModel(_ full: String) -> String {
        if let slash = full.firstIndex(of: "/") {
            return String(full[full.index(after: slash)...])
        }
        return full
    }
}
