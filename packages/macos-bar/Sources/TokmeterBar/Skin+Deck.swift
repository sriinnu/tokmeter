// Skin+Deck.swift — "Deck": a living 1980s reel-to-reel tape transport & VFD instrument.
//
// Reels spin ONLY while actively burning tokens AND visible (`0%` CPU when idle
// or occluded). Angular velocity scales smoothly with live burn rate, clamped
// to [0.25, 1.8] rev/s so spokes never strobe. Left/right tape pack radii
// mirror active 5h billing window progress (or fallback day progress), and the
// VFD meter reacts to live throughput while resting in low-glow standby when idle.

import SwiftUI

// MARK: - Pure Transport Math (unit-testable)

enum DeckTransportMath {
    static let minRevPerSecond: Double = 0.25
    static let maxRevPerSecond: Double = 1.80

    /// Reels spin ONLY while actively burning tokens (live session within active
    /// window AND positive burn rate).
    static func isActivelyBurning(
        liveSession: LiveSession?,
        burnRate: BurnRate?,
        maxLiveAgeSeconds: Int = 300
    ) -> Bool {
        guard let liveSession, liveSession.ageSeconds <= maxLiveAgeSeconds else { return false }
        guard let burnRate, burnRate.recordsInWindow > 0 else { return false }
        return burnRate.tokensPerHour > 0 || burnRate.costPerHour > 0
    }

    /// Smoothly maps live burn rate to `[0.25, 1.8]` revolutions/second when burning,
    /// or `0` when idle.
    static func revolutionsPerSecond(burnRate: BurnRate?, isActivelyBurning: Bool) -> Double {
        guard isActivelyBurning, let burnRate else { return 0 }
        let tok = burnRate.tokensPerHour
        let cost = burnRate.costPerHour
        let tokNorm: Double = tok > 0
            ? min(1, max(0, (log10(max(tok, 50_000)) - log10(50_000.0)) / (log10(5_000_000.0) - log10(50_000.0))))
            : 0
        let costNorm: Double = cost > 0 ? min(1, max(0, cost / 25.0)) : 0
        let intensity = max(tokNorm, costNorm)
        return min(maxRevPerSecond, max(minRevPerSecond, minRevPerSecond + intensity * (maxRevPerSecond - minRevPerSecond)))
    }

    /// Normalized burn intensity `0...1` for reactive VFD bars.
    static func burnIntensity(burnRate: BurnRate?, isActivelyBurning: Bool) -> Double {
        guard isActivelyBurning else { return 0 }
        let rps = revolutionsPerSecond(burnRate: burnRate, isActivelyBurning: true)
        return min(1, max(0, (rps - minRevPerSecond) / (maxRevPerSecond - minRevPerSecond)))
    }

    /// Left (supply) and right (take-up) tape pack balance clamped to `[0.08, 0.92]`.
    /// Prefers the active 5h billing window's elapsed %, falling back to local day progress.
    static func tapePackBalance(
        billingWindow: BillingWindow?,
        date: Date = Date(),
        calendar: Calendar = .current
    ) -> (supply: Double, takeUp: Double) {
        let rawProgress: Double
        if let billingWindow {
            rawProgress = billingWindow.elapsedPct / 100.0
        } else {
            let start = calendar.startOfDay(for: date)
            let elapsed = max(0, date.timeIntervalSince(start))
            rawProgress = elapsed / 86_400.0
        }
        let takeUp = min(0.92, max(0.08, rawProgress))
        let supply = min(0.92, max(0.08, 1.0 - takeUp))
        return (supply, takeUp)
    }

    /// Computes 14 VFD bar levels (`0...1`): reactive harmonic pattern while active,
    /// calm low-glow standby baseline when idle.
    static func vfdBarLevels(
        burnRate: BurnRate?,
        isActivelyBurning: Bool,
        phaseSeconds: Double,
        barCount: Int = 14
    ) -> [Double] {
        guard barCount > 0 else { return [] }
        guard isActivelyBurning else {
            return (0..<barCount).map { i in
                i.isMultiple(of: 3) ? 0.18 : 0.10
            }
        }
        let intensity = burnIntensity(burnRate: burnRate, isActivelyBurning: true)
        let base = 0.28 + intensity * 0.56
        return (0..<barCount).map { i in
            let wave = 0.5 + 0.5 * sin(phaseSeconds * 5.2 + Double(i) * 0.72)
            return min(1.0, max(0.14, base * (0.55 + 0.45 * wave)))
        }
    }
}

enum DeckSkin: SkinSpec {
    static let displayName = "Deck"
    static let tagline = "Reel to reel"
    static let icon = "waveform"

    /// Brushed fascia, a touch lighter at the top like a lit faceplate.
    static let surface = Metal.rgb(0x14191F)
    static let isLight = false
    static var gradient: [Color] {
        [Metal.rgb(0x232C36), surface]
    }

    // VFD and lamp inks. Contrast on the window (#0C161B) and fascia:
    // cyan ≈ 13:1, amber ≈ 10:1, legend grey ≈ 8:1.
    static let cyan = Color(red: 0.498, green: 0.941, blue: 0.902)          // #7FF0E6
    static let cyanDim = Color(red: 0.247, green: 0.722, blue: 0.682)       // #3FB8AE
    static let amber = Color(red: 1.0, green: 0.710, blue: 0.278)           // #FFB547
    static let legend = Color(red: 0.663, green: 0.678, blue: 0.698)        // #A9ADB2
    static let face = Color(red: 0.902, green: 0.910, blue: 0.918)          // #E6E8EA
    static let window = Metal.rgb(0x0C161B)
    static let lampRed = Color(red: 1.0, green: 0.416, blue: 0.361)          // #FF6A5C

