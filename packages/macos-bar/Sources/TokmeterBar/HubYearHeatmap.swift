// HubYearHeatmap.swift — GitHub-style 365-day activity grid for the Hub.
//
// Columns = weeks, rows = days-of-week (Mon..Sun). Color intensity maps to
// the selected usage measure on a log scale so a single big day doesn't wash the rest of
// the year into the lowest bucket. Only the hovered cell animates after
// initial render — 365 cells animating in unison would be GPU-loud.

import AppKit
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
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Cached grid + month-label keyed by `gridDateKey` (today's start-of-day
    /// string). 365 × 2 `Calendar.date(byAdding:)` calls used to fire every
    /// time the parent's 30s data poll re-rendered. Now: built once on
    /// appear, rebuilt only when the date rolls over.
    private static let monthFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "MMM"
        return f
    }()

    private struct GridCell: Identifiable {
        let date: Date
        let key: String
        var id: String { key }
    }

    @State private var gridCache: [[GridCell?]] = []
    @State private var gridDateKey: String = ""

    private var c: ThemeColors { theme.colors }
    private var bg: BackgroundMode { theme.backgroundMode }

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
    private static func buildGrid(today: Date) -> [[GridCell?]] {
        let calendar = Calendar(identifier: .gregorian)
        let first = firstDay(today: today)
        let mondayOffset = (calendar.component(.weekday, from: first) + 5) % 7
        var cursor = calendar.date(byAdding: .day, value: -mondayOffset, to: first) ?? first
        var columns: [[GridCell?]] = []
        while cursor <= today {
            var column: [GridCell?] = []
            for _ in 0..<7 {
                if cursor < first || cursor > today {
                    column.append(nil)
                } else {
                    column.append(GridCell(date: cursor, key: formatDateKey(cursor, calendar: calendar)))
                }
                guard let next = calendar.date(byAdding: .day, value: 1, to: cursor) else {
                    return columns
                }
                cursor = next
            }
            columns.append(column)
        }
        return columns
    }

    private var grid: [[GridCell?]] { gridCache }

    private static let cellGap: CGFloat = 2
    private static let labelRow: CGFloat = 12
    private static let vspacing: CGFloat = 4
    /// Ceiling on cell size so an ultra-wide/fullscreen window doesn't blow the
    /// squares up huge (and make the whole grid absurdly tall). Above this the
    /// grid stops growing and centers, keeping it tidy.
    private static let maxCell: CGFloat = 22

    var body: some View {
        let visibleKeys = Set(grid.flatMap { $0 }.compactMap { $0?.key })
        let recorded = daily.filter { visibleKeys.contains($0.date) }.sorted { $0.date > $1.date }
        let rows = Dictionary(recorded.map { ($0.date, $0) }, uniquingKeysWith: { _, last in last })
        let ceiling = logCeiling(recorded)
        return VStack(alignment: .leading, spacing: 12) {
            heatmap(rows: rows, ceiling: ceiling)
            if !unavailableDates.isEmpty {
                Text("Outlined days lack a saved breakdown for these filters.")
                    .font(.system(size: 10, design: theme.fonts.bodyDesign))
                    .foregroundStyle(bg.secondaryTextColor)
            }
            HeatmapDailyValues(daily: recorded, theme: theme, isExpanded: $showDailyValues, selectedDay: $selectedDay)
        }
    }

    private func heatmap(rows: [String: DailyUsage], ceiling: Double) -> some View {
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
        .animation(reduceMotion ? nil : .spring(response: 0.25, dampingFraction: 0.75), value: hovered)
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
        let dates = grid.flatMap { $0 }.compactMap { $0?.key }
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
    private func cell(for entry: GridCell?, rows: [String: DailyUsage], ceiling: Double) -> some View {
        if let entry {
            let key = entry.key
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
                    if isSelected {
                        shape.strokeBorder(bg.primaryTextColor, lineWidth: 1.75)
                        shape.inset(by: 1.5).strokeBorder(bg.surfaceColor, lineWidth: 1.2)
                    } else if unavailable {
                        shape.strokeBorder(bg.secondaryTextColor.opacity(0.65), lineWidth: 1)
                    }
                }
                .aspectRatio(1, contentMode: .fit)
                .scaleEffect(isHovered && !reduceMotion ? 1.15 : 1.0)
                .animation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.65), value: isHovered)
                .onHover { entered in
                    hovered = entered ? key : (hovered == key ? nil : hovered)
                }
                .onTapGesture {
                    selectedDay = (selectedDay == key ? nil : key)
                    gridFocused = true
                }
                .help(label)
                .accessibilityLabel(label)
                .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
                .accessibilityAction { selectedDay = (selectedDay == key ? nil : key) }
        } else {
            Color.clear.aspectRatio(1, contentMode: .fit)
        }
    }

    private func monthLabels(gap: CGFloat) -> some View {
        let calendar = Calendar(identifier: .gregorian)
        var lastMonth = -1
        var labels: [Int: String] = [:]
        for (i, column) in grid.enumerated() {
            guard let first = column.compactMap({ $0?.date }).first else { continue }
            let m = calendar.component(.month, from: first)
            if m != lastMonth {
                labels[i] = Self.monthFormatter.string(from: first)
                lastMonth = m
            }
        }
        return HStack(spacing: gap) {
            ForEach(0..<grid.count, id: \.self) { i in
                Text(labels[i] ?? "")
                    .font(.system(size: 8, design: theme.fonts.labelDesign))
                    .foregroundColor(bg.secondaryTextColor)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(height: Self.labelRow)
    }

    private static func formatDateKey(_ d: Date, calendar: Calendar = Calendar(identifier: .gregorian)) -> String {
        let y = calendar.component(.year, from: d)
        let m = calendar.component(.month, from: d)
        let day = calendar.component(.day, from: d)
        return String(format: "%04d-%02d-%02d", y, m, day)
    }

    private func dateKey(_ d: Date) -> String {
        Self.formatDateKey(d)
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
    @Binding var selectedDay: String?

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
                    ThemedDailyValuesTable(daily: daily, theme: theme, selectedDay: $selectedDay)
                        .frame(height: min(220, CGFloat(daily.count) * 28 + 34))
                        .background(
                            RoundedRectangle(cornerRadius: theme == .paper || theme == .index ? 0 : 8)
                                .fill(theme.backgroundMode.surfaceColor)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: theme == .paper || theme == .index ? 0 : 8)
                                .strokeBorder(theme.backgroundMode.secondaryTextColor.opacity(0.22), lineWidth: 0.8)
                        )
                        .clipShape(RoundedRectangle(cornerRadius: theme == .paper || theme == .index ? 0 : 8))
                        .accessibilityLabel("Recorded daily usage")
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

/// Themed AppKit table that eliminates SwiftUI `Table(.inset)`'s hardcoded white
/// background while keeping native keyboard row navigation, recycling, right-aligned
/// monospaced numeric columns, and `Fmt.money` formatting across all themes.
private struct ThemedDailyValuesTable: NSViewRepresentable {
    let daily: [DailyUsage]
    let theme: AppTheme
    @Binding var selectedDay: String?

    func makeCoordinator() -> Coordinator {
        Coordinator(daily: daily, theme: theme, selectedDay: $selectedDay)
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scrollView = NSScrollView()
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = false
        scrollView.autohidesScrollers = true
        scrollView.drawsBackground = false
        scrollView.borderType = .noBorder

        let table = NSTableView()
        table.backgroundColor = .clear
        table.gridStyleMask = []
        table.rowHeight = 26
        table.intercellSpacing = NSSize(width: 8, height: 0)
        table.selectionHighlightStyle = .regular
        table.allowsMultipleSelection = false
        table.allowsEmptySelection = true
        table.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        table.usesAlternatingRowBackgroundColors = false
        table.focusRingType = .none
        table.headerView = ThemedTableHeaderView(theme: theme)
        table.setAccessibilityLabel("Recorded daily usage")

        let specs: [(id: String, title: String, minWidth: CGFloat, width: CGFloat, alignment: NSTextAlignment)] = [
            ("date", "Date", 94, 120, .left),
            ("cost", "Cost", 80, 120, .right),
            ("tokens", "Tokens", 100, 160, .right),
        ]
        for spec in specs {
            let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier(spec.id))
            column.title = spec.title
            column.minWidth = spec.minWidth
            column.width = spec.width
            column.resizingMask = .autoresizingMask
            let cell = ThemedTableHeaderCell(textCell: spec.title, theme: theme, alignment: spec.alignment)
            column.headerCell = cell
            table.addTableColumn(column)
        }

        table.delegate = context.coordinator
        table.dataSource = context.coordinator
        scrollView.documentView = table
        applyTheme(theme, to: scrollView, table: table)
        return scrollView
    }

    func updateNSView(_ scrollView: NSScrollView, context: Context) {
        guard let table = scrollView.documentView as? NSTableView else { return }
        let coordinator = context.coordinator
        let dataChanged = coordinator.daily != daily
        let themeChanged = coordinator.theme != theme

        coordinator.daily = daily
        coordinator.theme = theme
        coordinator.selectedDay = $selectedDay

        coordinator.isSyncingSelection = true
        defer { coordinator.isSyncingSelection = false }

        if themeChanged {
            applyTheme(theme, to: scrollView, table: table)
        }
        if dataChanged || themeChanged {
            table.reloadData()
        }

        if let selectedDay, let row = daily.firstIndex(where: { $0.date == selectedDay }) {
            if table.selectedRow != row {
                table.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
                table.scrollRowToVisible(row)
            }
        } else if table.selectedRow != -1 {
            table.deselectAll(nil)
        }
    }

    static func dismantleNSView(_ scrollView: NSScrollView, coordinator: Coordinator) {
        if let table = scrollView.documentView as? NSTableView {
            table.delegate = nil
            table.dataSource = nil
        }
    }

    private func applyTheme(_ theme: AppTheme, to scrollView: NSScrollView, table: NSTableView) {
        let appearance = NSAppearance(named: theme.backgroundMode.isLight ? .aqua : .darkAqua)
        scrollView.appearance = appearance
        table.appearance = appearance
        table.backgroundColor = .clear
        if let header = table.headerView as? ThemedTableHeaderView {
            header.theme = theme
            header.needsDisplay = true
        }
        for column in table.tableColumns {
            if let cell = column.headerCell as? ThemedTableHeaderCell {
                cell.theme = theme
            }
        }
        table.needsDisplay = true
    }

    final class Coordinator: NSObject, NSTableViewDataSource, NSTableViewDelegate {
        var daily: [DailyUsage]
        var theme: AppTheme
        var selectedDay: Binding<String?>
        var isSyncingSelection = false

        init(daily: [DailyUsage], theme: AppTheme, selectedDay: Binding<String?>) {
            self.daily = daily
            self.theme = theme
            self.selectedDay = selectedDay
        }

        func numberOfRows(in tableView: NSTableView) -> Int {
            daily.count
        }

        func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
            let id = NSUserInterfaceItemIdentifier("DailyRow")
            let rowView = (tableView.makeView(withIdentifier: id, owner: nil) as? ThemedTableRowView)
                ?? ThemedTableRowView()
            rowView.identifier = id
            rowView.theme = theme
            rowView.isLastRow = row == daily.count - 1
            return rowView
        }

        func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
            guard daily.indices.contains(row), let column = tableColumn else { return nil }
            let day = daily[row]
            let id = column.identifier
            let cell = (tableView.makeView(withIdentifier: id, owner: nil) as? NSTableCellView) ?? {
                let v = NSTableCellView()
                v.identifier = id
                let field = NSTextField(labelWithString: "")
                field.translatesAutoresizingMaskIntoConstraints = false
                field.lineBreakMode = .byTruncatingTail
                field.maximumNumberOfLines = 1
                v.addSubview(field)
                v.textField = field
                NSLayoutConstraint.activate([
                    field.leadingAnchor.constraint(equalTo: v.leadingAnchor, constant: 8),
                    field.trailingAnchor.constraint(equalTo: v.trailingAnchor, constant: -8),
                    field.centerYAnchor.constraint(equalTo: v.centerYAnchor),
                ])
                return v
            }()
            if let field = cell.textField {
                field.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: id.rawValue == "cost" ? .semibold : .regular)
                switch id.rawValue {
                case "date":
                    field.stringValue = day.date
                    field.alignment = .left
                    field.textColor = NSColor(theme.backgroundMode.primaryTextColor)
                case "cost":
                    field.stringValue = Fmt.money(day.cost)
                    field.alignment = .right
                    field.textColor = NSColor(theme.costInk)
                case "tokens":
                    field.stringValue = day.tokens.formatted()
                    field.alignment = .right
                    field.textColor = NSColor(theme.backgroundMode.primaryTextColor)
                default:
                    field.stringValue = ""
                }
            }
            return cell
        }

        func tableViewSelectionDidChange(_ notification: Notification) {
            guard !isSyncingSelection, let table = notification.object as? NSTableView else { return }
            let row = table.selectedRow
            let next = daily.indices.contains(row) ? daily[row].date : nil
            if selectedDay.wrappedValue != next {
                selectedDay.wrappedValue = next
            }
        }
    }
}

