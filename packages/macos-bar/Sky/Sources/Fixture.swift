import SwiftUI

enum PreviewOnly { static func ignore(_ url: URL) {} }
@MainActor final class UpdaterController: ObservableObject {
    let canCheckForUpdates = false
    func checkForUpdates() {}
}
struct SampleSet: Decodable {
    static let shared: SampleSet = {
        do {
            let resource = Bundle.main.url(forResource: "fixture", withExtension: "json")!
            return try JSONDecoder().decode(SampleSet.self, from: Data(contentsOf: resource))
        } catch { fatalError("Fixture problem \(error)") }
    }()
    let stamp: Int?
    let people: [Participant]
    static let snapshot: SampleSet? = {
        guard let dir = FileManager.default.urls(for:.applicationSupportDirectory,in:.userDomainMask).first else { return nil }
        let url = dir.appendingPathComponent("Tokmeter Sky/usage.json")
        guard let data = try? Data(contentsOf:url),
              let result = try? JSONDecoder().decode(SampleSet.self,from:data),
              let d = result.daily.last, result.stamp != nil,
              result.people.reduce(0, { $0 + $1.tokens }) == d.totalTokens,
              abs(result.people.reduce(0.0, { $0 + $1.cost }) - d.cost) < 0.00001
              else { return nil }
        return result
    }()
    static var active = SampleSet.shared
    var captured: Date? { stamp.map { Date(timeIntervalSince1970:Double($0)/1000) } }
    var shortCaption: String { stamp == nil ? "Sample" : "Snapshot" }
    var caption: String {
        if let captured {
            return "Snapshot · " + captured.formatted(.dateTime.month(.abbreviated).day().hour().minute())
        }
        return "Sample · " + (daily.last?.date ?? "")
    }
    let signals: StatbarSignals
    let projects, allProjects: [ProjectData]
    let details: [ProjectDetailData]
    let models, allModels: [ModelData]
    let daily: [DailyData]
    let rates, allRates: RatesResponse
    let streak: Int
    let records: [Line]
    struct Line: Decodable {
        let date, project, provider, model: String
        let totalTokens, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens: Int
        let cost: Double
    }
}
struct DaemonClient {
    static let shared = DaemonClient()
    var data: SampleSet { SampleSet.active }
    func fetchProjectDetail(_ name: String) async throws -> ProjectDetailData {
        guard let project = data.details.first(where: { $0.project == name }) else { throw CocoaError(.fileNoSuchFile) }
        return project
    }
    func fetchRates(all: Bool = false) async throws -> RatesResponse { all ? data.allRates : data.rates }
    func fetchHubActivity(date: String? = nil, range: ClosedRange<String>? = nil, project: String, provider: String) async throws -> HubActivityResponse {
        typealias Line = SampleSet.Line
        func totals(_ lines: [Line]) -> HubActivityTotals {
            func sum(_ key: KeyPath<Line, Int>) -> Int { lines.reduce(0) { $0 + $1[keyPath: key] } }
            return HubActivityTotals(totalTokens: sum(\.totalTokens), cost: lines.reduce(0) { $0 + $1.cost }, inputTokens: sum(\.inputTokens), outputTokens: sum(\.outputTokens), cacheReadTokens: sum(\.cacheReadTokens), cacheWriteTokens: sum(\.cacheWriteTokens), reasoningTokens: sum(\.reasoningTokens))
        }
        let rows = data.records.filter { row in
            (project.isEmpty || row.project == project) && (provider.isEmpty || row.provider == provider)
            && (date == nil || row.date == date) && (range?.contains(row.date) ?? true)
        }
        func grouped(_ key: KeyPath<Line, String>) -> [HubActivityRow] {
            Dictionary(grouping: rows, by: { $0[keyPath: key] }).map { name, values in
                let t = totals(values)
                return HubActivityRow(name: name, totalTokens: t.totalTokens, cost: t.cost)
            }.sorted { $0.totalTokens > $1.totalTokens }
        }
        let daily = Dictionary(grouping: rows, by: \.date).map { day, values in
            let t = totals(values)
            return DailyData(date: day, totalTokens: t.totalTokens, cost: t.cost, inputTokens: t.inputTokens, outputTokens: t.outputTokens, cacheReadTokens: t.cacheReadTokens, cacheWriteTokens: t.cacheWriteTokens, reasoningTokens: t.reasoningTokens)
        }.sorted { $0.date < $1.date }
        let day = date.map { HubActivityDay(date: $0, totals: totals(rows), projects: grouped(\.project), providers: grouped(\.provider), models: grouped(\.model)) }
        return HubActivityResponse(daily: daily, unavailableDates: [], projects: Set(data.records.map(\.project)).sorted(), providers: Set(data.records.map(\.provider)).sorted(), day: day)
    }
}