    static let palette = ThemeColors(
        primary: Metal.rgb(0x232C36),
        secondary: cyan,
        accent: cyan,
        highlight: amber,
        warm: cyanDim,
        tertiary: amber
    )
    static let fonts = ThemeFonts(
        heroDesign: .monospaced, heroWeight: .regular,
        valueDesign: .monospaced, valueWeight: .regular,
        labelDesign: .default, bodyDesign: .default
    )
    static var costInk: Color { amber }
    static let cornerRadius: CGFloat = 4

    // MARK: - Type

    static func legendFont(_ size: CGFloat = 10) -> Font {
        .system(size: max(9, size), weight: .bold)
    }

    static func vfdFont(_ size: CGFloat) -> Font {
        .system(size: size, weight: .regular, design: .monospaced)
    }

    // MARK: - Optional hooks

    @MainActor static func weekChart(days: [DailyUsage], style: WeekChartStyle, theme: AppTheme) -> AnyView? {
        AnyView(CostSpectrum(days: days, theme: theme))
    }

    @MainActor static func modelTabs(showToday: Binding<Bool>, theme: AppTheme) -> AnyView? {
        AnyView(TransportTabs(showToday: showToday))
    }

    @MainActor static func disclosureLabel(expanded: Bool, theme: AppTheme) -> AnyView? {
        AnyView(
            HStack(spacing: 8) {
                Text(expanded ? "▼" : "▶")
                    .font(.system(size: 7, weight: .bold))
                    .foregroundColor(amber)
                    .frame(width: 10)
                    .accessibilityHidden(true)
                Text("USAGE DETAILS")
                    .font(legendFont(10))
                    .tracking(1.6)
                    .foregroundColor(face)
                    .fixedSize()
                Pinstripe()
            }
        )
    }

