import SwiftUI

enum HubActivityMetric: String, CaseIterable, Identifiable {
    case tokens = "Tokens"
    case cost = "Estimated API cost"

    var id: Self { self }

    func amount(_ daily: DailyUsage) -> Double {
        switch self {
        case .tokens: Double(daily.tokens)
        case .cost: daily.cost
        }
    }
}

struct HubActivityResponse: Decodable {
    let daily: [DailyData]
    let unavailableDates: [String]
    let projects: [String]
    let providers: [String]
    let day: HubActivityDay?
}

struct HubActivityDay: Decodable {
    let date: String
    let totals: HubActivityTotals?
    let projects: [HubActivityRow]?
    let providers: [HubActivityRow]?
    let models: [HubActivityRow]?
}

struct HubActivityTotals: Decodable {
    let totalTokens: Int
    let cost: Double
    let inputTokens: Int
    let outputTokens: Int
    let cacheReadTokens: Int
    let cacheWriteTokens: Int
    let reasoningTokens: Int
}

struct HubActivityRow: Decodable, Identifiable {
    let name: String
    let totalTokens: Int
    let cost: Double
    var id: String { name }
}

struct HubActivityFilter: Hashable {
    var project = ""
    var provider = ""

    var isEmpty: Bool { project.isEmpty && provider.isEmpty }
}

struct HubActivityQuery: Hashable {
    let filter: HubActivityFilter
    let date: String
    // Attribution can change on a ledger refresh without changing day totals.
    let lastSuccessfulFetchAt: Date?
}

struct HubActivityCard: View {
    let daily: [DailyUsage]
    let lastSuccessfulFetchAt: Date?
    let theme: AppTheme

    @State private var metric: HubActivityMetric = .tokens
    @State private var filter = HubActivityFilter()
    @State private var selectedDay: String?
    @State private var seriesScope: HubActivityFilter?
    @State private var series: HubActivityResponse?
    @State private var seriesFailed = false
    @State private var projects: [String] = []
    @State private var providers: [String] = []
    @State private var detailScope: HubActivityQuery?
    @State private var detail: HubActivityDay?
    @State private var detailFailed = false

    private var bg: BackgroundMode { theme.backgroundMode }

    var body: some View {
        let now = Date()
        let today = LocalDay.todayKey(now)
        let seriesQuery = query(for: today)
        let detailQuery = selectedDay.map(query(for:))

        HubCard(theme: theme) {
            VStack(alignment: .leading, spacing: 12) {
                header
                filters

                if filter.isEmpty || seriesScope == filter && series != nil {
                    YearHeatmap(
                        daily: visibleDaily,
                        theme: theme,
                        metric: metric,
                        unavailableDates: Set(seriesScope == filter ? series?.unavailableDates ?? [] : []),
                        selectedDay: $selectedDay
                    )
                } else if !seriesFailed || seriesScope != filter {
                    message("Loading activity…")
                }

                if seriesFailed && seriesScope == filter && !filter.isEmpty {
                    message(series == nil ? "Filtered activity is unavailable." : "Showing the last loaded activity.")
                }

                if let detailQuery {
                    Divider()
                    if detailScope != detailQuery {
                        if let detail, detailScope?.filter == detailQuery.filter, detail.date == detailQuery.date {
                            HubDayBreakdown(day: detail, metric: metric, theme: theme)
                        } else {
                            message("Loading day breakdown…")
                        }
                    } else if detailFailed {
                        message("Day breakdown is unavailable. Check that the Tokmeter daemon is up to date.")
                    } else if let detail {
                        HubDayBreakdown(day: detail, metric: metric, theme: theme)
                    } else {
                        Text(LocalDay.pretty(detailQuery.date)).fontWeight(.semibold)
                        message("No recorded usage for this day.")
                    }
                }
            }
        }
        .task(id: seriesQuery) { await loadSeries(seriesQuery, asOf: now) }
        .task(id: detailQuery) {
            if let detailQuery { await loadDetail(detailQuery) }
        }
    }

    private var header: some View {
        HStack {
            if theme.skin != nil {
                HubSkinTitle(text: "365-day activity", theme: theme)
            } else if theme == .paper {
                HubPaperTitle(text: "365-day activity")
            } else {
                Text("365-day activity")
                    .font(.system(size: 13, weight: .semibold, design: theme.fonts.labelDesign))
                    .foregroundStyle(bg.primaryTextColor)
            }
            Spacer()
            HeatmapLegend(theme: theme)
        }
    }

    private var filters: some View {
        HStack(spacing: 10) {
            Picker("Heatmap metric", selection: $metric) {
                ForEach(HubActivityMetric.allCases) { option in
                    Text(option.rawValue).tag(option)
                }
            }
            .labelsHidden()
            .pickerStyle(.segmented)
            .fixedSize()

            Spacer(minLength: 4)

            Picker("Project", selection: $filter.project) {
                Text("All projects").tag("")
                ForEach(projects, id: \.self) { Text($0).tag($0) }
            }
            .labelsHidden()
            .frame(maxWidth: 170)

            Picker("Agent", selection: $filter.provider) {
                Text("All agents").tag("")
                ForEach(providers, id: \.self) { id in
                    Text(ProviderLogos.displayName(id)).tag(id)
                }
            }
            .labelsHidden()
            .frame(maxWidth: 145)
        }
        .controlSize(.small)
    }

