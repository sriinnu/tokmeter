// Skin+Rams.swift — "Rams": a Braun-inspired precision instrument & chronograph.
//
// Features:
// - Clean top row (`TOKMETER` wordmark + wallet toggle + crisp live lamp).
// - Living Braun model-60 `StationClock` dial with:
//   * Thin 2.2pt signal-orange (`#D94E1F`) chronograph bezel arc tracking active
//     5-hour billing window progress (hidden cleanly when no window is active).
//   * Automatic day/night face polarity flip at local sunset/sunrise via
//     `DayClock` / `SolarDay` (bone-white daytime face <-> matte-charcoal night
//     face with luminous hands).
//   * Visibility-gated `TimelineView` (`paused: !isVisible`) -> 0% CPU when hidden.

import SwiftUI

// MARK: - Pure Rams Dial Math (unit-testable)

enum RamsDialMath {
    static let signalOrange = Color(.sRGB, red: 0.851, green: 0.306, blue: 0.122) // #D94E1F
    static let warningAmber = Color(.sRGB, red: 0.910, green: 0.545, blue: 0.000) // #E88B00

    /// Flips to matte-charcoal night face after local sunset, bone-white during day.
    static func isNightFace(solarDay: SolarDay, date: Date) -> Bool {
        !solarDay.isDay(date)
    }

    /// Active 5-hour billing window elapsed fraction `0...1`, or `nil` when inactive.
    static func billingBezelFraction(_ billingWindow: BillingWindow?) -> Double? {
        guard let billingWindow else { return nil }
        return min(1, max(0, billingWindow.elapsedPct / 100.0))
    }

    static func bezelColor(elapsedFraction: Double) -> Color {
        elapsedFraction >= 0.85 ? warningAmber : signalOrange
    }
}

enum RamsSkin: SkinSpec {
    // Body and inks. Contrast on `surface` (#E5E5DF): ink 11.8:1, muted 5.7:1, costInk 9.6:1.
    static let body = Color(red: 0.898, green: 0.898, blue: 0.875)       // #E5E5DF warm Braun stone
    static let ink = Color(red: 0.137, green: 0.137, blue: 0.129)        // #232321
    static let muted = Color(red: 0.333, green: 0.325, blue: 0.306)      // #55534E
    static let legend = Color(red: 0.659, green: 0.651, blue: 0.627)     // #A8A6A0 (on dark slab)
    static let unlit = Color(red: 0.725, green: 0.718, blue: 0.694)      // #B9B7B1
    static let face = Color(red: 0.945, green: 0.937, blue: 0.914)       // #F1EFE9 bone-white face
    static let nightFace = Color(red: 0.110, green: 0.114, blue: 0.122)  // #1C1D1F matte-charcoal night dial
    static let nightInk = Color(red: 0.961, green: 0.953, blue: 0.925)   // #F5F3EC luminous ivory
    static let yellow = Color(red: 1.0, green: 0.824, blue: 0.227)       // #FFD23A (on dark slab)
    static let yellowDeep = RamsDialMath.signalOrange                    // #D94E1F Braun signal orange
    static let costDeep = Color(.sRGB, red: 0.310, green: 0.095, blue: 0.016) // #4F1804 >= 4.6:1 on 0.65 gray
    static let live = Color(red: 0.118, green: 0.420, blue: 0.196)       // #1E6B32

    static let displayName = "Rams"
    static let tagline = "Studio clock"
    static let icon = "clock"
    static let surface = body
    static let isLight = true
    static var gradient: [Color] { [surface, surface] }
    static let palette = ThemeColors(
        primary: ink,
        secondary: muted,
        accent: ink,
        highlight: costDeep,
        warm: muted,
        tertiary: live
    )
    static let fonts = ThemeFonts(
        heroDesign: .default, heroWeight: .bold,
        valueDesign: .monospaced, valueWeight: .regular,
        labelDesign: .default, bodyDesign: .default
    )
    static var costInk: Color { costDeep }
    static let cornerRadius: CGFloat = 10