    @MainActor static func footnote(_ text: String, theme: AppTheme) -> AnyView? {
        AnyView(
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("NOTE")
                    .font(legendFont(9))
                    .tracking(1.2)
                    .foregroundColor(amber)
                Text(text)
                    .font(.system(size: 9.5))
                    .foregroundColor(legend)
                    .fixedSize(horizontal: false, vertical: true)
            }
        )
    }

    // MARK: - Hero

    struct Hero: View {
        let header: HeroHeader
        @ObservedObject var loader: TokmeterLoader

        init(header: HeroHeader) {
            self.header = header
            self.loader = header.loader
        }

        var body: some View {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .center, spacing: 8) {
                    Text("TOKMETER")
                        .font(.system(size: 12, weight: .semibold).width(.expanded))
                        .tracking(2.4)
                        .foregroundColor(face)
                        .accessibilityAddTraits(.isHeader)
                    ViewThatFits(in: .horizontal) {
                        Text(deckModel)
                            .font(legendFont())
                            .tracking(1.4)
                            .foregroundColor(legend)
                            .fixedSize()
                        EmptyView()
                    }
                    .layoutPriority(-1)
                    Spacer(minLength: 4)
                    header.cacheWalletToggle
                    lamps
                }
                .frame(minHeight: 22)

                TapeMechanism(
                    compact: true,
                    isVisible: header.isVisible,
                    liveSession: loader.liveSession,
                    burnRate: loader.statbarSignals?.burnRate,
                    billingWindow: loader.statbarSignals?.billingWindow
                )

                VFDWindow {
                    display
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 10)
            .padding(.bottom, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(DeckCase())
        }

        @ViewBuilder
        private var lamps: some View {
            let alive = loader.daemonPhase == .live && loader.isDaemonAlive
            let stale = alive && loader.lastError != nil && loader.hasFreshData
            let live = alive && !stale
            HStack(spacing: 10) {
                if live, let session = loader.liveSession {
                    Text("\(Fmt.projectBasename(session.project)) · \(Fmt.liveAge(session.ageSeconds))".uppercased())
                        .font(vfdFont(10))
                        .foregroundColor(legend)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .help("Live: \(session.provider) · \(Fmt.shortModel(session.model)) · last call \(Fmt.cost(session.lastRecordCost))")
                }
                if alive {
                    Lamp(text: stale ? "Stale" : "Live", color: stale ? amber : lampRed, lit: true)
                        .help(stale ? "Showing the last good reading; the latest refresh failed." : "Usage service is live.")
                } else if loader.daemonPhase == .warming {
                    Lamp(text: "Tuning", color: amber, lit: true)
                } else {
                    Lamp(text: "Offline", color: lampRed, lit: false)
                        .help(loader.daemonPhase == .needsNode ? "Node.js is required." : "Usage service offline.")
                }
            }
            .layoutPriority(1)
        }

        private var deckModel: String {
            let days = loader.allDaily.count
            return days > 0 ? "TD-\(days)" : "DECK"
        }

        @ViewBuilder
        private var display: some View {
            switch loader.daemonPhase {
            case .warming:
                VStack(alignment: .leading, spacing: 8) {
                    LampLegend(text: "Tuning in")
                    header.skeletonHero
                }
            case .offline, .needsNode:
                VStack(alignment: .leading, spacing: 6) {
                    LampLegend(text: "No signal", color: legend)
                    header.offlineHero
                }
            case .live:
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        LampLegend(text: "Today · tokens")
                        Spacer()
                        LampLegend(text: "Est. API cost")
                    }
                    HStack(alignment: .lastTextBaseline) {
                        VFDText(Fmt.number(loader.todayTokens), size: 36)
                            .accessibilityLabel("Tokens today: \(Fmt.number(loader.todayTokens))")
                        Spacer(minLength: 8)
                        VFDText(header.estimatedCostText, size: 30, color: amber)
                            .help("Usage valued at model API rates. Tool-reported costs are listed separately.")
                            .accessibilityLabel("Estimated API cost today: \(header.estimatedCostText)")
                    }
                    readoutStrip
                }
            }
        }

        @ViewBuilder
        private var readoutStrip: some View {
            let signals = loader.statbarSignals
            let parts: [(String, Color)] = {
                var out: [(String, Color)] = []
                if let burn = signals?.burnRate, burn.recordsInWindow > 0 {
                    out.append(("BURN \(Fmt.costPerHour(burn.costPerHour).uppercased())", cyan))
                }
                if let billing = signals?.billingWindow {
                    out.append(("BLOCK \(clock(billing.remainingSec)) LEFT", cyan))
                }
                if let basis = signals?.costBasisToday, basis.reportedRecords > 0 {
                    out.append(("TOOL \(Fmt.money(basis.reportedCost))", cyan.opacity(0.75)))
                }
                return out
            }()
            VStack(alignment: .leading, spacing: 3) {
                if !parts.isEmpty {
                    InlineFlowLayout(horizontalSpacing: 12, verticalSpacing: 4) {
                        ForEach(parts, id: \.0) { part in
                            Text(part.0)
                                .font(vfdFont(11))
                                .foregroundColor(part.1)
                                .shadow(color: cyan.opacity(0.14), radius: 1)
                                .lineLimit(1)
                                .minimumScaleFactor(0.8)
                        }
                    }
                }
                if let basis = signals?.costBasisToday {
                    if basis.unavailableRecords > 0 {
                        Text("COST UNAVAILABLE FOR SOME USAGE")
                            .font(vfdFont(10))
                            .foregroundColor(header.theme.statusWarning)
                    } else if basis.estimatedRecords + basis.reportedRecords == 0 {
                        Text("NO USAGE RECORDED TODAY")
                            .font(vfdFont(10))
                            .foregroundColor(legend)
                    }
                } else {
                    Text(loader.todayCost > 0
                         ? "ESTIMATE PENDING · \(Fmt.money(loader.todayCost)) RECORDED TODAY"
                         : "ESTIMATE PENDING")
                        .font(vfdFont(10))
                        .foregroundColor(legend)
                }
            }
            .help("API estimates value usage at model rates. Tool-reported costs come from local usage records. Neither is a verified subscription bill.")
        }

        private func clock(_ seconds: Int) -> String {
            String(format: "%d:%02d", seconds / 3600, (seconds % 3600) / 60)
        }
    }

    // MARK: - Signals

    struct Signals: View {
        let items: [SignalsRibbon.Item]
        let theme: AppTheme

        private var meters: [Meter] {
            var out: [Meter] = []
            for item in items {
                guard let pct = Self.percent(item.value) else { continue }
                switch item.id {
                case "cache":
                    out.append(Meter(id: "hit", label: "HIT", pct: pct, color: item.alert, help: item.help,
                                     spoken: "Cache hit \(Int(pct))%"))
                    if let sub = item.sub, let miss = Self.percent(sub.components(separatedBy: " ").first ?? "") {
                        out.append(Meter(id: "miss", label: "MISS", pct: miss, color: item.alert, help: item.help,
                                         spoken: "Cache miss \(Int(miss))%"))
                    }
                case "drag":
                    out.append(Meter(id: "drag", label: "GROWTH", pct: pct, color: item.alert, help: item.help,
                                     spoken: "Context growth \(Int(pct))%"))
                case "think":
                    out.append(Meter(id: "think", label: "THINK", pct: pct, color: item.alert, help: item.help,
                                     spoken: "Thinking \(Int(pct))% of output"))
                case "compact":
                    out.append(Meter(id: "comp", label: "COMPACT", pct: pct, color: item.alert, help: item.help,
                                     spoken: "Compaction \(Int(pct))% of spend"))
                case "subagents":
                    out.append(Meter(id: "subagents", label: "SUBAGNT", pct: pct, color: item.alert, help: item.help,
                                     spoken: "Subagents \(Int(pct))% of today"))
                default:
                    out.append(Meter(id: item.id, label: item.label.uppercased(), pct: pct, color: item.alert,
                                     help: item.help, spoken: "\(item.label) \(Int(pct))%"))
                }
            }
            return out
        }

        var body: some View {
            VFDWindow {
                VStack(alignment: .leading, spacing: 7) {
                    LampLegend(text: "Signal · today")
                    ForEach(meters) { meter in
                        HStack(spacing: 8) {
                            Text(meter.label)
                                .font(vfdFont(10))
                                .tracking(0.8)
                                .foregroundColor(amber)
                                .lineLimit(1)
                                .minimumScaleFactor(0.8)
                                .frame(width: 66, alignment: .leading)
                            SegmentMeter(fraction: meter.pct / 100, lit: meter.color ?? cyan)
                                .frame(height: 8)
                            Text("\(Int(meter.pct.rounded()))%")
                                .font(vfdFont(12))
                                .foregroundColor(meter.color ?? cyan)
                                .shadow(color: (meter.color ?? cyan).opacity(0.5), radius: 3)
                                .frame(width: 38, alignment: .trailing)
                        }
                        .help(meter.help)
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(meter.spoken)
                    }
                }
            }
        }

        private struct Meter: Identifiable {
            let id: String
            let label: String
            let pct: Double
            let color: Color?
            let help: String
            let spoken: String
        }

        static func percent(_ s: String) -> Double? {
            guard s.hasSuffix("%") else { return nil }
            return Double(s.dropLast())
        }
    }

    // MARK: - Ledger

    struct Ledger: View {
        let rows: [LedgerRowData]
        let theme: AppTheme
        var isVisible: Bool = true

        var body: some View {
            VFDWindow {
                HStack(alignment: .top, spacing: 12) {
                    VStack(alignment: .leading, spacing: 5) {
                        LampLegend(text: "Counter · all time")
                        ForEach(rows) { row in
                            counterRow(row)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    if let tokens = rows.first(where: { $0.id == "tokens" }), tokens.spark.count > 1 {
                        VStack(alignment: .leading, spacing: 5) {
                            LampLegend(text: "Tokens / day")
                            Spectrum(values: tokens.spark, days: tokens.sparkDays, theme: theme)
                        }
                        .frame(width: 132)
                    }
                }
            }
        }

        private func counterRow(_ row: LedgerRowData) -> some View {
            let inkColor = row.alert ?? (row.id == "cost" ? amber : cyan)
            return HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(row.name.uppercased())
                    .font(legendFont(9))
                    .tracking(1.2)
                    .foregroundColor(legend)
                    .lineLimit(1)
                    .fixedSize()
                    .frame(minWidth: 40, alignment: .leading)
                if row.isWarming {
                    ShimmerBar(width: 48, height: 12, breathToggle: isVisible)
                } else {
                    Text(row.value)
                        .font(vfdFont(16))
                        .foregroundColor(inkColor)
                        .shadow(color: inkColor.opacity(0.45), radius: 3)
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                        .contentTransition(.numericText())
                }
                Spacer(minLength: 2)
                if let trend = row.trend, !row.isWarming {
                    let up = trend.percent >= 0
                    Text("\(up ? "▲" : "▼")\(String(format: "%.1f", abs(trend.percent)))%")
                        .font(vfdFont(10))
                        .foregroundColor(trend.metric == .cost && up ? theme.statusWarning : legend)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                        .help(trend.description)
                        .accessibilityLabel(trend.description)
                }
            }
            .accessibilityElement(children: .combine)
        }
    }

    struct Spectrum: View {
        let values: [Double]
        let days: [DailyUsage]
        let theme: AppTheme

        var body: some View {
            let shown = Array(values.suffix(7))
            let shownDays = Array(days.suffix(7))
            let peak = shown.max() ?? 0
            VStack(spacing: 3) {
                GeometryReader { geo in
                    let gap: CGFloat = 4
                    let w = max(1, (geo.size.width - gap * CGFloat(shown.count - 1)) / CGFloat(max(shown.count, 1)))
                    let h = geo.size.height
                    let segment: CGFloat = 3, segGap: CGFloat = 1.5
                    let rows = Int(h / (segment + segGap))
                    HStack(alignment: .bottom, spacing: gap) {
                        ForEach(Array(shown.enumerated()), id: \.offset) { i, v in
                            let lit = peak > 0 ? Int((v / peak * Double(rows - 2)).rounded()) : 0
                            VStack(spacing: segGap) {
                                ForEach(0..<rows, id: \.self) { r in
                                    let level = rows - 1 - r
                                    let isCap = v == peak && peak > 0 && level == lit + 1
                                    Rectangle()
                                        .fill(isCap ? amber : (level < lit ? cyan : cyan.opacity(0.08)))
                                        .frame(width: w, height: segment)
                                }
                            }
                            .shadow(color: cyan.opacity(0.35), radius: 2)
                            .accessibilityHidden(true)
                            .id(i)
                        }
                    }
                }
                .frame(height: 52)
                .modifier(SparklineUsageHover(days: shownDays, theme: theme))
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(spokenSummary(shown, shownDays))
                HStack(spacing: 4) {
                    ForEach(Array(shownDays.enumerated()), id: \.offset) { _, d in
                        Text(weekday(d.date))
                            .font(vfdFont(10))
                            .foregroundColor(legend)
                            .frame(maxWidth: .infinity)
                    }
                }
                .accessibilityHidden(true)
            }
        }

        private func weekday(_ ymd: String) -> String {
            let f = DateFormatter()
            f.locale = Locale(identifier: "en_US_POSIX")
            f.dateFormat = "yyyy-MM-dd"
            guard let date = f.date(from: ymd) else { return String(ymd.suffix(2)) }
            f.dateFormat = "EE"
            return String(f.string(from: date).prefix(2)).uppercased()
        }

        private func spokenSummary(_ values: [Double], _ days: [DailyUsage]) -> String {
            let parts = zip(days, values).map { "\($0.date): \(Fmt.number(Int($1))) tokens" }
            return "Daily tokens, last \(values.count) recorded days. " + parts.joined(separator: ", ")
        }
    }

    // MARK: - Section head

    struct SectionHead: View {
        let label: String
        let count: Int
        let theme: AppTheme

        var body: some View {
            HStack(spacing: 8) {
                Text(label.replacingOccurrences(of: "’", with: "'"))
                    .font(legendFont(10))
                    .tracking(1.3)
                    .foregroundColor(legend)
                    .lineLimit(1)
                    .fixedSize()
                if count > 0 {
                    Text(String(format: "%02d", count))
                        .font(vfdFont(11))
                        .foregroundColor(cyan)
                        .shadow(color: cyan.opacity(0.5), radius: 3)
                }
                Pinstripe()
            }
            .accessibilityElement(children: .combine)
        }
    }

    // MARK: - Model row

    struct ModelRow: View {
        let row: ModelRowData
        let theme: AppTheme

        var body: some View {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 0) {
                    Text(row.name)
                        .font(vfdFont(12))
                        .foregroundColor(face)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                        .help(row.name)
                    if let provider = row.provider {
                        Text(provider)
                            .font(vfdFont(10))
                            .foregroundColor(legend)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                TunerScale(share: row.share > 0 ? row.share : nil, muted: row.activityOnly)
                    .frame(width: 98, height: 17)
                    .help(row.help)
                Text(row.activityOnly ? (Fmt.isFreeModel(row.model.model) ? "free" : "n/a") : Fmt.money(row.model.cost))
                    .lineLimit(1)
                    .font(vfdFont(12))
                    .fixedSize(horizontal: true, vertical: false)
                    .foregroundColor(row.activityOnly ? legend : amber)
                    .frame(minWidth: 58, alignment: .trailing)
                    .layoutPriority(1)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(row.activityOnly
                ? "\(row.name)\(row.provider.map { ", " + $0 } ?? ""): \(Fmt.isFreeModel(row.model.model) ? "free" : "cost unavailable")"
                : "\(row.name)\(row.provider.map { ", " + $0 } ?? ""): \(Fmt.money(row.model.cost)), \(Int((row.share * 100).rounded()))% of the top model")
        }
    }

    struct TunerScale: View {
        let share: Double?
        var muted: Bool = false

        var body: some View {
            GeometryReader { geo in
                let w = geo.size.width, h = geo.size.height
                ZStack(alignment: .topLeading) {
                    RoundedRectangle(cornerRadius: 2).fill(window)
                    Path { p in
                        for i in 0...10 {
                            let x = 3 + (w - 6) * CGFloat(i) / 10
                            p.move(to: CGPoint(x: x, y: h - 2))
                            p.addLine(to: CGPoint(x: x, y: h - (i % 5 == 0 ? 8 : 5)))
                        }
                    }
                    .stroke(legend.opacity(0.7), lineWidth: 0.75)
                    if let share {
                        let x = w > 6 ? 3 + (w - 6) * CGFloat(min(max(share, 0), 1)) : 0
                        Rectangle().fill((muted ? legend : cyan).opacity(0.24))
                            .frame(width: max(0, x - 3), height: 3)
                            .offset(x: 3, y: 3)
                        Rectangle()
                            .fill(muted ? legend : cyan)
                            .frame(width: 2, height: safeDim(h - 3))
                            .shadow(color: (muted ? legend : cyan).opacity(muted ? 0.15 : 0.38), radius: 3)
                            .offset(x: max(0, x - 1), y: 1.5)
                    }
                }
            }
            .accessibilityHidden(true)
        }
    }

    // MARK: - Project row

    struct ProjectRow: View {
        let project: ProjectData
        let theme: AppTheme
        var showDivider: Bool = true
        var canExpand: Bool = false
        var expanded: Bool = false

        var body: some View {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(Fmt.projectBasename(project.project))
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundColor(face)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .help(project.project)
                Spacer(minLength: 6)
                Text(Fmt.number(project.totalTokens))
                    .font(vfdFont(11))
                    .foregroundColor(cyan)
                    .shadow(color: cyan.opacity(0.4), radius: 2)
                    .lineLimit(1)
                    .fixedSize()
                Text(Fmt.money(project.totalCost))
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    .font(vfdFont(12))
                    .foregroundColor(amber)
                    .frame(minWidth: 54, alignment: .trailing)
                if canExpand {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundColor(legend)
                }
            }
            .overlay(alignment: .bottom) { if showDivider { Pinstripe().offset(y: 6) } }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(Fmt.projectBasename(project.project)): \(Fmt.number(project.totalTokens)) tokens today, \(Fmt.money(project.totalCost))")
        }
    }

    struct ProjectDivider: View {
        var body: some View { Pinstripe().padding(.top, 2) }
    }

    // MARK: - Card

    struct Card: View {
        let role: Color
        var body: some View { WindowShape() }
    }

    // MARK: - Pieces

    struct WindowShape: View {
        var body: some View {
            RoundedRectangle(cornerRadius: DeckSkin.cornerRadius)
                .fill(window)
                .overlay(
                    RoundedRectangle(cornerRadius: DeckSkin.cornerRadius)
                        .fill(LinearGradient(colors: [Color.black.opacity(0.75), .clear],
                                             startPoint: .top, endPoint: .init(x: 0.5, y: 0.22)))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: DeckSkin.cornerRadius)
                        .strokeBorder(Color.black, lineWidth: 1)
                )
                .overlay(alignment: .bottom) {
                    Rectangle().fill(Color.white.opacity(0.09)).frame(height: 1).offset(y: 1)
                }
        }
    }

    struct VFDWindow<Content: View>: View {
        @ViewBuilder let content: Content
        var body: some View {
            content
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(WindowShape())
        }
    }

    struct VFDText: View {
        let text: String
        let size: CGFloat
        var color: Color = cyan

        init(_ text: String, size: CGFloat, color: Color = cyan) {
            self.text = text
            self.size = size
            self.color = color
        }

        private var ghost: String {
            String(text.map { $0.isNumber ? "8" : $0 })
        }

        var body: some View {
            ZStack(alignment: .trailing) {
                Text(ghost)
                    .foregroundColor(color.opacity(0.08))
                    .accessibilityHidden(true)
                Text(text)
                    .foregroundColor(color)
                    .shadow(color: color.opacity(0.25), radius: 2)
                    .contentTransition(.numericText())
            }
            .font(vfdFont(size))
            .lineLimit(1)
            .minimumScaleFactor(0.62)
            .allowsTightening(true)
        }
    }

    struct Lamp: View {
        let text: String
        let color: Color
        let lit: Bool
        var body: some View {
            HStack(spacing: 4) {
                Circle()
                    .fill(lit ? color : Color.white.opacity(0.10))
                    .frame(width: 6, height: 6)
                    .shadow(color: lit ? color.opacity(0.8) : .clear, radius: 3)
                Text(text.uppercased())
                    .font(vfdFont(10))
                    .tracking(1)
                    .foregroundColor(lit ? color : legend)
                    .lineLimit(1)
                    .fixedSize()
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(text)\(lit ? "" : ", off")")
        }
    }

    struct LampLegend: View {
        let text: String
        var color: Color = amber
        var body: some View {
            Text(text.uppercased())
                .font(vfdFont(11))
                .tracking(1)
                .foregroundColor(color)
                .shadow(color: color.opacity(0.18), radius: 1)
                .lineLimit(1)
        }
    }

    struct SegmentMeter: View {
        let fraction: Double
        let lit: Color

        var body: some View {
            GeometryReader { geo in
                let count = 20
                let gap: CGFloat = 2
                let w = (geo.size.width - gap * CGFloat(count - 1)) / CGFloat(count)
                let on = Int((min(max(fraction, 0), 1) * Double(count)).rounded())
                HStack(spacing: gap) {
                    ForEach(0..<count, id: \.self) { i in
                        Rectangle()
                            .fill(i < on ? lit : lit.opacity(0.10))
                            .frame(width: max(w, 1))
                            .shadow(color: i < on ? lit.opacity(0.6) : .clear, radius: 2)
                    }
                }
            }
            .accessibilityHidden(true)
        }
    }

    struct Pinstripe: View {
        var body: some View {
            LinearGradient(colors: [.clear, Color(red: 0.55, green: 0.57, blue: 0.59), .clear],
                           startPoint: .leading, endPoint: .trailing)
                .frame(height: 1)
                .frame(maxWidth: .infinity)
                .accessibilityHidden(true)
        }
    }
}

