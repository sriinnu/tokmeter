// StatCards.swift — the three KPI cards (TOKENS / SPENT / STREAK) below the hero.
//
// Each card is a self-contained composition:
//   [icon badge]                 [delta pill]     ← top row
//              value                              ← center
//              label                              ← center
//   ~~sparkline~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~   ← bottom strip
//
// All cards draw through a theme-driven `cardBackground(...)` so Nebula gets
// glossy tint, Paper gets a hairline, HUD gets corner ticks, etc.
//
// Animations:
//   - Sparkline line draws in from 0→1 with spring on appear (Disney-feel).
//   - Value changes animate with `.contentTransition(.numericText())` plus
//     a spring easing curve so increments don't pop abruptly.
//   - Cards stagger in with a subtle scale + opacity on first render.

import SwiftUI

// MARK: - StatsGrid

/// Horizontal row of three KPI cards below the hero.
struct StatsGrid: View {
    @ObservedObject var loader: TokmeterLoader
    let theme: AppTheme
    var isVisible: Bool = true

    private var c: ThemeColors { theme.colors }

    /// Local YYYY-MM-DD for "today". Used to drop the still-accumulating
    /// current day from trend math — comparing a half-day against yesterday's
    /// full day is what made a frozen lifetime total read as "↓93%" mid-day.
    var todayKey: String { LocalDay.todayKey() }

    /// `recentDaily` with today's partial day removed. The KPI cards are an
    /// all-time/settled-history view — "today" already lives in the hero — so
    /// their delta and sparkline must describe COMPLETE days only. A lifetime
    /// cumulative can never actually shrink; pairing it with a partial-day
    /// dip was a pure display artifact (the depletion the user kept seeing).
    var settledDaily: [DailyUsage] {
        let complete = loader.recentDaily.filter { $0.date < todayKey }
        // Fall back to the raw series only if we have no settled days yet
        // (brand-new user), so the sparkline doesn't vanish on day one.
        return complete.isEmpty ? loader.recentDaily : complete
    }

    var body: some View {
        if let skin = theme.skin {
            SkinLedger(skin: skin, rows: ledgerRows, theme: theme, isVisible: isVisible)
        } else if theme == .paper {
            paperLedger
        } else {
            cards
        }
    }

    private var cards: some View {
        HStack(spacing: 8) {
            StatCard(
                icon: "square.stack.3d.up.fill",
                label: "ALL-TIME TOKENS",
                value: Fmt.number(loader.totalTokens),
                role: c.secondary,
                delta: recordedDayTrend(metric: .tokens) { Double($0.tokens) },
                sparkValues: settledDaily.map { Double($0.tokens) },
                sparkDays: settledDaily,
                theme: theme,
                isWarming: loader.showWarmingSkeleton,
                isVisible: isVisible,
                index: 0
            )
            StatCard(
                icon: "dollarsign.circle.fill",
                label: "ALL-TIME COST",
                value: Fmt.cost(loader.totalCost),
                role: c.highlight,
                delta: recordedDayTrend(metric: .cost) { $0.cost },
                sparkValues: settledDaily.map { $0.cost },
                sparkDays: settledDaily,
                theme: theme,
                isWarming: loader.showWarmingSkeleton,
                isVisible: isVisible,
                index: 1
            )
            paceCard
        }
    }

    /// Pace card — replaces the old STREAK vanity number with an actionable
    /// "how does today compare to my typical day at this hour" multiple.
    /// Falls back to STREAK when we don't yet have a pace baseline (first
    /// few days of use) so the card doesn't go blank.
    @ViewBuilder
    private var paceCard: some View {
        if let signals = loader.statbarSignals,
           let multiple = signals.pace.multiple,
           signals.pace.daysOfHistory >= 2 {
            StatCard(
                icon: paceIcon(for: multiple),
                label: "PACE TODAY",
                value: Fmt.paceMultiple(multiple),
                role: paceRole(for: multiple),
                delta: nil,
                sparkValues: loader.recentDaily.map { $0.cost },
                sparkDays: loader.recentDaily,
                theme: theme,
                isWarming: false,
                index: 2
            )
        } else if let s = loader.stats {
            StatCard(
                icon: "flame.fill",
                label: "STREAK",
                value: "\(s.longestStreak)d",
                role: c.tertiary,
                delta: nil,
                sparkValues: [],
                theme: theme,
                isWarming: false,
                index: 2
            )
        }
    }