    @MainActor static func weekChart(days: [DailyUsage], style: WeekChartStyle, theme: AppTheme) -> AnyView? {
        AnyView(WeekDots(days: days, theme: theme))
    }

    @MainActor static func modelTabs(showToday: Binding<Bool>, theme: AppTheme) -> AnyView? {
        AnyView(HStack(spacing: 6) {
            RoundKey(label: "All", pressed: !showToday.wrappedValue) { showToday.wrappedValue = false }
            RoundKey(label: "Today", pressed: showToday.wrappedValue) { showToday.wrappedValue = true }
        })
    }

    @MainActor static func disclosureLabel(expanded: Bool, theme: AppTheme) -> AnyView? {
        AnyView(HStack(spacing: 8) {
            ZStack {
                Circle().fill(expanded ? ink : face)
                    .overlay(Circle().strokeBorder(ink.opacity(0.35), lineWidth: 0.5))
                Text(expanded ? "−" : "+")
                    .font(mono(11, .medium))
                    .foregroundColor(expanded ? face : ink)
            }
            .frame(width: 18, height: 18)
            .accessibilityHidden(true)
            legendText("Usage details", color: ink)
            Spacer(minLength: 0)
        })
    }

    @MainActor static func footnote(_ text: String, theme: AppTheme) -> AnyView? {
        AnyView(Text(text)
            .font(.system(size: 9.5))
            .foregroundColor(muted)
            .fixedSize(horizontal: false, vertical: true))
    }

    static func legendText(_ text: String, color: Color = muted) -> some View {
        Text(text.uppercased())
            .font(.system(size: 9.5, weight: .semibold))
            .tracking(0.8)
            .foregroundColor(color)
            .lineLimit(1)
    }

    static func mono(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        .system(size: size, weight: weight, design: .monospaced)
    }

    static var hairline: some View {
        Rectangle().fill(ink.opacity(0.14)).frame(height: 1)
    }

    // MARK: - Hero

    struct Hero: View {
        let header: HeroHeader
        @ObservedObject private var loader: TokmeterLoader

        init(header: HeroHeader) {
            self.header = header
            self.loader = header.loader
        }

