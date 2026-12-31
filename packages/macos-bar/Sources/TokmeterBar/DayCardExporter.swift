// DayCardExporter.swift — shareable 2× Retina Day Card (redacted or full).
//
// Renders a crisp editorial summary card via SwiftUI's ImageRenderer honoring
// the user's active AppTheme. Redacted mode (the default first menu option)
// deterministically masks project names to "Project A", "Project B", … so a
// snapshot can be posted publicly without leaking client or repo names.

import AppKit
import SwiftUI
import UniformTypeIdentifiers

struct DayCardModelRow: Equatable, Identifiable {
    let id: String
    let name: String
    let cost: Double
    let tokens: Int
    let share: Double
}

struct DayCardProjectRow: Equatable, Identifiable {
    let id: String
    let displayName: String
    let cost: Double
    let tokens: Int
    let share: Double
}

struct DayCardSnapshot: Equatable {
    let dateLabel: String
    let isoDate: String
    let todayCost: Double
    let todayTokens: Int
    let inputTokens: Int
    let outputTokens: Int
    let cachedTokens: Int
    let streakDays: Int
    let activeDays: Int
    let burnRatePerHour: Double?
    let cacheHitPct: Double?
    let topModels: [DayCardModelRow]
    let topProjects: [DayCardProjectRow]
    let redacted: Bool

    /// Deterministic redaction label: 0 → "Project A", 25 → "Project Z",
    /// 26 → "Project 27", …
    static func redactedProjectLabel(index: Int) -> String {
        if index >= 0 && index < 26, let scalar = UnicodeScalar(65 + index) {
            return "Project \(Character(scalar))"
        }
        return "Project \(max(1, index + 1))"
    }

    static func build(
        date: Date,
        todayCost: Double,
        todayTokens: Int,
        inputTokens: Int,
        outputTokens: Int,
        cachedTokens: Int,
        streakDays: Int,
        activeDays: Int,
        burnRatePerHour: Double?,
        cacheHitPct: Double?,
        models: [ModelUsage],
        projects: [ProjectData],
        redacted: Bool,
        locale: Locale = Locale(identifier: "en_US_POSIX"),
        timeZone: TimeZone = .current
    ) -> DayCardSnapshot {
        let displayFmt = DateFormatter()
        displayFmt.locale = locale
        displayFmt.timeZone = timeZone
        displayFmt.dateFormat = "MMM d, yyyy"

        let isoFmt = DateFormatter()
        isoFmt.locale = Locale(identifier: "en_US_POSIX")
        isoFmt.timeZone = timeZone
        isoFmt.dateFormat = "yyyy-MM-dd"

        let sortedModels = models.sorted {
            if $0.cost != $1.cost { return $0.cost > $1.cost }
            if $0.tokens != $1.tokens { return $0.tokens > $1.tokens }
            return $0.id < $1.id
        }
        let maxModelCost = sortedModels.map(\.cost).max() ?? 0
        let maxModelTokens = sortedModels.map(\.tokens).max() ?? 0
        let modelRows = sortedModels.prefix(3).map { item -> DayCardModelRow in
            let share: Double
            if maxModelCost > 0 {
                share = max(0, min(1, item.cost / maxModelCost))
            } else if maxModelTokens > 0 {
                share = max(0, min(1, Double(item.tokens) / Double(maxModelTokens)))
            } else {
                share = 0
            }
            return DayCardModelRow(
                id: item.id,
                name: Fmt.rowModelName(item.model),
                cost: item.cost,
                tokens: item.tokens,
                share: share
            )
        }

        let sortedProjects = projects.sorted {
            if $0.totalCost != $1.totalCost { return $0.totalCost > $1.totalCost }
            if $0.totalTokens != $1.totalTokens { return $0.totalTokens > $1.totalTokens }
            return $0.project < $1.project
        }
        let maxProjectCost = sortedProjects.map(\.totalCost).max() ?? 0
        let maxProjectTokens = sortedProjects.map(\.totalTokens).max() ?? 0
        let projectRows = sortedProjects.prefix(4).enumerated().map { idx, item -> DayCardProjectRow in
            let share: Double
            if maxProjectCost > 0 {
                share = max(0, min(1, item.totalCost / maxProjectCost))
            } else if maxProjectTokens > 0 {
                share = max(0, min(1, Double(item.totalTokens) / Double(maxProjectTokens)))
            } else {
                share = 0
            }
            let displayName = redacted ? redactedProjectLabel(index: idx) : item.project
            let rowID = redacted ? "redacted-\(idx)" : item.id
            return DayCardProjectRow(
                id: rowID,
                displayName: displayName,
                cost: item.totalCost,
                tokens: item.totalTokens,
                share: share
            )
        }

        return DayCardSnapshot(
            dateLabel: displayFmt.string(from: date),
            isoDate: isoFmt.string(from: date),
            todayCost: todayCost,
            todayTokens: todayTokens,
            inputTokens: inputTokens,
            outputTokens: outputTokens,
            cachedTokens: cachedTokens,
            streakDays: streakDays,
            activeDays: activeDays,
            burnRatePerHour: burnRatePerHour,
            cacheHitPct: cacheHitPct,
            topModels: Array(modelRows),
            topProjects: Array(projectRows),
            redacted: redacted
        )
    }