    /// Pace icon — tortoise when behind, hare when ahead, equal sign at par.
    /// Picked deliberately recognizable so the card reads without numerals.
    private func paceIcon(for multiple: Double) -> String {
        if multiple >= 1.25 { return "hare.fill" }
        if multiple <= 0.75 { return "tortoise.fill" }
        return "equal.circle.fill"
    }

    /// Pace role color — amber when burning hot, green when easy day, neutral at par.
    private func paceRole(for multiple: Double) -> Color {
        if multiple >= 1.25 { return theme.statusWarning }
        if multiple <= 0.75 { return theme.statusSuccess }
        return c.tertiary
    }

    /// Day-over-day delta between the two most recent COMPLETE days (today's
    /// partial day is excluded via `settledDaily`). This is an honest daily-flow
    /// trend — never a half-day-vs-full-day comparison — so it can't make a
    /// frozen lifetime total look like it's depleting. Returns nil when there
    /// aren't two settled days or the prior day is near-zero.
    func recordedDayTrend(metric: RecordedDayTrend.Metric, extract: (DailyUsage) -> Double) -> RecordedDayTrend? {
        let days = settledDaily.filter { $0.date < todayKey }
        guard days.count >= 2 else { return nil }
        let latest = extract(days[days.count - 1])
        let prior = extract(days[days.count - 2])
        guard prior > 0.0001 else { return nil }
        return RecordedDayTrend(percent: ((latest - prior) / prior) * 100, metric: metric,
                                previousDate: days[days.count - 2].date, latestDate: days[days.count - 1].date)
    }


}

// MARK: - StatCard

/// One KPI card with icon badge, delta, value+label, and an animated
/// sparkline. Driven by theme for visual dressing.
struct StatCard: View {
    let icon: String
    let label: String
    let value: String
    let role: Color
    let delta: RecordedDayTrend?
    let sparkValues: [Double]
    var sparkDays: [DailyUsage] = []
    let theme: AppTheme
    let isWarming: Bool
    var isVisible: Bool = true
    /// Card's position in the row (0..2). Controls enter-animation stagger.
    let index: Int

    /// Spring-animated line-draw progress from 0 → 1 on first appearance.
    @State private var sparkProgress: CGFloat = 0
    /// Opacity/scale enter state. Drops to 0/0.92 then springs into 1/1.
    @State private var appeared: Bool = false
    /// Hover tracking — adds a small lift + role glow.
    @State private var hovered: Bool = false
    /// Press tracking — scales slightly down so the card feels tactile.
    @State private var pressed: Bool = false
    /// Flash opacity briefly bumped on value change — a colored ring-glow
    /// behind the card announces "this number just updated."
    @State private var flashOpacity: Double = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Top row: icon badge + delta pill
            HStack(alignment: .top, spacing: 0) {
                if theme != .paper {
                    IconBadge(symbol: icon, role: role, cardMode: theme.cardMode)
                }
                Spacer(minLength: 0)
                if let d = delta, !isWarming {
                    DeltaPill(trend: d, theme: theme)
                }
            }
            .padding(.horizontal, 10)
            .padding(.top, 9)

            Spacer(minLength: 0)