        var body: some View {
            VStack(alignment: .leading, spacing: 10) {
                topRow
                if loader.daemonPhase == .live {
                    RamsReadout(
                        tokens: Fmt.number(loader.todayTokens),
                        cost: header.estimatedCostText,
                        detail: [footLine?.detail, footLine?.warning].compactMap { $0 }.joined(separator: " · "),
                        billingWindow: loader.statbarSignals?.billingWindow,
                        isVisible: header.isVisible
                    )
                } else {
                    slab
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
        }

        /// Clean, uncluttered Braun header row: wordmark + pip, wallet toggle, crisp lamp.
        private var topRow: some View {
            HStack(spacing: 8) {
                HStack(spacing: 6) {
                    RoundedRectangle(cornerRadius: 1)
                        .fill(RamsDialMath.signalOrange)
                        .frame(width: 14, height: 4)
                    Text("TOKMETER")
                        .font(.system(size: 11.5, weight: .bold))
                        .tracking(1.6)
                        .foregroundColor(ink)
                        .accessibilityAddTraits(.isHeader)
                }
                Spacer(minLength: 4)
                header.cacheWalletToggle
                lamp
            }
            .frame(minHeight: 22)
        }

        private var lamp: some View {
            let (on, word): (Bool, String) = {
                switch loader.daemonPhase {
                case .warming: return (false, "Starting")
                case .offline: return (false, "Offline")
                case .needsNode: return (false, "Needs Node")
                case .live:
                    if loader.lastError != nil && loader.hasFreshData { return (false, "Stale") }
                    if let live = loader.liveSession {
                        return (true, Fmt.projectBasename(live.project))
                    }
                    return (true, "Live")
                }
            }()
            return HStack(spacing: 5) {
                Circle()
                    .fill(on ? live : unlit)
                    .overlay(Circle().strokeBorder(ink.opacity(0.25), lineWidth: 0.5))
                    .frame(width: 7.5, height: 7.5)
                legendText(word, color: on ? ink : muted)
                    .truncationMode(.middle)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Status: \(word)")
        }

        private var slab: some View {
            VStack(alignment: .leading, spacing: 6) {
                switch loader.daemonPhase {
                case .warming:
                    legendText("Today · tokens", color: legend)
                    Text("– – –")
                        .font(mono(34))
                        .foregroundColor(legend.opacity(0.6))
                    Text("Reading usage…")
                        .font(mono(10.5))
                        .foregroundColor(legend)
                case .offline, .needsNode:
                    Text(loader.daemonPhase == .needsNode ? "Node.js required" : "Usage service offline")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundColor(face)
                    Text(loader.daemonPhase == .needsNode
                        ? "Install Node 22+ to run the local service."
                        : "No live numbers. Press ▶ Start below.")
                        .font(mono(10.5))
                        .foregroundColor(legend)
                case .live:
                    EmptyView()
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 10)
                    .fill(ink)
            )
            .accessibilityElement(children: .combine)
        }

        private var footLine: (detail: String, warning: String?)? {
            let signals = loader.statbarSignals
            var parts: [String] = []
            var warning: String?
            if let basis = signals?.costBasisToday {
                if basis.unavailableRecords > 0 {
                    warning = "cost unavailable"
                }
                if basis.reportedRecords > 0 {
                    parts.append("tool \(Fmt.money(basis.reportedCost))")
                } else if basis.estimatedRecords + basis.reportedRecords == 0 && warning == nil {
                    parts.append("no usage today")
                }
            } else {
                parts.append(loader.todayCost > 0
                    ? "pending · \(Fmt.money(loader.todayCost))"
                    : "estimate pending")
            }
            if let burn = signals?.burnRate, burn.recordsInWindow > 0 {
                parts.append("burn \(Fmt.costPerHour(burn.costPerHour))")
            }
            let detail = parts.joined(separator: " · ")
            if detail.isEmpty && warning == nil { return nil }
            return (detail, warning)
        }
    }

    // MARK: - Signals

    struct Signals: View {
        let items: [SignalsRibbon.Item]
        let theme: AppTheme

        var body: some View {
            let block = items.first { $0.id == "block" }
            let rest = items.filter { $0.id != "block" }
            HStack(alignment: .center, spacing: 16) {
                if let block {
                    BlockDial(item: block)
                        .frame(width: 92, height: 92)
                }
                LazyVGrid(columns: [GridItem(.flexible(), alignment: .leading),
                                    GridItem(.flexible(), alignment: .leading)],
                          alignment: .leading, spacing: 10) {
                    ForEach(rest) { item in
                        reading(item)
                    }
                }
            }
            .padding(.vertical, 2)
        }

        private func reading(_ item: SignalsRibbon.Item) -> some View {
            VStack(alignment: .leading, spacing: 1) {
                legendText(item.label)
                Text(item.value)
                    .font(mono(18))
                    .foregroundColor(item.alert ?? ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    .contentTransition(.numericText())
                if let sub = item.sub {
                    Text(sub)
                        .font(mono(10))
                        .foregroundColor(muted)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                }
            }
            .help(item.help)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(item.label): \(item.value)\(item.sub.map { ", " + $0 } ?? "")")
        }
    }

    struct BlockDial: View {
        let item: SignalsRibbon.Item

        private var elapsed: Double { max(0, min(1, item.elapsed ?? 0)) }

        var body: some View {
            let hand = item.alert ?? yellowDeep
            ZStack {
                Circle().fill(ink)
                Circle().fill(face).padding(5)
                Circle()
                    .trim(from: 0, to: elapsed)
                    .stroke(hand.opacity(0.90), style: StrokeStyle(lineWidth: 2.5, lineCap: .butt))
                    .rotationEffect(.degrees(-90))
                    .padding(8)
                ForEach([0, 1, 2, 3, 4, 5, 7, 8, 9, 10, 11], id: \.self) { i in
                    Rectangle()
                        .fill(ink)
                        .frame(width: i % 3 == 0 ? 1.6 : 0.8, height: i % 3 == 0 ? 7 : 4)
                        .offset(y: -32)
                        .rotationEffect(.degrees(Double(i) * 30))
                }
                Capsule()
                    .fill(hand)
                    .frame(width: 2.4, height: 34)
                    .offset(y: -15)
                    .rotationEffect(.degrees(elapsed * 360))
                Circle().fill(hand).frame(width: 7, height: 7)
                VStack(spacing: 0) {
                    Text(item.value)
                        .font(mono(10.5, .medium))
                        .foregroundColor(ink)
                    Text("LEFT")
                        .font(.system(size: 6.5, weight: .semibold))
                        .tracking(0.6)
                        .foregroundColor(muted)
                }
                .offset(y: 19)
            }
            .help(item.help)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Billing block: \(item.value) left, \(Int((elapsed * 100).rounded())) percent elapsed")
        }
    }

    // MARK: - Ledger

    struct Ledger: View {
        let rows: [LedgerRowData]
        let theme: AppTheme
        var isVisible: Bool = true

        var body: some View {
            VStack(alignment: .leading, spacing: 0) {
                legendText("All time")
                    .padding(.bottom, 2)
                ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                    line(row)
                    if index < rows.count - 1 { hairline }
                }
            }
        }

        private func line(_ row: LedgerRowData) -> some View {
            HStack(alignment: .center, spacing: 10) {
                VStack(alignment: .leading, spacing: 0) {
                    Text(row.name)
                        .font(.system(size: 13))
                        .foregroundColor(ink)
                    if row.note != "all time" {
                        Text(row.note)
                            .font(.system(size: 9.5))
                            .foregroundColor(muted)
                    }
                }
                Spacer(minLength: 6)
                if !row.spark.isEmpty {
                    DotSpark(values: row.spark)
                        .modifier(SparklineUsageHover(days: row.sparkDays, theme: theme))
                }
                if row.isWarming {
                    ShimmerBar(width: 52, height: 14, breathToggle: isVisible)
                } else {
                    Text(row.value)
                        .font(mono(15))
                        .foregroundColor(row.alert ?? ink)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .contentTransition(.numericText())
                        .frame(width: 72, alignment: .trailing)
                }
                trend(row)
                    .frame(width: 54, alignment: .trailing)
            }
            .padding(.vertical, 6)
        }

        @ViewBuilder
        private func trend(_ row: LedgerRowData) -> some View {
            if let t = row.trend, !row.isWarming {
                let up = t.percent >= 0
                Text("\(up ? "▲" : "▼")\(String(format: "%.1f", abs(t.percent)))%")
                    .font(mono(10.5))
                    .foregroundColor(t.metric == .cost && up ? theme.statusWarning : muted)
                    .lineLimit(1)
                    .help(t.description)
                    .accessibilityLabel(t.description)
            } else {
                Text("—").font(mono(10.5)).foregroundColor(muted).accessibilityHidden(true)
            }
        }
    }

    struct DotSpark: View {
        let values: [Double]

        var body: some View {
            let recent = Array(values.suffix(7))
            let maxV = max(recent.max() ?? 0, 0.0001)
            let padded = Array(repeating: 0.0, count: 7 - recent.count) + recent
            HStack(alignment: .bottom, spacing: 2.5) {
                ForEach(Array(padded.enumerated()), id: \.offset) { _, v in
                    let lit = v <= 0 ? 0 : max(1, Int((v / maxV * 4).rounded()))
                    VStack(spacing: 2) {
                        ForEach(0..<4, id: \.self) { row in
                            Circle()
                                .fill(3 - row < lit ? ink : unlit)
                                .frame(width: 3.2, height: 3.2)
                        }
                    }
                }
            }
            .frame(width: 7 * 3.2 + 6 * 2.5, alignment: .trailing)
            .accessibilityHidden(true)
        }
    }

    // MARK: - Keys and the week

    struct RoundKey: View {
        let label: String
        let pressed: Bool
        let action: () -> Void

        var body: some View {
            Button(action: action) {
                Text(label)
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundColor(pressed ? face : ink)
                    .lineLimit(1)
                    .fixedSize()
                    .frame(width: 34, height: 34)
                    .background(
                        Circle()
                            .fill(pressed ? ink : face)
                            .shadow(color: .black.opacity(pressed ? 0 : 0.25), radius: 0, x: 0, y: pressed ? 0 : 1.5)
                    )
                    .overlay(Circle().strokeBorder(ink.opacity(pressed ? 0 : 0.2), lineWidth: 0.5))
                    .offset(y: pressed ? 1 : 0)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(pressed ? .isSelected : [])
        }
    }

    struct WeekDots: View {
        let days: [DailyUsage]
        let theme: AppTheme
        @State private var hovered: String?

        private static let rows = 6
        private static var todayKey: String { LocalDay.todayKey() }

        var body: some View {
            let maxCost = max(days.map(\.cost).max() ?? 0, 0.0001)
            VStack(spacing: 6) {
                HStack(alignment: .bottom, spacing: 0) {
                    ForEach(Array(days.enumerated()), id: \.element.date) { _, day in
                        let isToday = day.date == Self.todayKey
                        let lit = day.cost <= 0 ? 0 : max(1, Int((day.cost / maxCost * Double(Self.rows)).rounded()))
                        VStack(spacing: 3.5) {
                            Text(day.cost >= 1000 ? Fmt.cost(day.cost) : Fmt.money(day.cost))
                                .font(mono(9, isToday ? .semibold : .regular))
                                .foregroundColor(isToday ? ink : muted)
                                .lineLimit(1)
                                .minimumScaleFactor(0.75)
                            ForEach(0..<Self.rows, id: \.self) { row in
                                let litDot = Self.rows - 1 - row < lit
                                Circle()
                                    .fill(litDot ? (isToday ? yellowDeep : ink) : unlit)
                                    .overlay(
                                        Circle().strokeBorder(
                                            litDot && isToday ? ink.opacity(0.45) : Color.clear,
                                            lineWidth: 0.6
                                        )
                                    )
                                    .frame(width: 7, height: 7)
                            }
                            Text(weekday(day.date))
                                .font(mono(9, isToday ? .semibold : .regular))
                                .foregroundColor(isToday ? ink : muted)
                                .padding(.top, 2)
                        }
                        .frame(maxWidth: .infinity)
                        .contentShape(Rectangle())
                        .onHover { inside in hovered = inside ? day.date : (hovered == day.date ? nil : hovered) }
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel("\(LocalDay.pretty(day.date))\(isToday ? ", today so far" : ""): \(Fmt.money(day.cost)), \(Fmt.number(day.tokens)) tokens")
                    }
                }
            }
            .overlay(alignment: .topLeading) {
                if let day = days.first(where: { $0.date == hovered }) {
                    DailyUsageTooltip(day: day, theme: theme)
                        .offset(y: -34)
                        .allowsHitTesting(false)
                }
            }
        }

        private func weekday(_ date: String) -> String {
            let f = DateFormatter()
            f.locale = Locale(identifier: "en_US_POSIX")
            f.dateFormat = "yyyy-MM-dd"
            guard let d = f.date(from: date) else { return String(date.suffix(2)) }
            f.dateFormat = "EEE"
            return f.string(from: d)
        }
    }

    // MARK: - Rows

    struct SectionHead: View {
        let label: String
        let count: Int
        let theme: AppTheme

        var body: some View {
            HStack(spacing: 6) {
                legendText(label)
                if count > 0 {
                    Text("\(count)")
                        .font(mono(9.5, .medium))
                        .foregroundColor(muted)
                }
                Spacer()
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
        }
    }

    struct ModelRow: View {
        let row: ModelRowData
        let theme: AppTheme

        private var lit: Double {
            guard row.share > 0 else { return 0 }
            return max(0.5, row.share * 10)
        }

        var body: some View {
            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 0) {
                        Text(row.name)
                            .font(.system(size: 13))
                            .foregroundColor(ink)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        if let provider = row.provider {
                            Text(provider)
                                .font(.system(size: 9.5))
                                .foregroundColor(muted)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 6)
                    HStack(spacing: 2.5) {
                        ForEach(0..<10, id: \.self) { i in
                            let fill = max(0, min(1, lit - Double(i)))
                            Circle()
                                .fill(unlit)
                                .overlay(Circle().fill(row.activityOnly ? muted : ink).opacity(fill))
                                .frame(width: 4, height: 4)
                        }
                    }
                    .help(row.help)
                    .accessibilityHidden(true)
                    Text(row.activityOnly ? (Fmt.isFreeModel(row.model.model) ? "free" : "n/a") : Fmt.money(row.model.cost))
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                        .font(mono(14))
                        .foregroundColor(row.activityOnly ? muted : ink)
                        .frame(width: 64, alignment: .trailing)
                }
                .padding(.vertical, 6)
                hairline
            }
            .help(row.help)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(row.name): \(row.activityOnly ? (Fmt.isFreeModel(row.model.model) ? "free" : "cost unavailable") : Fmt.money(row.model.cost))")
        }
    }

    struct ProjectRow: View {
        let project: ProjectData
        let theme: AppTheme
        var showDivider: Bool = true
        var canExpand: Bool = false
        var expanded: Bool = false

        var body: some View {
            VStack(spacing: 0) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(Fmt.projectBasename(project.project))
                        .font(.system(size: 13))
                        .foregroundColor(ink)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .help(project.project)
                    Spacer(minLength: 6)
                    Text("\(Fmt.number(project.totalTokens)) tok")
                        .font(mono(10))
                        .foregroundColor(muted)
                        .lineLimit(1)
                        .fixedSize()
                    Text(Fmt.money(project.totalCost))
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                        .font(mono(14))
                        .foregroundColor(ink)
                        .fixedSize()
                    if canExpand {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 8.5, weight: .semibold))
                            .foregroundColor(muted)
                    }
                }
                if showDivider {
                    hairline.padding(.top, 6)
                }
            }
            .accessibilityElement(children: .combine)
        }
    }

    struct ProjectDivider: View {
        var body: some View { RamsSkin.hairline.padding(.top, 2) }
    }

    struct Card: View {
        let role: Color
        var body: some View { RamsFace() }
    }
}