    @MainActor
    static func from(loader: TokmeterLoader, redacted: Bool, date: Date = Date()) -> DayCardSnapshot {
        let burn = loader.statbarSignals?.burnRate.costPerHour
        let cacheRate: Double? = {
            guard let cache = loader.statbarSignals?.cacheHitToday, cache.measured else { return nil }
            let raw = cache.canonicalRate ?? cache.rate
            return raw.isFinite ? max(0, min(100, raw * 100)) : nil
        }()
        return build(
            date: date,
            todayCost: loader.todayCost,
            todayTokens: loader.todayTokens,
            inputTokens: loader.todayInputTokens,
            outputTokens: loader.todayOutputTokens,
            cachedTokens: loader.todayCachedTokens,
            streakDays: loader.stats?.longestStreak ?? 0,
            activeDays: loader.stats?.activeDays ?? 0,
            burnRatePerHour: (burn ?? 0) > 0 ? burn : nil,
            cacheHitPct: cacheRate,
            models: loader.todayModels,
            projects: loader.todayProjects,
            redacted: redacted
        )
    }
}

struct DayCardView: View {
    let snapshot: DayCardSnapshot
    let theme: AppTheme

    private var primaryText: Color { theme.backgroundMode.primaryTextColor }
    private var secondaryText: Color { theme.backgroundMode.secondaryTextColor }
    private var borderColor: Color {
        theme.backgroundMode.isLight ? Color.black.opacity(0.10) : Color.white.opacity(0.12)
    }
    private var barTrackColor: Color {
        theme.backgroundMode.isLight ? Color.black.opacity(0.08) : Color.white.opacity(0.10)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            headerRow
            heroRow
            chipRow

            if !snapshot.topModels.isEmpty {
                sectionBlock(title: "TOP MODELS") {
                    VStack(spacing: 8) {
                        ForEach(snapshot.topModels) { row in
                            metricBarRow(
                                label: row.name,
                                amount: row.cost > 0 ? Fmt.money(row.cost) : Fmt.number(row.tokens),
                                share: row.share
                            )
                        }
                    }
                }
            }

            if !snapshot.topProjects.isEmpty {
                sectionBlock(title: snapshot.redacted ? "TOP PROJECTS (REDACTED)" : "TOP PROJECTS") {
                    VStack(spacing: 8) {
                        ForEach(snapshot.topProjects) { row in
                            metricBarRow(
                                label: row.displayName,
                                amount: row.cost > 0 ? Fmt.money(row.cost) : Fmt.number(row.tokens),
                                share: row.share
                            )
                        }
                    }
                }
            }

            Divider().overlay(borderColor)

            colophonRow
        }
        .padding(24)
        .frame(width: 440, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .fill(
                    LinearGradient(
                        colors: theme.backgroundMode.gradientColors(),
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                )
        )
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(borderColor, lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .environment(\.colorScheme, theme.backgroundMode.isLight ? .light : .dark)
    }

    private var headerRow: some View {
        HStack(alignment: .center, spacing: 8) {
            Text("TOKMETER")
                .font(.system(size: 12, weight: .bold, design: theme.fonts.labelDesign))
                .tracking(2.0)
                .foregroundStyle(primaryText)

            if snapshot.redacted {
                Text("REDACTED")
                    .font(.system(size: 9, weight: .semibold, design: theme.fonts.labelDesign))
                    .tracking(0.8)
                    .foregroundStyle(theme.colors.accent)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(
                        Capsule()
                            .fill(theme.colors.accent.opacity(0.14))
                    )
            }

            Spacer(minLength: 8)

            Text(snapshot.dateLabel)
                .font(.system(size: 11, weight: .medium, design: theme.fonts.bodyDesign))
                .foregroundStyle(secondaryText)
        }
    }

    private var heroRow: some View {
        HStack(alignment: .firstTextBaseline) {
            VStack(alignment: .leading, spacing: 4) {
                Text(Fmt.number(snapshot.todayTokens))
                    .font(.system(size: 36, weight: theme.fonts.heroWeight, design: theme.fonts.heroDesign))
                    .monospacedDigit()
                    .foregroundStyle(primaryText)
                Text("Tokens today")
                    .font(.system(size: 11, design: theme.fonts.bodyDesign))
                    .foregroundStyle(secondaryText)
            }

            Spacer(minLength: 16)

            VStack(alignment: .trailing, spacing: 4) {
                Text(Fmt.money(snapshot.todayCost))
                    .font(.system(size: 34, weight: theme.fonts.heroWeight, design: theme.fonts.heroDesign))
                    .monospacedDigit()
                    .foregroundStyle(theme.costInk)
                Text("Est. API cost")
                    .font(.system(size: 11, design: theme.fonts.bodyDesign))
                    .foregroundStyle(secondaryText)
            }
        }
    }

    @ViewBuilder
    private var chipRow: some View {
        let hasSplit = snapshot.inputTokens > 0 || snapshot.outputTokens > 0 || snapshot.cachedTokens > 0
        let chips: [String] = [
            hasSplit
                ? "\(Fmt.number(snapshot.inputTokens)) in · \(Fmt.number(snapshot.outputTokens)) out · \(Fmt.number(snapshot.cachedTokens)) cache"
                : nil,
            snapshot.cacheHitPct.map { String(format: "%.0f%% cache hit", $0) },
            snapshot.streakDays > 0 ? "\(snapshot.streakDays)d streak" : nil,
        ].compactMap { $0 }

        if !chips.isEmpty {
            Text(chips.joined(separator: "  ·  "))
                .font(.system(size: 10, weight: .medium, design: theme.fonts.bodyDesign))
                .foregroundStyle(secondaryText)
                .lineLimit(1)
        }
    }

    private func sectionBlock<Content: View>(title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .font(.system(size: 9, weight: .semibold, design: theme.fonts.labelDesign))
                .tracking(1.2)
                .foregroundStyle(secondaryText)
            content()
        }
    }

