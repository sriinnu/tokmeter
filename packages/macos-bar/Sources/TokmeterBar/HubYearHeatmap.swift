// HubYearHeatmap.swift — GitHub-style 365-day activity grid for the Hub.
//
// Columns = weeks, rows = days-of-week (Mon..Sun). Color intensity maps to
// the selected usage measure on a log scale so a single big day doesn't wash the rest of
// the year into the lowest bucket. Only the hovered cell animates after
// initial render — 365 cells animating in unison would be GPU-loud.

import SwiftUI

/// 52- or 53-week grid: columns = weeks, rows = days-of-week (Mon..Sun).
/// One row of month-letter labels above the grid for orientation. The grid
/// stops at "today" so future cells aren't drawn empty.
///
/// Color encoding: log10(amount + 1) normalized against the 95th percentile,
/// so a single outlier day doesn't crush the rest of the year into the
/// lowest bucket. Empty days (no records) render as a muted background tint
/// instead of pure black — keeps the grid visually continuous even on weeks
/// off.
struct YearHeatmap: View {
    let daily: [DailyUsage]
    let theme: AppTheme
    let metric: HubActivityMetric
    let unavailableDates: Set<String>
    @Binding var selectedDay: String?

    @FocusState private var gridFocused: Bool
    @State private var hovered: String?
    @State private var showDailyValues = false
    /// Cached grid + month-label keyed by `gridDateKey` (today's start-of-day
    /// string). 365 × 2 `Calendar.date(byAdding:)` calls used to fire every
    /// time the parent's 30s data poll re-rendered. Now: built once on
    /// appear, rebuilt only when the date rolls over.
    @State private var gridCache: [[Date?]] = []
    @State private var gridDateKey: String = ""

    private var c: ThemeColors { theme.colors }
    private var bg: BackgroundMode { theme.backgroundMode }

    private var dailyByDate: [String: DailyUsage] {
        Dictionary(daily.map { ($0.date, $0) }, uniquingKeysWith: { _, last in last })
    }

    /// Clip the scale at the 95th percentile so one spike doesn't flatten the year.
    private func logCeiling(_ rows: [DailyUsage]) -> Double {
        let sorted = rows.map { log10(max(0, metric.amount($0)) + 1) }.filter { $0 > 0 }.sorted()
        guard !sorted.isEmpty else { return 1 }
        let index = min(sorted.count - 1, Int(Double(sorted.count) * 0.95))
        return max(0.01, sorted[index])
    }

    static func firstDay(today: Date) -> Date {
        Calendar(identifier: .gregorian).date(byAdding: .day, value: -364, to: today) ?? today
    }

    /// Monday-aligned grid with exactly 365 days and blank padding cells.
    private static func buildGrid(today: Date) -> [[Date?]] {
        let calendar = Calendar(identifier: .gregorian)
        let first = firstDay(today: today)
        let mondayOffset = (calendar.component(.weekday, from: first) + 5) % 7
        var cursor = calendar.date(byAdding: .day, value: -mondayOffset, to: first) ?? first
        var columns: [[Date?]] = []
        while cursor <= today {
            var column: [Date?] = []
            for _ in 0..<7 {
                column.append(cursor < first || cursor > today ? nil : cursor)
                guard let next = calendar.date(byAdding: .day, value: 1, to: cursor) else {
                    return columns
                }
                cursor = next
            }
            columns.append(column)
        }
        return columns
    }

    private var grid: [[Date?]] { gridCache }