// MARK: - Living Braun Clock, Bezel Arc, Faces & Hub MachineHeader

struct RamsFace: View {
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        shape.fill(LinearGradient(colors: [Metal.rgb(0xFEFDF8), Metal.rgb(0xEBEBE5)], startPoint: .top, endPoint: .bottom))
            .overlay(shape.strokeBorder(.white.opacity(0.89)))
            .shadow(color: .black.opacity(0.14), radius: 1, y: 1)
    }
}

struct RamsReadout: View {
    @ObservedObject var clock: DayClock = .shared
    let tokens: String
    let cost: String
    let detail: String
    var billingWindow: BillingWindow? = nil
    var isVisible: Bool = true

    var body: some View {
        HStack(spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                Text("TOKENS TODAY")
                    .font(.system(size: 9.5, weight: .semibold))
                    .tracking(1.4)
                    .foregroundStyle(RamsSkin.muted)
                Text(tokens)
                    .font(.system(size: 34, weight: .semibold, design: .monospaced))
                    .tracking(-1.0)
                    .foregroundStyle(RamsSkin.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.65)
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(cost)
                        .font(.system(size: 21, weight: .semibold, design: .monospaced))
                        .foregroundStyle(RamsSkin.costInk)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                    Text("Est. API cost today")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(RamsSkin.muted)
                        .lineLimit(1)
                }
                if !detail.isEmpty {
                    Text(detail)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(RamsSkin.muted)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            StationClock(
                clock: clock,
                billingWindow: billingWindow,
                isVisible: isVisible
            )
            .frame(width: 96, height: 96)
        }
        .padding(14)
        .background(RamsFace())
    }
}