// MARK: - Living Tape Transport & Brushed Case

struct Reel: View {
    let fraction: Double
    let turns: Double

    private static let darkColor: Color = Metal.rgb(0x0C0D10)
    private static let rimColor: Color = Metal.rgb(0x6E6864)
    private static let wellColor: Color = Metal.rgb(0x15181B)
    private static let tapeColor: Color = Metal.rgb(0x593426)
    private static let tapeEdgeColor: Color = Metal.rgb(0xDF9254)
    private static let steelGradient = Gradient(colors: [
        Metal.rgb(0x777D80),
        Metal.rgb(0xE2DFD7),
        Metal.rgb(0x7C8186),
        Metal.rgb(0xF5F1E6),
        Metal.rgb(0x777C7D),
    ])

    private static func disk(_ radius: CGFloat) -> Path {
        Path(ellipseIn: CGRect(x: -radius, y: -radius, width: radius * 2, height: radius * 2))
    }

    private static func ring(in ctx: inout GraphicsContext, radius: CGFloat, color: Color, width: CGFloat = 1) {
        ctx.stroke(disk(radius), with: .color(color), lineWidth: width)
    }

    private static func cutoutPath() -> Path {
        var cut = Path()
        cut.move(to: CGPoint(x: -8, y: -16))
        cut.addQuadCurve(to: CGPoint(x: -24, y: -28), control: CGPoint(x: -30, y: -20))
        cut.addQuadCurve(to: CGPoint(x: 24, y: -28), control: CGPoint(x: 0, y: -49))
        cut.addQuadCurve(to: CGPoint(x: 8, y: -16), control: CGPoint(x: 30, y: -20))
        cut.addQuadCurve(to: CGPoint(x: -8, y: -16), control: CGPoint(x: 0, y: -20))
        cut.closeSubpath()
        return cut
    }