    private func metricBarRow(label: String, amount: String, share: Double) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(label)
                    .font(.system(size: 12, weight: .medium, design: theme.fonts.bodyDesign))
                    .foregroundStyle(primaryText)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 8)
                Text(amount)
                    .font(.system(size: 12, weight: theme.fonts.valueWeight, design: theme.fonts.valueDesign))
                    .monospacedDigit()
                    .foregroundStyle(primaryText)
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(barTrackColor)
                    Capsule()
                        .fill(
                            LinearGradient(
                                colors: theme.barGradientColors,
                                startPoint: .leading,
                                endPoint: .trailing
                            )
                        )
                        .frame(width: max(4, geo.size.width * max(0, min(1, share))))
                }
            }
            .frame(height: 5)
        }
    }

    private var colophonRow: some View {
        HStack {
            Text("tokmeter.srinivas.dev")
                .font(.system(size: 10, weight: .semibold, design: theme.fonts.labelDesign))
                .foregroundStyle(secondaryText)
            Spacer()
            Text("\(theme.displayName) · local ledger · API est.")
                .font(.system(size: 9, design: theme.fonts.bodyDesign))
                .foregroundStyle(secondaryText.opacity(0.85))
        }
    }
}

@MainActor
enum DayCardExporter {
    static func renderPNGData(snapshot: DayCardSnapshot, theme: AppTheme, scale: CGFloat = 2) -> Data? {
        let renderer = ImageRenderer(content: DayCardView(snapshot: snapshot, theme: theme))
        renderer.scale = scale
        guard let image = renderer.nsImage,
              let tiff = image.tiffRepresentation,
              let bitmap = NSBitmapImageRep(data: tiff) else {
            return nil
        }
        return bitmap.representation(using: .png, properties: [:])
    }

    @discardableResult
    static func copyToPasteboard(snapshot: DayCardSnapshot, theme: AppTheme, scale: CGFloat = 2) -> Bool {
        let renderer = ImageRenderer(content: DayCardView(snapshot: snapshot, theme: theme))
        renderer.scale = scale
        guard let image = renderer.nsImage,
              let tiff = image.tiffRepresentation,
              let bitmap = NSBitmapImageRep(data: tiff),
              let png = bitmap.representation(using: .png, properties: [:]) else {
            return false
        }
        let pb = NSPasteboard.general
        pb.clearContents()
        let item = NSPasteboardItem()
        item.setData(png, forType: .png)
        item.setData(tiff, forType: .tiff)
        return pb.writeObjects([item])
    }

    static func saveWithPanel(snapshot: DayCardSnapshot, theme: AppTheme) {
        guard let png = renderPNGData(snapshot: snapshot, theme: theme, scale: 2) else { return }
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.png]
        panel.canCreateDirectories = true
        panel.nameFieldStringValue = "tokmeter-\(snapshot.isoDate)\(snapshot.redacted ? "-redacted" : "").png"
        if panel.runModal() == .OK, let url = panel.url {
            try? png.write(to: url, options: .atomic)
        }
    }
}