/// Braun-style analog station clock with automatic sunset/sunrise face polarity
/// flip (`bone-white` day vs `matte-charcoal` night) and a thin outer 5h billing
/// window chronograph arc (`#D94E1F`), paused cleanly when off-screen.
struct StationClock: View {
    @ObservedObject var clock: DayClock = .shared
    var billingWindow: BillingWindow? = nil
    var isVisible: Bool = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let running = isVisible && !reduceMotion && clock.previewMinute == nil
        let isNight = RamsDialMath.isNightFace(solarDay: clock.solar, date: clock.instant)
        let bezelFraction = RamsDialMath.billingBezelFraction(billingWindow)

        TimelineView(.animation(minimumInterval: 1, paused: !running)) { context in
            let second = running ? Calendar.autoupdatingCurrent.component(.second, from: context.date) : 0
            let minute = CGFloat(clock.minute)

            Canvas { ctx, s in
                let scale = min(s.width, s.height) / 120
                guard scale > 0 else { return }
                ctx.translateBy(x: s.width / 2, y: s.height / 2)
                ctx.scaleBy(x: scale, y: scale)

                func disk(_ radius: CGFloat) -> Path {
                    Path(ellipseIn: CGRect(x: -radius, y: -radius, width: radius * 2, height: radius * 2))
                }

                let orange = RamsDialMath.signalOrange
                let bezelTrack = Metal.rgb(0x212220)
                let faceColor = isNight ? RamsSkin.nightFace : Metal.rgb(0xFCFAF3)
                let fg = isNight ? RamsSkin.nightInk : Metal.rgb(0x212220)

                // Brushed outer metallic bezel
                ctx.fill(
                    disk(60),
                    with: .linearGradient(
                        Gradient(colors: [.white, Metal.rgb(0xABA99F)]),
                        startPoint: CGPoint(x: 0, y: -60),
                        endPoint: CGPoint(x: 0, y: 60)
                    )
                )
                // Recessed chronograph track
                ctx.fill(disk(56), with: .color(bezelTrack))
                // Dial face (flips at local sunset/sunrise)
                ctx.fill(disk(52.5), with: .color(faceColor))

                // Thin 5-hour billing window chronograph arc along outer bezel track
                if let frac = bezelFraction, frac > 0 {
                    var arc = Path()
                    arc.addArc(
                        center: .zero,
                        radius: 54.2,
                        startAngle: .degrees(-90),
                        endAngle: .degrees(-90 + 360 * frac),
                        clockwise: false
                    )
                    ctx.stroke(
                        arc,
                        with: .color(RamsDialMath.bezelColor(elapsedFraction: frac)),
                        style: StrokeStyle(lineWidth: 2.3, lineCap: .round)
                    )
                }

                // 60 minute / hour indices
                for i in 0..<60 {
                    var tick = ctx
                    tick.rotate(by: .degrees(Double(i) * 6))
                    let full = i % 5 == 0
                    let a: CGFloat = full ? 2.4 : 0.9
                    tick.fill(
                        Path(CGRect(x: -a / 2, y: -48.5, width: a, height: full ? 7.5 : 3.0)),
                        with: .color(fg.opacity(full ? 1.0 : 0.72))
                    )
                }

                func hand(_ angle: CGFloat, _ length: CGFloat, _ width: CGFloat, _ color: Color, tail: CGFloat) {
                    var arm = ctx
                    arm.rotate(by: .degrees(angle))
                    arm.fill(
                        Path(roundedRect: CGRect(x: -width / 2, y: -length, width: width, height: length + tail), cornerRadius: width / 3),
                        with: .color(color)
                    )
                }

                hand(minute * 0.5, 29, 5.2, fg, tail: 6)
                hand(minute * 6, 42, 3.6, fg, tail: 8)
                hand(CGFloat(second) * 6, 45, 1.4, orange, tail: 13)
                ctx.fill(disk(4.8), with: .color(orange))
                ctx.fill(disk(1.5), with: .color(bezelTrack))
            }
        }
        .aspectRatio(1, contentMode: .fit)
        .shadow(color: .black.opacity(0.22), radius: 3, x: 0, y: 2)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Clock, \(clock.time)\(isNight ? ", night face" : ", day face")\(bezelFraction.map { ", 5h window \(Int(($0 * 100).rounded()))% elapsed" } ?? "")")
    }
}