            VStack(spacing: 2) {
                if isWarming {
                    ShimmerBar(width: 52, height: 18, breathToggle: isVisible)
                } else {
                    Text(value)
                        .font(theme == .paper
                              ? theme.fonts.value(size: 22).monospacedDigit()
                              : theme.fonts.value(size: 22))
                        .foregroundColor(theme == .paper ? Broadsheet.ink : role)
                        .contentTransition(.numericText())
                        .animation(reduceMotion ? nil : .spring(response: 0.55, dampingFraction: 0.70), value: value)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                        .truncationMode(.tail)
                }
                Text(label)
                    .font(theme.fonts.label(size: 9, weight: .semibold))
                    .tracking(0.5)
                    .foregroundColor(theme.backgroundMode.secondaryTextColor)
            }
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 6)

            Spacer(minLength: 0)

            // Sparkline — scroll into view with spring-eased draw-in.
            InlineSparkline(values: sparkValues, color: role, progress: sparkProgress)
                .frame(height: 18)
                .modifier(SparklineUsageHover(
                    days: sparkDays,
                    theme: theme,
                    alignment: index == 0 ? .bottomLeading : (index == 2 ? .bottomTrailing : .bottom)
                ))
                .padding(.horizontal, 8)
                .padding(.bottom, 8)
        }
        .frame(height: 108)
        .background(CardBackground(role: role, cardMode: theme.cardMode, themeColors: theme.colors))
        // Flash ring — appears briefly when the value changes, fades out.
        // Stacked behind the card's shadow so it reads as a role-colored halo.
        .overlay(
            RoundedRectangle(cornerRadius: theme.cardMode.cornerRadius)
                .stroke(role, lineWidth: 2)
                .opacity(flashOpacity)
                .blur(radius: 2)
                .allowsHitTesting(false)
        )
        .onChange(of: value) { _, _ in
            // Skip the initial set-to-real-data transition — only flash on live updates.
            guard appeared, !reduceMotion else { return }
            flashOpacity = 0.6
            withAnimation(.easeOut(duration: 0.55)) { flashOpacity = 0 }
        }
        .shadow(color: hovered ? role.opacity(0.35) : Color.clear, radius: hovered ? 10 : 0)
        // Compose transforms: enter scale × hover lift × press squeeze.
        // Multiplying is idempotent when each state is 1.0 at rest.
        .scaleEffect(reduceMotion ? 1.0 : (appeared ? (pressed ? 0.97 : (hovered ? 1.02 : 1.0)) : 0.92))
        .offset(y: hovered && !pressed && !reduceMotion ? -1.5 : 0)
        .opacity(appeared || reduceMotion ? 1.0 : 0.0)
        .animation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.72), value: hovered)
        .animation(reduceMotion ? nil : .spring(response: 0.18, dampingFraction: 0.62), value: pressed)
        .onHover { hovered = $0 }
        .zIndex(hovered ? 10 : 0)
        .onLongPressGesture(minimumDuration: 0, maximumDistance: .infinity, pressing: { isPressing in
            pressed = isPressing
        }, perform: {})
        .onAppear {
            if reduceMotion {
                appeared = true
                sparkProgress = 1.0
                return
            }
            // Staggered entry so the cards cascade in — left then center then right.
            let delay = Double(index) * 0.06
            withAnimation(.spring(response: 0.55, dampingFraction: 0.75).delay(delay)) {
                appeared = true
            }
            withAnimation(.spring(response: 1.1, dampingFraction: 0.85).delay(delay + 0.05)) {
                sparkProgress = 1.0
            }
        }
    }
}

// MARK: - Icon badge

/// Small rounded square with a role-colored SF Symbol. Corner radius shifts
/// for HUD/Terminal/Paper to match each theme's overall geometry.
struct IconBadge: View {
    let symbol: String
    let role: Color
    let cardMode: CardMode

    private var radius: CGFloat {
        switch cardMode {
        case .terminalPanel: return 3
        case .paperHairline: return 2
        default: return 6
        }
    }

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: radius)
                .fill(role.opacity(0.22))
                .overlay(
                    RoundedRectangle(cornerRadius: radius)
                        .strokeBorder(role.opacity(0.35), lineWidth: 0.6)
                )
            Image(systemName: symbol)
                .font(.system(size: 11, weight: .semibold))
                .foregroundColor(role)
        }
        .frame(width: 22, height: 22)
    }
}

// MARK: - Delta pill

struct RecordedDayTrend {
    enum Metric { case tokens, cost }
    let percent: Double
    let metric: Metric
    let previousDate: String
    let latestDate: String

    var description: String {
        let name = metric == .cost ? "Daily cost" : "Daily tokens"
        let direction = percent >= 0 ? "up" : "down"
        return "\(name) \(direction) \(String(format: "%.1f%%", abs(percent))): \(latestDate) vs \(previousDate). Last two completed recorded days; the card value is the lifetime total."
    }

    func color(theme: AppTheme) -> Color {
        metric == .cost && percent > 0 ? theme.statusWarning : theme.backgroundMode.secondaryTextColor
    }
}

/// Direction does not imply success. Rising cost uses warning ink; other
/// changes are neutral and expose their actual comparison dates.
struct DeltaPill: View {
    let trend: RecordedDayTrend
    let theme: AppTheme

