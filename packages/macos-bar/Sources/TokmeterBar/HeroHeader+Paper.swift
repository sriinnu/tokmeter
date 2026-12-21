// HeroHeader+Paper.swift — Paper's front page.
//
// Replaces the rounded hero card with a masthead: dateline (today, edition
// number = days in the ledger, live status), the nameplate, a double rule,
// then today's two figures as front-page columns split by a column rule.
// Same data and states as every other theme's hero.

import SwiftUI

extension HeroHeader {
    // Let the edition give way before shortening a live project's name.
    private func dateline(showEdition: Bool) -> some View {
        HStack(alignment: .center, spacing: 8) {
            Kicker(text: BroadsheetDateline.date()).fixedSize()
            if showEdition {
                Text("·").font(Broadsheet.kickerFont).foregroundColor(Broadsheet.muted)
                Kicker(text: BroadsheetDateline.edition(daysRecorded: loader.allDaily.count),
                       color: Broadsheet.muted).fixedSize()
            }
            Spacer(minLength: 4)
            cacheWalletToggle
            statusIndicator.fixedSize(horizontal: showEdition, vertical: false)
        }
    }

    var paperMasthead: some View {
        VStack(alignment: .leading, spacing: 0) {
            ViewThatFits(in: .horizontal) {
                dateline(showEdition: true)
                dateline(showEdition: false)
            }
            .frame(minHeight: 22)
            .padding(.bottom, 4)

            InkRule(weight: 0.5)

            HStack(spacing: 12) {
                ornament
                Text("The Tokmeter")
                    .font(Broadsheet.display(31))
                    .tracking(-0.9)
                    .foregroundColor(Broadsheet.ink)
                    .fixedSize()
                    .accessibilityAddTraits(.isHeader)
                ornament
            }
            .padding(.vertical, 5)

            DoubleRule()

            paperFigures
                .padding(.top, 8)

            paperBreakdown
        }
        .padding(.horizontal, 18)
        .padding(.top, 8)
        .padding(.bottom, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Broadsheet.stock)
    }

    private var ornament: some View {
        HStack(spacing: 5) {
            InkRule(weight: 0.5)
            Rectangle().fill(Broadsheet.ink).frame(width: 4, height: 4).rotationEffect(.degrees(45))
            InkRule(weight: 0.5)
        }
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private var paperFigures: some View {
        switch loader.daemonPhase {
        case .warming:
            skeletonHero
        case .offline, .needsNode:
            offlineHero
        case .live:
            HStack(alignment: .top, spacing: 14) {
                paperFigure(Fmt.number(loader.todayTokens), kicker: "Tokens today")
                Rectangle().fill(Broadsheet.ink.opacity(0.35)).frame(width: 1)
                paperFigure(estimatedCostText, kicker: "Est. API cost today")
                    .help("Usage valued at model API rates. Tool-reported costs are listed separately below.")
            }
            .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func paperFigure(_ value: String, kicker: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Kicker(text: kicker, color: Broadsheet.muted)
            Text(value)
                .font(Broadsheet.display(36))
                .monospacedDigit()
                .tracking(-0.8)
                .foregroundColor(Broadsheet.ink)
                .lineLimit(1)
                .minimumScaleFactor(0.6)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    /// The cost-basis footnotes, set as leader rows.
    @ViewBuilder
    private var paperBreakdown: some View {
        if loader.daemonPhase == .live {
            VStack(alignment: .leading, spacing: 3) {
                if let basis = loader.statbarSignals?.costBasisToday {
                    if basis.reportedRecords > 0 {
                        leaderRow("Tool-reported cost", Fmt.money(basis.reportedCost))
                    }
                    if basis.unavailableRecords > 0 {
                        Text("Cost unavailable for some usage")
                            .foregroundColor(theme.statusWarning)
                    } else if basis.estimatedRecords + basis.reportedRecords == 0 {
                        Text("No usage recorded today").foregroundColor(Broadsheet.muted)
                    }
                } else {
                    Text(loader.todayCost > 0
                         ? "Estimate pending · \(Fmt.money(loader.todayCost)) recorded today"
                         : "Estimate pending")
                        .foregroundColor(Broadsheet.muted)
                }
            }
            .font(.system(size: 11, design: .serif))
            .padding(.top, 6)
            .help("API estimates value usage at model rates. Tool-reported costs come from local usage records. Neither is a verified subscription bill.")
        }
    }

    private func leaderRow(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            Text(label).foregroundColor(Broadsheet.ink2)
            LeaderDots()
            Text(value).fontWeight(.bold).monospacedDigit().foregroundColor(Broadsheet.ink)
        }
        .accessibilityElement(children: .combine)
    }
}