    private static let cellGap: CGFloat = 2
    private static let labelRow: CGFloat = 12
    private static let vspacing: CGFloat = 4
    /// Ceiling on cell size so an ultra-wide/fullscreen window doesn't blow the
    /// squares up huge (and make the whole grid absurdly tall). Above this the
    /// grid stops growing and centers, keeping it tidy.
    private static let maxCell: CGFloat = 22

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            heatmap
            if !unavailableDates.isEmpty {
                Text("Outlined days lack a saved breakdown for these filters.")
                    .font(.system(size: 10, design: theme.fonts.bodyDesign))
                    .foregroundStyle(bg.secondaryTextColor)
            }
            HeatmapDailyValues(daily: recordedDays, theme: theme, isExpanded: $showDailyValues) { day in
                selectedDay = day
            }
        }
    }

    private var recordedDays: [DailyUsage] {
        let visibleDates = Set(grid.flatMap { $0 }.compactMap { $0 }.map(dateKey))
        return daily.filter { visibleDates.contains($0.date) }.sorted { $0.date > $1.date }
    }

    private var heatmap: some View {
        let rows = dailyByDate
        let ceiling = logCeiling(recordedDays)
        // SELF-SIZING grid: each of the 7-tall columns is an equal-width slot
        // (maxWidth: .infinity) and each cell is square via aspectRatio, so the
        // grid reports its true height to the parent with NO GeometryReader and
        // NO height feedback loop — it can never overflow into the card below
        // (the bug the fixed-height and preference approaches both hit). The
        // grid fills the width up to maxCell, then centers.
        return VStack(alignment: .center, spacing: Self.vspacing) {
            monthLabels(gap: Self.cellGap)
            HStack(spacing: Self.cellGap) {
                ForEach(Array(grid.enumerated()), id: \.offset) { _, column in
                    VStack(spacing: Self.cellGap) {
                        ForEach(Array(column.enumerated()), id: \.offset) { _, date in
                            cell(for: date, rows: rows, ceiling: ceiling)
                        }
                    }
                    .frame(maxWidth: .infinity)
                }
            }
        }
        .frame(maxWidth: Self.maxCell * 53 + Self.cellGap * 52)  // cap + center on ultra-wide
        .frame(maxWidth: .infinity, alignment: .center)
        // Instant floating tooltip for the hovered day — snappier than the
        // native .help() (kept for accessibility). Anchored top-right.
        .overlay(alignment: .topTrailing) {
            if let key = hovered, let d = rows[key] {
                HeatmapCellTooltip(day: d, theme: theme)
                    .padding(.top, 2)
                    .transition(.opacity.combined(with: .scale(scale: 0.92, anchor: .topTrailing)))
                    .allowsHitTesting(false)
            }
        }
        .animation(.spring(response: 0.25, dampingFraction: 0.75), value: hovered)
        .focusable()
        .focused($gridFocused)
        .accessibilityLabel("Activity heatmap")
        .accessibilityHint("Use the arrow keys to select a day.")
        .onMoveCommand(perform: moveSelection)
        .onAppear(perform: rebuildGridIfStale)
        // Cheap guard against day rollover while popover is open: check on
        // every redraw whether today changed, only rebuild if so.
        .onChange(of: LocalDay.todayKey()) { _, _ in rebuildGridIfStale() }
    }

    private func rebuildGridIfStale() {
        let today = Calendar(identifier: .gregorian).startOfDay(for: Date())
        let key = dateKey(today)
        if key != gridDateKey {
            gridCache = Self.buildGrid(today: today)
            gridDateKey = key
        }
    }

    private func moveSelection(_ direction: MoveCommandDirection) {
        let dates = grid.flatMap { $0 }.compactMap { $0 }.map(dateKey)
        guard let last = dates.last else { return }
        guard let selectedDay, let index = dates.firstIndex(of: selectedDay) else {
            selectedDay = last
            return
        }
        let offset: Int
        switch direction {
        case .up: offset = -1
        case .down: offset = 1
        case .left: offset = -7
        case .right: offset = 7
        @unknown default: return
        }
        let next = index + offset
        if dates.indices.contains(next) { self.selectedDay = dates[next] }
    }

    @ViewBuilder
    private func cell(for date: Date?, rows: [String: DailyUsage], ceiling: Double) -> some View {
        if let date {
            let key = dateKey(date)
            let day = rows[key]
            let unavailable = unavailableDates.contains(key)
            let intensity = colorIntensity(day.map(metric.amount) ?? 0, ceiling: ceiling)
            let isSelected = selectedDay == key
            let isHovered = hovered == key
            let fill = theme == .paper ? Broadsheet.ink : c.accent
            let shape = RoundedRectangle(cornerRadius: theme == .paper ? 0 : 3)
            let label = tooltipText(key: key, day: day, unavailable: unavailable)
            shape
                .fill(intensity > 0 ? fill.opacity(intensity) : bg.secondaryTextColor.opacity(0.08))
                .overlay {
                    if isSelected || unavailable {
                        shape.strokeBorder(
                            isSelected ? bg.primaryTextColor : bg.secondaryTextColor.opacity(0.65),
                            lineWidth: isSelected ? 2 : 1
                        )
                    }
                }
                .aspectRatio(1, contentMode: .fit)
                .scaleEffect(isHovered ? 1.15 : 1.0)
                .animation(.spring(response: 0.28, dampingFraction: 0.65), value: isHovered)
                .onHover { entered in
                    hovered = entered ? key : (hovered == key ? nil : hovered)
                }
                .onTapGesture {
                    selectedDay = key
                    gridFocused = true
                }
                .help(label)
                .accessibilityLabel(label)
                .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
                .accessibilityAction { selectedDay = key }
        } else {
            Color.clear.aspectRatio(1, contentMode: .fit)
        }
    }

    private func monthLabels(gap: CGFloat) -> some View {
        let calendar = Calendar(identifier: .gregorian)
        let formatter: DateFormatter = {
            let f = DateFormatter()
            f.dateFormat = "MMM"
            return f
        }()
        var lastMonth = -1
        var labels: [(col: Int, text: String)] = []
        for (i, column) in grid.enumerated() {
            guard let first = column.first(where: { $0 != nil }) ?? nil else { continue }
            let m = calendar.component(.month, from: first)
            if m != lastMonth {
                labels.append((col: i, text: formatter.string(from: first)))
                lastMonth = m
            }
        }
        return HStack(spacing: gap) {
            ForEach(0..<grid.count, id: \.self) { i in
                Text(labels.first(where: { $0.col == i })?.text ?? "")
                    .font(.system(size: 8, design: theme.fonts.labelDesign))
                    .foregroundColor(bg.secondaryTextColor)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(height: Self.labelRow)
    }

    private func dateKey(_ d: Date) -> String {
        let calendar = Calendar(identifier: .gregorian)
        let y = calendar.component(.year, from: d)
        let m = calendar.component(.month, from: d)
        let day = calendar.component(.day, from: d)
        return String(format: "%04d-%02d-%02d", y, m, day)
    }

    private func colorIntensity(_ amount: Double, ceiling: Double) -> Double {
        guard amount > 0 else { return 0 }
        return 0.15 + min(1, log10(amount + 1) / ceiling) * 0.85
    }

    private func tooltipText(key: String, day: DailyUsage?, unavailable: Bool) -> String {
        let date = LocalDay.pretty(key)
        if unavailable { return "\(date) — filtered usage unavailable" }
        guard let day else { return "\(date) — no recorded usage" }
        return "\(date) — \(day.tokens.formatted()) tokens · \(Fmt.money(day.cost)) estimated API cost"
    }
}

/// A native table provides keyboard row navigation and accessible column values
/// without turning every painted heatmap square into a separate Tab stop.
struct HeatmapDailyValues: View {
    let daily: [DailyUsage]
    let theme: AppTheme
    @Binding var isExpanded: Bool
    var onSelect: ((String) -> Void)? = nil
    @State private var selection: DailyUsage.ID?

    var body: some View {
        DisclosureGroup(isExpanded: $isExpanded) {
            VStack(alignment: .leading, spacing: 8) {
                Text("Recorded days only, newest first. Missing dates are not treated as zero usage.")
                    .font(.system(size: 10, design: theme.fonts.bodyDesign))
                    .foregroundStyle(theme.backgroundMode.secondaryTextColor)
                    .fixedSize(horizontal: false, vertical: true)
                if daily.isEmpty {
                    Text("No recorded days in this period.")
                        .foregroundStyle(theme.backgroundMode.secondaryTextColor)
                } else {
                    Table(daily, selection: $selection) {
                        TableColumn("Date") { day in
                            Text(day.date)
                        }
                        .width(min: 94, ideal: 110)
                        TableColumn("Cost") { day in
                            Text(String(format: "$%.2f", day.cost))
                        }
                        .width(min: 80, ideal: 100)
                        TableColumn("Tokens") { day in
                            Text(day.tokens.formatted())
                        }
                        .width(min: 100, ideal: 140)
                    }
                    .tableStyle(.inset)
                    .frame(height: min(220, CGFloat(daily.count) * 28 + 34))
                    .accessibilityLabel("Recorded daily usage")
                    .onChange(of: selection) { _, day in
                        if let day { onSelect?(day) }
                    }
                }
            }
            .font(.system(size: 11, design: theme.fonts.bodyDesign))
            .foregroundStyle(theme.backgroundMode.primaryTextColor)
            .padding(.top, 8)
        } label: {
            Text("Daily values · \(daily.count) recorded days")
                .font(.system(size: 11, weight: .medium, design: theme.fonts.labelDesign))
                .foregroundStyle(theme.backgroundMode.primaryTextColor)
        }
        .tint(theme.colors.accent)
    }
}

/// Floating details card for the hovered heatmap day — date, cost, tokens.
/// Matches HubChartTooltip's glass style so the Hub reads as one system.
private struct HeatmapCellTooltip: View {
    let day: DailyUsage
    let theme: AppTheme

    private var c: ThemeColors { theme.colors }
    private var bg: BackgroundMode { theme.backgroundMode }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(prettyDate)
                .font(.system(size: 10, weight: .semibold, design: theme.fonts.labelDesign))
                .tracking(0.5)
                .foregroundColor(bg.secondaryTextColor)
            if day.cost <= 0 && day.tokens <= 0 {
                Text("no activity")
                    .font(.system(size: 11, design: theme.fonts.bodyDesign))
                    .foregroundColor(bg.secondaryTextColor)
            } else {
                row(label: "Cost", value: Fmt.money(day.cost))
                row(label: "Tokens", value: day.tokens.formatted())
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background {
            if theme == .paper {
                Rectangle().fill(Broadsheet.stock)
                    .overlay(Rectangle().strokeBorder(Broadsheet.ink, lineWidth: 1))
            } else {
                RoundedRectangle(cornerRadius: 8)
                    .fill(bg.surfaceColor)
                    .overlay(
                        RoundedRectangle(cornerRadius: 8)
                            .stroke(c.accent.opacity(0.35), lineWidth: 1)
                    )
                    .shadow(color: Color.black.opacity(bg.isLight ? 0.12 : 0.35), radius: 6, y: 2)
            }
        }
        .fixedSize()
        .allowsHitTesting(false)
    }

    @ViewBuilder
    private func row(label: String, value: String) -> some View {
        HStack(spacing: 10) {
            Text(label)
                .font(.system(size: 10, design: theme.fonts.bodyDesign))
                .foregroundColor(bg.secondaryTextColor)
            Spacer(minLength: 8)
            Text(value)
                .font(.system(size: 11, weight: .semibold, design: theme.fonts.valueDesign))
                .foregroundColor(bg.primaryTextColor)
        }
    }

    private var prettyDate: String { LocalDay.pretty(day.date) }
}

/// Legend strip showing the color gradient from "no spend" → "peak day".
struct HeatmapLegend: View {
    let theme: AppTheme

    private var c: ThemeColors { theme.colors }
    private var bg: BackgroundMode { theme.backgroundMode }

    var body: some View {
        HStack(spacing: 4) {
            Text("less")
                .font(.system(size: 9, design: theme.fonts.bodyDesign))
                .foregroundColor(bg.secondaryTextColor)
            ForEach([0.0, 0.25, 0.5, 0.75, 1.0], id: \.self) { intensity in
                RoundedRectangle(cornerRadius: theme == .paper ? 0 : 2)
                    .fill(intensity > 0
                        ? (theme == .paper ? Broadsheet.ink : c.accent).opacity(0.15 + intensity * 0.85)
                        : (theme == .paper ? Broadsheet.ink.opacity(0.06) : bg.secondaryTextColor.opacity(0.08)))
                    .frame(width: 10, height: 10)
            }
            Text("more")
                .font(.system(size: 9, design: theme.fonts.bodyDesign))
                .foregroundColor(bg.secondaryTextColor)
        }
    }
}