private final class ThemedTableHeaderView: NSTableHeaderView {
    var theme: AppTheme

    init(theme: AppTheme) {
        self.theme = theme
        super.init(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { nil }

    override func draw(_ dirtyRect: NSRect) {
        NSColor(theme.backgroundMode.surfaceColor).setFill()
        dirtyRect.fill()
        super.draw(dirtyRect)
        NSColor(theme.backgroundMode.secondaryTextColor.opacity(0.24)).setFill()
        NSRect(x: bounds.minX, y: bounds.maxY - 1, width: bounds.width, height: 1).fill()
    }
}

private final class ThemedTableHeaderCell: NSTableHeaderCell {
    var theme: AppTheme
    var textAlignmentMode: NSTextAlignment

    init(textCell: String, theme: AppTheme, alignment: NSTextAlignment) {
        self.theme = theme
        self.textAlignmentMode = alignment
        super.init(textCell: textCell)
        self.alignment = alignment
    }

    @available(*, unavailable)
    required init(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func draw(withFrame cellFrame: NSRect, in controlView: NSView) {
        NSColor(theme.backgroundMode.surfaceColor).setFill()
        cellFrame.fill()
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedSystemFont(ofSize: 9.5, weight: .semibold),
            .foregroundColor: NSColor(theme.backgroundMode.secondaryTextColor),
        ]
        let text = stringValue.uppercased() as NSString
        let size = text.size(withAttributes: attrs)
        let x: CGFloat = textAlignmentMode == .right
            ? cellFrame.maxX - size.width - 8
            : cellFrame.minX + 8
        let y = cellFrame.midY - size.height / 2
        text.draw(at: NSPoint(x: x, y: y), withAttributes: attrs)
    }

    override func highlight(_ flag: Bool, withFrame cellFrame: NSRect, in controlView: NSView) {
        draw(withFrame: cellFrame, in: controlView)
    }
}

private final class ThemedTableRowView: NSTableRowView {
    var theme: AppTheme = .terminal
    var isLastRow = false

    override func drawBackground(in dirtyRect: NSRect) {
        NSColor(theme.backgroundMode.surfaceColor).setFill()
        bounds.fill()
        if !isLastRow {
            NSColor(theme.backgroundMode.secondaryTextColor.opacity(0.14)).setFill()
            NSRect(x: bounds.minX + 6, y: bounds.maxY - 1, width: max(0, bounds.width - 12), height: 0.5).fill()
        }
    }

    override func drawSelection(in dirtyRect: NSRect) {
        guard selectionHighlightStyle != .none else { return }
        let alpha: Double = theme.backgroundMode.isLight ? 0.16 : 0.22
        NSColor(theme.colors.accent.opacity(alpha)).setFill()
        bounds.fill()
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
                    .fill(bg.tooltipSurfaceColor)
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