    private static func drawCutout(in ctx: GraphicsContext, angleDegrees: Double, tape: CGFloat, cut: Path) {
        var clip = ctx
        clip.rotate(by: .degrees(angleDegrees))
        clip.stroke(cut, with: .color(.white.opacity(0.76)), lineWidth: 1.75)
        clip.clip(to: cut)
        clip.fill(disk(45), with: .color(wellColor))
        clip.fill(disk(tape), with: .color(tapeColor))
        for r in stride(from: CGFloat(16), through: tape, by: CGFloat(2.1)) {
            clip.stroke(disk(r), with: .color(.black.opacity(0.4)), lineWidth: 0.6)
        }
        clip.stroke(disk(tape), with: .color(tapeEdgeColor), lineWidth: 1.3)
        clip.stroke(cut, with: .color(.black.opacity(0.67)), lineWidth: 3.5)
    }

    private static func drawHub(in ctx: inout GraphicsContext, turns: Double, chrome: GraphicsContext.Shading) {
        ring(in: &ctx, radius: 14, color: .black.opacity(0.33))
        ring(in: &ctx, radius: 15, color: .white.opacity(0.72), width: 0.5)
        ctx.fill(disk(12), with: .color(darkColor))
        ring(in: &ctx, radius: 10, color: rimColor)
        ctx.rotate(by: .degrees(turns))
        let slot = Path(roundedRect: CGRect(x: -1.6, y: -9, width: 3.2, height: 8), cornerRadius: 1.5)
        let pin = Path(ellipseIn: CGRect(x: -1.4, y: 19, width: 2.8, height: 2.8))
        for _ in 0..<3 {
            ctx.rotate(by: .degrees(120))
            ctx.fill(slot, with: .color(.white.opacity(0.6)))
            ctx.fill(pin, with: .color(.black.opacity(0.65)))
        }
        ctx.fill(disk(4.5), with: chrome)
    }