    private var visibleDaily: [DailyUsage] {
        guard seriesScope == filter, let series else { return filter.isEmpty ? daily : [] }
        return series.daily.map { DailyUsage(date: $0.date, tokens: $0.totalTokens, cost: $0.cost) }
    }

    private func message(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 11, design: theme.fonts.bodyDesign))
            .foregroundStyle(bg.secondaryTextColor)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func query(for date: String) -> HubActivityQuery {
        HubActivityQuery(filter: filter, date: date, lastSuccessfulFetchAt: lastSuccessfulFetchAt)
    }

    private func loadSeries(_ query: HubActivityQuery, asOf now: Date) async {
        let calendar = Calendar(identifier: .gregorian)
        let firstDate = YearHeatmap.firstDay(today: calendar.startOfDay(for: now))
        do {
            let result = try await DaemonClient.shared.fetchHubActivity(
                range: LocalDay.todayKey(firstDate)...query.date,
                project: query.filter.project,
                provider: query.filter.provider
            )
            if Task.isCancelled { return }
            series = result
            projects = result.projects
            providers = result.providers
            seriesScope = query.filter
            seriesFailed = false
        } catch {
            if Task.isCancelled { return }
            if seriesScope != query.filter { series = nil }
            seriesScope = query.filter
            seriesFailed = true
        }
    }

    private func loadDetail(_ query: HubActivityQuery) async {
        do {
            let result = try await DaemonClient.shared.fetchHubActivity(
                date: query.date,
                project: query.filter.project,
                provider: query.filter.provider
            )
            if Task.isCancelled { return }
            detail = result.day
            detailFailed = false
        } catch {
            if Task.isCancelled { return }
            detail = nil
            detailFailed = true
        }
        detailScope = query
    }
}

private struct HubDayBreakdown: View {
    let day: HubActivityDay
    let metric: HubActivityMetric
    let theme: AppTheme

    private enum Group: String, CaseIterable, Identifiable {
        case projects = "Projects"
        case providers = "Agents"
        case models = "Models"

        var id: Self { self }
    }

    @State private var group: Group = .projects

    private var bg: BackgroundMode { theme.backgroundMode }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(LocalDay.pretty(day.date)).font(.system(size: 13, weight: .semibold))
            if let totals = day.totals {
                if totals.totalTokens > 0 || totals.cost > 0 {
                    HStack(spacing: 22) {
                        stat("Total tokens", value: totals.totalTokens.formatted())
                        stat("Estimated API cost", value: Fmt.money(totals.cost))
                        let input = totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
                        if input > 0 {
                            stat(
                                "Input served from cache",
                                value: (Double(totals.cacheReadTokens) / Double(input)).formatted(.percent.precision(.fractionLength(0)))
                            )
                        }
                    }

                    HStack(alignment: .top, spacing: 22) {
                        VStack(alignment: .leading, spacing: 6) {
                            Picker("Usage breakdown", selection: $group) {
                                ForEach(Group.allCases) { Text($0.rawValue).tag($0) }
                            }
                            .labelsHidden()
                            .pickerStyle(.segmented)
                            .controlSize(.small)
                            .fixedSize()
                            breakdown
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)

                        VStack(alignment: .leading, spacing: 5) {
                            Text("Token breakdown").fontWeight(.semibold)
                            tokenRow("Fresh input", totals.inputTokens)
                            tokenRow("Output", totals.outputTokens)
                            tokenRow("Cache read", totals.cacheReadTokens)
                            tokenRow("Cache write", totals.cacheWriteTokens)
                            if totals.reasoningTokens > 0 { tokenRow("Reasoning", totals.reasoningTokens) }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                } else {
                    note("No recorded usage for these filters.")
                }
            } else {
                note("The saved ledger lacks enough detail to combine these filters for this day.")
            }
        }
        .font(.system(size: 11, design: theme.fonts.bodyDesign))
        .foregroundStyle(bg.primaryTextColor)
    }

    private var rows: [HubActivityRow]? {
        switch group {
        case .projects: day.projects
        case .providers: day.providers
        case .models: day.models
        }
    }

    private func amount(_ row: HubActivityRow) -> Double {
        metric == .tokens ? Double(row.totalTokens) : row.cost
    }

    @ViewBuilder private var breakdown: some View {
        if let rows {
            let sorted = rows.sorted {
                let left = amount($0)
                let right = amount($1)
                return left == right ? $0.name < $1.name : left > right
            }
            ForEach(sorted.prefix(6)) { row in
                HStack {
                    Text(group == .providers ? ProviderLogos.displayName(row.name) : row.name)
                        .lineLimit(1)
                    Spacer()
                    Text(metric == .tokens ? row.totalTokens.formatted() : Fmt.money(row.cost))
                        .monospacedDigit()
                }
            }
            if sorted.count > 6 { note("Top 6 of \(sorted.count)") }
        } else {
            note("This breakdown isn’t available in the saved ledger.")
        }
    }

    private func stat(_ label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            note(label)
            Text(value).font(.system(size: 16, weight: .semibold)).monospacedDigit()
        }
    }

    private func tokenRow(_ label: String, _ value: Int) -> some View {
        HStack {
            note(label)
            Spacer()
            Text(value.formatted()).monospacedDigit()
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).foregroundStyle(bg.secondaryTextColor)
    }
}
