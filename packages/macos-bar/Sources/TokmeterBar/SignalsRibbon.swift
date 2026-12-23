// SignalsRibbon.swift — thin "right now" telemetry strip below the hero.
//
//   🔥 $3.20/hr  ·  🪣 92% cache  ·  🗜 12% compact  ·  🧠 60% reasoning  ·  ⏱ 2h12m · $4.20
//
// Chips wrap onto additional rows instead of truncating their readings:
//   - burn      → dollars per hour over the last 60 min (motion indicator)
//   - cache     → % of read tokens served from cache today (efficiency)
//   - compact   → % of today's spend going to /compact overhead (hygiene)
//   - reasoning → % of today's output tokens that are model reasoning. Only
//                 surfaces for OpenAI-style providers (Codex, GPT-5.x-codex)
//                 that separate reasoning from visible output. Tells the user
//                 "this much of your output is invisible thinking" — actionable
//                 for dropping effort:low on routine tasks.
//   - billing   → time + cost in the current Claude Pro/Max 5h billing block.
//                 Anthropic's caps live in 5h windows; running out mid-task
//                 means a wait. Only surfaces while a block is active.
//
// The ribbon only renders when `loader.statbarSignals` is non-nil AND there's
// meaningful data to show — no live activity OR no spend yet → hidden so the
// bar doesn't lie about a flat "$0.00/hr" being a real burn rate.
//
// Hover on any chip surfaces a tooltip explaining the math and the window.

import SwiftUI

struct SignalsRibbon: View {
    @ObservedObject var loader: TokmeterLoader
    let theme: AppTheme
    var isVisible: Bool = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var c: ThemeColors { theme.colors }