    private static func draw(in ctx: inout GraphicsContext, size: CGSize, fraction: Double, turns: Double) {
        let k: CGFloat = min(size.width, size.height) / 100
        guard k > 0 else { return }
        ctx.translateBy(x: size.width / 2, y: size.height / 2)
        ctx.scaleBy(x: k, y: k)
        let chrome = GraphicsContext.Shading.conicGradient(steelGradient, center: .zero, angle: .degrees(15))
        ctx.fill(disk(50), with: .color(darkColor))
        ctx.fill(disk(48), with: chrome)
        ring(in: &ctx, radius: 46, color: .white.opacity(0.7), width: 0.7)
        ring(in: &ctx, radius: 45, color: darkColor.opacity(0.65), width: 0.7)

        let clampedFraction = min(0.92, max(0.08, fraction))
        let tape = CGFloat(sqrt(15.0 * 15.0 + clampedFraction * (43.0 * 43.0 - 15.0 * 15.0)))
        let cut = cutoutPath()
        for n in 0..<3 {
            drawCutout(in: ctx, angleDegrees: Double(n) * 120.0 + turns, tape: tape, cut: cut)
        }
        drawHub(in: &ctx, turns: turns, chrome: chrome)
    }

    var body: some View {
        let f = fraction
        let t = turns
        Canvas { ctx, size in
            var context = ctx
            Self.draw(in: &context, size: size, fraction: f, turns: t)
        }
        .aspectRatio(1, contentMode: .fit)
        .shadow(color: .black.opacity(0.8), radius: 3, x: 0, y: 3)
        .accessibilityHidden(true)
    }
}