struct Perforations: View {
    var body: some View {
        Canvas { ctx, s in
            for y in stride(from: CGFloat(3), to: s.height - 1, by: 6) {
                for x in stride(from: CGFloat(3), to: s.width - 1, by: 6) {
                    let hole = CGRect(x: x - 1.35, y: y - 1.35, width: 2.7, height: 2.7)
                    ctx.fill(Path(ellipseIn: hole.offsetBy(dx: 0, dy: 1)), with: .color(.white))
                    ctx.fill(Path(ellipseIn: hole), with: .color(.black.opacity(0.7)))
                }
            }
        }
        .accessibilityHidden(true)
    }
}

/// Hub Overview instrument header shared by `.deck` and `.rams`.
struct MachineHeader: View {
    @ObservedObject var clock: DayClock = .shared
    let theme: AppTheme
    let title: String
    let subtitle: String
    let dateline: String?
    var isVisible: Bool = true
    var liveSession: LiveSession? = nil
    var burnRate: BurnRate? = nil
    var billingWindow: BillingWindow? = nil

    private var isDeck: Bool { theme == .deck }

    var body: some View {
        HStack(spacing: 17) {
            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 7) {
                    if isDeck {
                        Circle()
                            .fill(DeckSkin.lampRed)
                            .frame(width: 6, height: 6)
                            .shadow(color: DeckSkin.lampRed, radius: 4)
                        Text("DECK   /   02").tracking(2.2)
                    } else {
                        Rectangle()
                            .fill(RamsDialMath.signalOrange)
                            .frame(width: 21, height: 6)
                        Text("RAMS   01").tracking(1.7)
                    }
                }
                .font(.system(size: 10, weight: .bold, design: .monospaced))
                .foregroundStyle(isDeck ? DeckSkin.cyan : RamsSkin.ink)

                Text(title)
                    .font(.system(size: isDeck ? 29 : 33, weight: isDeck ? .semibold : .bold, design: .default))
                    .tracking(isDeck ? 0.5 : -1.0)
                    .foregroundStyle(isDeck ? DeckSkin.face : RamsSkin.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.65)

                Text(subtitle)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(isDeck ? DeckSkin.face.opacity(0.86) : RamsSkin.muted)
                    .lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)

                if let date = dateline {
                    Text(date.uppercased())
                        .font(.system(size: 9, weight: .medium, design: .monospaced))
                        .foregroundStyle(isDeck ? DeckSkin.legend : RamsSkin.muted)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if isDeck {
                TapeMechanism(
                    compact: false,
                    isVisible: isVisible,
                    liveSession: liveSession,
                    burnRate: burnRate,
                    billingWindow: billingWindow,
                    clock: clock
                )
                .frame(width: 360)
            } else {
                HStack(spacing: 22) {
                    Perforations().frame(width: 110, height: 73)
                    StationClock(
                        clock: clock,
                        billingWindow: billingWindow,
                        isVisible: isVisible
                    )
                    .frame(width: 118, height: 118)
                }
            }
        }
        .padding(.leading, isDeck ? 24 : 20)
        .padding(.trailing, isDeck ? 19 : 21)
        .padding(.vertical, isDeck ? 12 : 14)
        .background {
            if isDeck {
                DeckCase(clock: clock)
            } else {
                RamsFace()
            }
        }
    }
}