    var body: some View {
        if let signals = loader.statbarSignals, shouldShow(signals) {
            Group {
                if let skin = theme.skin {
                    SkinSignals(skin: skin, items: items(signals), theme: theme)
                } else if theme == .paper {
                    PaperIndicators(items: items(signals))
                } else {
                    InlineFlowLayout(horizontalSpacing: 12, verticalSpacing: 8) {
                        ForEach(items(signals)) { item in
                            if item.id == "burn", let rate = item.burnRate {
                                burnChip(rate)
                            } else {
                                chip(icon: item.icon, iconColor: item.iconColor, text: item.chipText, help: item.help)
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, theme == .paper || theme.skin != nil ? 0 : 12)
            .padding(.vertical, theme.skin != nil ? 0 : 6)
            .background(ribbonBackground)
            .transition(.opacity.combined(with: .move(edge: .top)))
        }
    }

    /// One reading, described once and rendered either as a chip or (Paper)
    /// as an indicator column. `alert` is set only when the reading is a
    /// warning, so Paper keeps ink for normal values and colour for meaning.
    struct Item: Identifiable {
        let id: String
        let icon: String
        let iconColor: Color
        let chipText: String
        let label: String
        let value: String
        var sub: String? = nil
        var alert: Color? = nil
        /// Billing block only: fraction of the 5h block elapsed, 0…1.
        var elapsed: Double? = nil
        let help: String
        var burnRate: BurnRate? = nil
    }

    private func items(_ signals: StatbarSignals) -> [Item] {
        var out: [Item] = []
        if signals.burnRate.recordsInWindow > 0 {
            let rate = signals.burnRate
            let cph = rate.costPerHour
            out.append(Item(
                id: "burn", icon: "flame.fill", iconColor: theme.burnRateColor(cph),
                chipText: Fmt.costPerHour(cph), label: "Burn / hr",
                value: Fmt.costPerHour(cph).replacingOccurrences(of: "/hr", with: ""),
                alert: cph >= 10 ? theme.burnRateColor(cph) : nil,
                help: "Burn rate over the last \(rate.windowMinutes) min — "
                    + "\(Fmt.count(rate.recordsInWindow, "record")).",
                burnRate: rate
            ))
        }
        if signals.cacheHitToday.measured {
            let cacheHit = signals.cacheHitToday.canonicalRate ?? signals.cacheHitToday.rate
            let cacheMiss = signals.cacheHitToday.missRate ?? max(0, 1 - cacheHit)
            let cacheWrite = signals.cacheHitToday.cacheWriteShare ?? 0
            let cacheSplit = Fmt.cacheSplitPercents(hit: cacheHit, miss: cacheMiss, write: cacheWrite)
            out.append(Item(
                id: "cache", icon: "tray.full.fill", iconColor: cacheColor(cacheHit),
                chipText: "hit \(cacheSplit.hit)% miss \(cacheSplit.miss)%",
                label: "Cache hit", value: "\(cacheSplit.hit)%", sub: "\(cacheSplit.miss)% miss",
                alert: cacheHit >= 0.90 ? nil : cacheColor(cacheHit),
                help:
                    "Cache today — hit is cacheRead / total input; miss is uncached input / total input. "
                    + "\(signals.cacheHitToday.cacheReadTokens) cached, "
                    + "\(signals.cacheHitToday.inputTokens) missed."
            ))
        }
        if let pressure = signals.contextPressure, pressure.status != "none" {
            out.append(Item(
                id: "drag", icon: "memorychip.fill", iconColor: contextColor(pressure.status),
                chipText: "context growth \(pct(pressure.dragShare))%",
                label: "Context growth", value: "\(pct(pressure.dragShare))%", sub: pressure.status,
                alert: ["critical", "high"].contains(pressure.status) ? contextColor(pressure.status) : nil,
                help:
                    "Context growth (context drag) estimate: \(pressure.reason) "
                    + "\(pressure.dragTokens) estimated drag tokens across "
                    + "\(Fmt.count(pressure.turnCount, "turn"))."
            ))
        }
        if signals.compactionToday.events > 0 {
            out.append(Item(
                id: "compact", icon: "rectangle.compress.vertical", iconColor: c.tertiary,
                chipText: "compaction \(Int(signals.compactionToday.share * 100))%",
                label: "Compaction", value: "\(Int(signals.compactionToday.share * 100))%",
                sub: Fmt.count(signals.compactionToday.events, "run"),
                help: String(
                    format: "Compaction tax today: $%.2f across %@.",
                    signals.compactionToday.cost,
                    Fmt.count(signals.compactionToday.events, "/compact run")
                )
            ))
        }
        if signals.reasoningToday.records > 0 {
            let share = signals.reasoningToday.share
            out.append(Item(
                id: "think", icon: "brain", iconColor: reasoningColor(share),
                chipText: "thinking \(Int(share * 100))%",
                label: "Thinking", value: "\(Int(share * 100))%", sub: "of output",
                alert: share >= 0.80 ? theme.statusWarning : nil,
                help: String(
                    format:
                        "Reasoning today: %d of %d output tokens were model reasoning "
                        + "(%@ reported it). Drop effort:low or pick a model "
                        + "without hidden thinking to cut this on routine tasks.",
                    signals.reasoningToday.tokens,
                    signals.reasoningToday.outputTokens,
                    Fmt.count(signals.reasoningToday.records, "record")
                )
            ))
        }
        if signals.subagentToday.records > 0 && signals.subagentToday.share >= 0.05 {
            let share = min(1, max(0, signals.subagentToday.share))
            out.append(Item(
                id: "subagents", icon: "arrow.triangle.branch", iconColor: subagentColor(share),
                chipText: "subagents \(pct(share))%",
                label: "Subagents", value: "\(pct(share))%",
                sub: Fmt.count(signals.subagentToday.records, "turn"),
                alert: share >= 0.80 ? theme.statusWarning : nil,
                help: signals.subagentToday.tooltipText
            ))
        }
        if let billing = signals.billingWindow {
            out.append(Item(
                id: "block", icon: "timer", iconColor: billingColor(billing.elapsedPct),
                chipText: "5-hour window · " + formatRemaining(billing.remainingSec) + " left",
                label: "5-hour window", value: formatRemaining(billing.remainingSec),
                sub: "\(Fmt.cost(billing.cost)) this window",
                alert: billing.elapsedPct >= 75 ? billingColor(billing.elapsedPct) : nil,
                elapsed: max(0, min(1, billing.elapsedPct / 100)),
                help: String(
                    format:
                        "Claude 5-hour limit window (block #%d), %.0f%% elapsed. "
                        + "$%.2f across %@ so far; the window ends in %@.",
                    billing.blockNumber,
                    billing.elapsedPct,
                    billing.cost,
                    Fmt.count(billing.records, "turn"),
                    formatRemainingLong(billing.remainingSec)
                )
            ))
        }
        return out
    }

    // MARK: - Helpers

    /// Hide the ribbon when there's nothing meaningful — no live activity
    /// AND no cache reads AND no compaction. Avoids a row of zeros that
    /// would otherwise misrepresent "no signal" as "perfect efficiency."
    private func shouldShow(_ s: StatbarSignals) -> Bool {
        if s.burnRate.recordsInWindow > 0 { return true }
        if s.cacheHitToday.cacheReadTokens
            + s.cacheHitToday.inputTokens
            + (s.cacheHitToday.cacheWriteTokens ?? 0) > 0 { return true }
        if let pressure = s.contextPressure, pressure.status != "none" { return true }
        if s.compactionToday.events > 0 { return true }
        if s.reasoningToday.records > 0 { return true }
        if s.subagentToday.records > 0 && s.subagentToday.share >= 0.05 { return true }
        if s.billingWindow != nil { return true }
        return false
    }

    private func pct(_ value: Double) -> Int {
        Int((max(0, min(1, value)) * 100).rounded())
    }

    /// Generic chip. Numbers in `text` roll instead of snapping thanks to
    /// `.contentTransition(.numericText())` — when the daemon's next scan
    /// shifts a percentage from 18% → 19%, the digits animate. Same Apple
    /// idiom as Stocks, Weather, and Fitness.
    @ViewBuilder
    private func chip(icon: String, iconColor: Color, text: String, help: String) -> some View {
        HStack(spacing: 4) {
            Image(systemName: icon)
                .font(.system(size: 10, weight: .semibold))
                .foregroundColor(iconColor)
            Text(text)
                .font(.system(size: 11, weight: .medium, design: theme.fonts.bodyDesign))
                .foregroundColor(theme.backgroundMode.primaryTextColor.opacity(0.85))
                .lineLimit(1)
                .contentTransition(.numericText())
                .animation(isVisible && !reduceMotion ? .spring(response: 0.55, dampingFraction: 0.78) : nil, value: text)
        }
        .help(help)
    }

    /// Keep the small status glyph at full contrast; animated variable-color
    /// layers can dim the entire flame against Terminal's black background.
    @ViewBuilder
    private func burnChip(_ rate: BurnRate) -> some View {
        let cph = rate.costPerHour
        HStack(spacing: 4) {
            Image(systemName: "flame.fill")
                .font(.system(size: 10, weight: .semibold))
                .symbolRenderingMode(.monochrome)
                .foregroundColor(theme.burnRateColor(cph))
            Text(Fmt.costPerHour(cph))
                .font(.system(size: 11, weight: .medium, design: theme.fonts.bodyDesign))
                .foregroundColor(theme.backgroundMode.primaryTextColor.opacity(0.85))
                .lineLimit(1)
                .contentTransition(.numericText(value: cph))
                .animation(isVisible && !reduceMotion ? .spring(response: 0.55, dampingFraction: 0.78) : nil, value: cph)
        }
        .help(
            "Burn rate over the last \(rate.windowMinutes) min — "
            + "\(Fmt.count(rate.recordsInWindow, "record"))."
        )
    }

    /// Cache-hit color: green when the cache is doing its job (≥90%),
    /// amber when partial, red when something's wrong.
    private func cacheColor(_ rate: Double) -> Color {
        if rate >= 0.90 { return theme.statusSuccess }
        if rate >= 0.60 { return theme.statusWarning }
        return theme.statusDanger
    }

    private func contextColor(_ status: String) -> Color {
        switch status {
        case "critical":
            return theme.statusDanger
        case "high":
            return theme.statusWarning
        case "medium":
            return c.tertiary
        default:
            return theme.backgroundMode.secondaryTextColor
        }
    }

    /// Reasoning color: a heads-up signal, not a failure signal. Stays neutral
    /// at low shares, leans accent as it climbs past ~50% (meaningful slice of
    /// output is invisible thinking), amber past 80% (most of the cost isn't
    /// visible to the caller — worth questioning the routing choice).
    private func reasoningColor(_ share: Double) -> Color {
        if share >= 0.80 { return theme.statusWarning }
        if share >= 0.50 { return c.tertiary }
        return theme.backgroundMode.secondaryTextColor
    }

    private func subagentColor(_ share: Double) -> Color {
        if share >= 0.80 { return theme.statusWarning }
        if share >= 0.50 { return c.tertiary }
        return theme.backgroundMode.secondaryTextColor
    }

    /// Billing color: matches Apple's idiom on time-bounded resources (Screen
    /// Time, battery, Focus) — cool through ~75%, amber 75–90%, red ≥90%.
    /// At 90% you have ~30 min in the 5h block, which is roughly when "head
    /// up, plan your last thing" becomes "this is closing now".
    private func billingColor(_ elapsedPct: Double) -> Color {
        if elapsedPct >= 90 { return theme.statusDanger }
        if elapsedPct >= 75 { return theme.statusWarning }
        return c.secondary
    }

    /// "2h12m" / "47m" — short countdown for the chip face. Trims the hour
    /// segment when zero so we don't waste pixels on "0h47m".
    private func formatRemaining(_ seconds: Int) -> String {
        let h = seconds / 3600
        let m = (seconds % 3600) / 60
        if h > 0 { return "\(h)h\(m)m" }
        return "\(m)m"
    }

    /// "2 hours 12 minutes" — the tooltip-friendly long form. Used in help
    /// text where readability beats compactness.
    private func formatRemainingLong(_ seconds: Int) -> String {
        let h = seconds / 3600
        let m = (seconds % 3600) / 60
        if h > 0 && m > 0 { return "\(h)h \(m)m" }
        if h > 0 { return "\(h)h" }
        return "\(m)m"
    }
}

/// Give the rate its own line. The four remaining readings get half a
/// column each, including enough width for the full five-hour window label.
private struct PaperIndicators: View {
    let items: [SignalsRibbon.Item]

    var body: some View {
        VStack(spacing: 8) {
            if let burn = items.first(where: { $0.id == "burn" }) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Kicker(text: burn.label)
                    LeaderDots()
                    Text(burn.value)
                        .font(Broadsheet.display(17, weight: .bold).monospacedDigit())
                        .foregroundColor(burn.alert ?? Broadsheet.ink)
                        .fixedSize()
                }
                .help(burn.help)
                .accessibilityElement(children: .combine)
                if items.count > 1 { InkRule(weight: 0.5, color: Broadsheet.muted) }
            }
            let readings = items.filter { $0.id != "burn" }
            Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 7) {
                ForEach(Array(stride(from: 0, to: readings.count, by: 2)), id: \.self) { i in
                    GridRow {
                        column(readings[i])
                        if i + 1 < readings.count {
                            Rectangle().fill(Broadsheet.ink.opacity(0.25))
                                .frame(width: 0.5).gridCellUnsizedAxes(.vertical)
                            column(readings[i + 1])
                        }
                    }
                    if i + 2 < readings.count {
                        InkRule(weight: 0.5, color: Broadsheet.ink.opacity(0.22))
                            .gridCellUnsizedAxes(.horizontal)
                    }
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private func column(_ item: SignalsRibbon.Item) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(item.label.uppercased())
                .font(.system(size: 10, weight: .bold))
                .tracking(0.7)
                .foregroundColor(Broadsheet.muted)
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(item.value)
                    .font(Broadsheet.display(17, weight: .bold).monospacedDigit())
                    .foregroundColor(item.alert ?? Broadsheet.ink)
                    .fixedSize()
                if let sub = item.sub {
                    Text(sub)
                        .font(.system(size: 11, design: .serif).italic())
                        .foregroundColor(Broadsheet.muted)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .help(item.help)
        .accessibilityElement(children: .combine)
    }
}

extension SignalsRibbon {
    /// Paper rules the ribbon off like a market-data strip; other themes keep
    /// the soft rounded tray.
    @ViewBuilder
    var ribbonBackground: some View {
        if theme.skin != nil {
            Color.clear // the skin's Signals draw their own panel
        } else if theme == .paper {
            VStack(spacing: 0) {
                InkRule(weight: 1)
                Spacer(minLength: 0)
                InkRule(weight: 1)
            }
        } else {
            RoundedRectangle(cornerRadius: 8)
                .fill(theme.backgroundMode.secondaryTextColor.opacity(0.06))
                .overlay(
                    RoundedRectangle(cornerRadius: 8)
                        .strokeBorder(theme.backgroundMode.secondaryTextColor.opacity(0.10), lineWidth: 0.6)
                )
        }
    }
}

/// Compact one-line summary rendered above the fold in the popover whenever
/// subagent/swarm turns account for >= 5% of today's activity. Mirrors
/// BusiestHoursLine's visual weight so subagent burn is visible before expanding
/// Usage details.
struct SubagentTodayLine: View {
    let subagent: SubagentToday?
    let theme: AppTheme

    private var paper: Bool { theme == .paper }

    static func summaryText(for subagent: SubagentToday?) -> String? {
        guard let subagent, subagent.records > 0, subagent.share >= 0.05 else { return nil }
        let sharePct = Int((max(0, min(1, subagent.share)) * 100).rounded())
        let amount: String
        if subagent.cost > 0 {
            amount = Fmt.money(subagent.cost)
        } else {
            amount = "\(Fmt.number(subagent.tokens ?? 0)) tok"
        }
        return "Subagents · \(sharePct)% of today · \(amount) · \(Fmt.count(subagent.records, "turn"))"
    }

    private var lineColor: Color {
        if let subagent, subagent.share >= 0.80 { return theme.statusWarning }
        if paper { return Broadsheet.muted }
        return theme.backgroundMode.secondaryTextColor
    }

    private var helpText: String {
        subagent?.tooltipText ?? ""
    }

    var body: some View {
        if let line = Self.summaryText(for: subagent) {
            HStack(spacing: 5) {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 9, weight: .medium))
                    .foregroundColor(lineColor)
                    .accessibilityHidden(true)
                Text(line)
                    .font(paper
                          ? .system(size: 10, design: .serif).italic()
                          : .system(size: 10, design: theme.skin != nil ? .monospaced : theme.fonts.bodyDesign).monospacedDigit())
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
                Spacer(minLength: 0)
            }
            .foregroundColor(lineColor)
            .help(helpText)
            .accessibilityElement(children: .combine)
        }
    }
}