struct TapeMechanism: View {
    var compact = false
    var isVisible: Bool = false
    var liveSession: LiveSession? = nil
    var burnRate: BurnRate? = nil
    var billingWindow: BillingWindow? = nil
    @ObservedObject var clock: DayClock = .shared
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let burning = DeckTransportMath.isActivelyBurning(liveSession: liveSession, burnRate: burnRate)
        let moving = isVisible && !reduceMotion && burning
        let balance = DeckTransportMath.tapePackBalance(billingWindow: billingWindow, date: clock.instant)
        let rps = DeckTransportMath.revolutionsPerSecond(burnRate: burnRate, isActivelyBurning: burning)
        let h: CGFloat = compact ? 76 : 112

        TimelineView(.animation(minimumInterval: 1.0 / 24.0, paused: !moving)) { context in
            let t = context.date.timeIntervalSinceReferenceDate
            let angle = moving ? t.truncatingRemainder(dividingBy: 3600) * rps * 360.0 : balance.takeUp * 360.0
            let bars = DeckTransportMath.vfdBarLevels(burnRate: burnRate, isActivelyBurning: burning, phaseSeconds: t)
            let counterLabel = burning ? "BURN · LIVE" : (billingWindow != nil ? "5H BLOCK" : "STANDBY")
            let counterText: String = {
                if burning, let burnRate {
                    return Fmt.costPerHour(burnRate.costPerHour).uppercased()
                }
                if let billingWindow {
                    return String(format: "%.0f%%", billingWindow.elapsedPct)
                }
                return clock.time
            }()

            HStack(spacing: compact ? 9 : 12) {
                Reel(fraction: balance.supply, turns: angle + 23)
                    .frame(width: h, height: h)
                VStack(spacing: 5) {
                    Text(counterLabel)
                        .font(.system(size: 8, weight: .bold, design: .monospaced))
                        .tracking(1.4)
                        .foregroundStyle(burning ? DeckSkin.cyan : DeckSkin.legend)
                        .lineLimit(1)
                    Text(counterText)
                        .font(.system(size: compact ? 15 : 18, weight: .semibold, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(burning ? DeckSkin.amber : DeckSkin.amber.opacity(0.65))
                        .shadow(color: burning ? .orange.opacity(0.5) : .clear, radius: 4)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3.5)
                        .background(RoundedRectangle(cornerRadius: 3).fill(Color.black.opacity(0.82)))
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                    HStack(alignment: .bottom, spacing: 2.5) {
                        ForEach(Array(bars.enumerated()), id: \.offset) { idx, level in
                            let height = max(2.5, CGFloat(level) * 11.0)
                            let barColor = burning
                                ? (level > 0.78 ? DeckSkin.amber : DeckSkin.cyan)
                                : DeckSkin.cyan.opacity(0.20)
                            Rectangle()
                                .fill(barColor)
                                .frame(width: 2.2, height: height)
                                .id(idx)
                        }
                    }
                    .frame(height: 12, alignment: .bottom)
                }
                Reel(fraction: balance.takeUp, turns: -angle * 0.94 - 12)
                    .frame(width: h, height: h)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
        }
        .frame(maxWidth: .infinity)
        .background {
            RoundedRectangle(cornerRadius: 9)
                .fill(LinearGradient(colors: [Metal.rgb(0x090D10), Metal.rgb(0x2F3438)], startPoint: .top, endPoint: .bottom))
                .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(.black.opacity(0.86), lineWidth: 2))
                .overlay {
                    Canvas { ctx, s in
                        for x in [CGFloat(9), s.width - 9] {
                            for y in [CGFloat(9), s.height - 9] {
                                ctx.fill(Path(ellipseIn: CGRect(x: x - 2.7, y: y - 2.7, width: 5.4, height: 5.4)), with: .color(.gray))
                                ctx.fill(Path(CGRect(x: x - 1.9, y: y - 0.6, width: 3.8, height: 1.2)), with: .color(.black))
                            }
                        }
                    }
                }
        }
        .help(burning
              ? "Reels spin at \(String(format: "%.2f", rps)) rev/s from live burn rate; tape balance tracks the 5h window or day."
              : "Transport resting in standby while no agent is actively burning tokens.")
    }
}

struct DeckCase: View {
    @ObservedObject var clock: DayClock = .shared