    /// Signs-flipped detector: when the sign changes (e.g. trend reversed),
    /// we briefly scale the pill so the user's eye catches the shift.
    @State private var pulseScale: CGFloat = 1.0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let positive = trend.percent >= 0
        let color = trend.color(theme: theme)
        HStack(spacing: 2) {
            if theme == .paper {
                Text(positive ? "▲" : "▼").font(.system(size: 8, weight: .bold))
            } else {
                Image(systemName: positive ? "arrow.up" : "arrow.down")
                    .font(.system(size: 7, weight: .bold))
            }
            Text(abs(trend.percent) >= 999.5 ? ">999%" : String(format: "%.1f%%", abs(trend.percent)))
                .font(.system(size: 9, weight: .semibold, design: .rounded))
                .lineLimit(1)
                .minimumScaleFactor(0.75)
        }
        .foregroundColor(color)
        .padding(.horizontal, theme == .paper ? 0 : 5)
        .padding(.vertical, 2)
        .background {
            if theme != .paper {
                Capsule().fill(Color.white.opacity(theme.backgroundMode.isLight ? 0.5 : 0))
                    .overlay(Capsule().fill(color.opacity(theme.backgroundMode.isLight ? 0.12 : 0.18)))
            }
        }
        .help(trend.description)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(trend.description)
        .scaleEffect(pulseScale)
        // Bump scale → spring back on any sign change (positive flag toggles).
        .onChange(of: positive) { _, _ in
            guard !reduceMotion else { return }
            pulseScale = 1.25
            withAnimation(.spring(response: 0.35, dampingFraction: 0.45)) {
                pulseScale = 1.0
            }
        }
    }
}

// MARK: - Inline sparkline

/// Tiny line+area chart that sits at the bottom of a KPI card. The line
/// animates in from 0→1 on appear via the `progress` parameter (owned by
/// the parent so it can time the stagger).
struct InlineSparkline: View {
    let values: [Double]
    let color: Color
    /// 0 → 1 draw-in progress. Parent animates this with a spring.
    let progress: CGFloat
    /// Paper: a bare ink line — no wash under it, no glow on the end bead.
    var flat = false

    var body: some View {
        GeometryReader { geo in
            let w = geo.size.width
            let h = geo.size.height
            let minV = values.min() ?? 0
            let maxV = values.max() ?? 0
            let range = max(maxV - minV, 0.0001)
            let step = values.count > 1 ? w / CGFloat(values.count - 1) : 0
            let point: (Int, Double) -> CGPoint = { i, v in
                CGPoint(
                    x: CGFloat(i) * step,
                    y: h - (CGFloat((v - minV) / range) * (h - 2)) - 1
                )
            }

            if values.count < 2 {
                EmptyView()
            } else {
                ZStack {
                    // Area under line — fades from colored at top to clear at bottom.
                    Path { p in
                        p.move(to: CGPoint(x: 0, y: h))
                        for (i, v) in values.enumerated() {
                            p.addLine(to: point(i, v))
                        }
                        p.addLine(to: CGPoint(x: w, y: h))
                        p.closeSubpath()
                    }
                    .fill(LinearGradient(
                        colors: [color.opacity(flat ? 0 : 0.25), color.opacity(0.0)],
                        startPoint: .top, endPoint: .bottom
                    ))
                    .mask(
                        // Animate the mask from left to right so the area appears along with the line.
                        Rectangle().frame(width: safeDim(w * progress))
                            .frame(maxWidth: .infinity, alignment: .leading)
                    )
                    // Line itself — trim-animated by progress.
                    Path { p in
                        for (i, v) in values.enumerated() {
                            let pt = point(i, v)
                            if i == 0 { p.move(to: pt) } else { p.addLine(to: pt) }
                        }
                    }
                    .trim(from: 0, to: progress)
                    .stroke(color.opacity(flat ? 1 : 0.85),
                            style: StrokeStyle(lineWidth: flat ? 1 : 1.5, lineCap: .round, lineJoin: .round))
                    // End dot — a colored bead at the latest value. Fades in with
                    // the line's progress so it "catches up" to the pen stroke.
                    // Signals which end of the sparkline is "now."
                    Circle()
                        .fill(color)
                        .frame(width: 4, height: 4)
                        .position(point(values.count - 1, values.last!))
                        .opacity(Double(progress))
                        .shadow(color: color.opacity(flat ? 0 : 0.6), radius: 2)
                }
            }
        }
    }
}

// The card chrome (fill + border + shadow per theme) and corner ticks live
// in CardBackground.swift to keep this file focused on layout.