    var body: some View {
        let t = clock.light
        let box = RoundedRectangle(cornerRadius: 7)
        ZStack {
            LinearGradient(
                colors: [t.blend(0x535C66, 0x514342, 0x28323C), Metal.rgb(0x15191D)],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
            Canvas { ctx, s in
                for i in stride(from: CGFloat.zero, through: s.height, by: 2) {
                    ctx.fill(Path(CGRect(x: 0, y: i, width: s.width, height: 0.6)), with: .color(.white.opacity(0.04)))
                }
                for x in [CGFloat.zero, s.width - 8] {
                    ctx.fill(Path(CGRect(x: x, y: 0, width: 8, height: s.height)), with: .color(Metal.rgb(0x8B4628)))
                    for i in 0..<18 {
                        let shift = CGFloat(i) * 0.43
                        var path = Path()
                        path.move(to: .init(x: x + shift, y: 0))
                        path.addQuadCurve(to: .init(x: x + shift, y: s.height), control: .init(x: x + shift + sin(CGFloat(i)) * 1.7, y: s.height * 0.52))
                        ctx.stroke(path, with: .color(i % 2 == 0 ? .black.opacity(0.4) : .orange.opacity(0.36)), lineWidth: 0.38)
                    }
                }
            }
        }
        .clipShape(box)
        .overlay(box.strokeBorder(Color.white.opacity(0.25), lineWidth: 1))
        .shadow(color: .black.opacity(0.32), radius: 3, y: 2)
    }
}

extension DeckSkin {
    struct TransportTabs: View {
        @Binding var showToday: Bool

        var body: some View {
            HStack(spacing: 4) {
                key("All", on: !showToday) { showToday = false }
                key("Today", on: showToday) { showToday = true }
            }
        }

        private func key(_ label: String, on: Bool, action: @escaping () -> Void) -> some View {
            Button(action: action) {
                VStack(spacing: 2) {
                    Rectangle()
                        .fill(on ? cyan : Color.white.opacity(0.10))
                        .frame(width: 12, height: 2)
                        .shadow(color: on ? cyan.opacity(0.8) : .clear, radius: 2)
                    Text(label.uppercased())
                        .font(legendFont(9))
                        .tracking(1)
                        .foregroundColor(on ? face : legend)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(
                    RoundedRectangle(cornerRadius: 3)
                        .fill(LinearGradient(
                            colors: on
                                ? [Color(red: 0.10, green: 0.105, blue: 0.11), Color(red: 0.14, green: 0.145, blue: 0.15)]
                                : [Color(red: 0.24, green: 0.245, blue: 0.255), Color(red: 0.15, green: 0.155, blue: 0.16)],
                            startPoint: .top, endPoint: .bottom))
                )
                .overlay(RoundedRectangle(cornerRadius: 3).strokeBorder(Color.black, lineWidth: 1))
                .offset(y: on ? 1 : 0)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(label)
            .accessibilityAddTraits(on ? .isSelected : [])
        }
    }

    struct CostSpectrum: View {
        let days: [DailyUsage]
        let theme: AppTheme
        @State private var hovered: DailyUsage?

        private var todayKey: String { LocalDay.todayKey() }

        var body: some View {
            let peak = max(days.map(\.cost).max() ?? 0, 0.0001)
            let todayKey = todayKey
            VFDWindow {
                VStack(spacing: 4) {
                    HStack {
                        LampLegend(text: "Spectrum · $/day")
                        Spacer()
                        if let today = days.last(where: { $0.date == todayKey }) {
                            Text("TODAY \(Fmt.cost(today.cost)) SO FAR")
                                .font(vfdFont(10))
                                .foregroundColor(amber)
                                .shadow(color: amber.opacity(0.45), radius: 2)
                        }
                    }
                    GeometryReader { geo in
                        let gap: CGFloat = 6
                        let n = max(days.count, 1)
                        let w = max(1, (geo.size.width - gap * CGFloat(n - 1)) / CGFloat(n))
                        let segment: CGFloat = 3, segGap: CGFloat = 1.5
                        let rows = max(Int(geo.size.height / (segment + segGap)), 2)
                        HStack(alignment: .bottom, spacing: gap) {
                            ForEach(Array(days.enumerated()), id: \.offset) { _, day in
                                let isToday = day.date == todayKey
                                let lit = day.cost > 0 ? max(1, Int((day.cost / peak * Double(rows)).rounded())) : 0
                                let ink = isToday ? amber : cyan
                                VStack(spacing: segGap) {
                                    ForEach(0..<rows, id: \.self) { r in
                                        Rectangle()
                                            .fill(rows - 1 - r < lit ? ink : ink.opacity(0.08))
                                            .frame(width: w, height: segment)
                                    }
                                }
                                .shadow(color: ink.opacity(0.35), radius: 2)
                                .opacity(hovered == nil || hovered?.date == day.date ? 1 : 0.55)
                            }
                        }
                        .contentShape(Rectangle())
                        .onContinuousHover { phase in
                            switch phase {
                            case .active(let p):
                                guard !days.isEmpty, geo.size.width > 0 else { hovered = nil; return }
                                let i = Int((p.x / geo.size.width * CGFloat(days.count)).rounded(.down))
                                hovered = days[min(max(i, 0), days.count - 1)]
                            case .ended: hovered = nil
                            }
                        }
                    }
                    .frame(height: 56)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(spoken)
                    HStack(spacing: 6) {
                        ForEach(Array(days.enumerated()), id: \.offset) { _, day in
                            Text(String(day.date.suffix(5)))
                                .font(vfdFont(10))
                                .foregroundColor(day.date == todayKey ? amber : legend)
                                .lineLimit(1)
                                .minimumScaleFactor(0.7)
                                .frame(maxWidth: .infinity)
                        }
                    }
                    .accessibilityHidden(true)
                }
            }
            .overlay(alignment: .top) {
                if let hovered {
                    DailyUsageTooltip(day: hovered, theme: theme).offset(y: -30)
                }
            }
        }

        private var spoken: String {
            let parts = days.map { "\($0.date): \(Fmt.cost($0.cost))" }
            let counting = days.contains { $0.date == todayKey } ? ", today still counting" : ""
            return "Daily cost, last \(days.count) recorded days\(counting). "
                + parts.joined(separator: ", ")
        }
    }
}
