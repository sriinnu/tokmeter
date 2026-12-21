// Sky provides offline settings and usage for the shared native views.
import Combine
import Foundation

// ─── Schema ───────────────────────────────────────────────────────────────

enum ConfigModifiedBy: String, Codable {
    case user
    case tokmeter
}

enum ConfigDefaultRange: String, Codable, CaseIterable, Identifiable {
    case all, today, week, month, year
    var id: String { rawValue }
    var label: String {
        switch self {
        case .all:   return "All time"
        case .today: return "Today"
        case .week:  return "Last 7 days"
        case .month: return "This month"
        case .year:  return "This year"
        }
    }
}

enum ConfigDefaultSort: String, Codable, CaseIterable, Identifiable {
    case cost, tokens, activeDays
    var id: String { rawValue }
    var label: String {
        switch self {
        case .cost:       return "Cost"
        case .tokens:     return "Tokens"
        case .activeDays: return "Active days"
        }
    }
}

/// Which live signal tints the menubar. Mirrors MenubarColorSource in
/// packages/core/src/config-service.ts — keep the raw values identical.
enum MenubarColorSource: String, Codable, CaseIterable, Identifiable {
    case off, context, block, budget
    var id: String { rawValue }
    var label: String {
        switch self {
        case .off:     return "Off"
        case .context: return "Context window fill"
        case .block:   return "5-hour billing block"
        case .budget:  return "Cost vs daily budget"
        }
    }
}

/// Rendering style for the popover's LAST 7 DAYS chart. Mirrors
/// WeekChartStyle in packages/core/src/config-service.ts — keep raw values
/// identical.
enum WeekChartStyle: String, Codable, CaseIterable, Identifiable {
    case line, bars, area
    var id: String { rawValue }
    var label: String {
        switch self {
        case .line: return "Line"
        case .bars: return "Bars"
        case .area: return "Area"
        }
    }
}

struct HubUserConfig: Codable {
    struct BarConfig: Codable {
        var refreshSeconds: Int
        /// Optional so a config.json written before this field existed still
        /// decodes; nil means the default (context). Use `colorSource` to read.
        var menubarColorSource: MenubarColorSource?
        /// Optional for the same decode-tolerance reason; nil means line.
        /// Use `chartStyle` to read.
        var weekChartStyle: WeekChartStyle?
        /// Preferred web dashboard port (config-service.ts bar.dashboardPort).
        /// Optional for decode tolerance; read through `dashboardPort`.
        var dashboardPort: Int?
    }
    struct DaemonConfig: Codable {
        var scanIntervalSeconds: Int
        /// Off by default, deliberately. Reads a CSRF token out of
        /// Antigravity's own running process and calls its undocumented
        /// internal status RPC — real enough to run unsupervised and
        /// indefinitely in the background that it needs an explicit,
        /// durable opt-in (see config-service.ts for the full rationale).
        /// Optional so a config.json written before this field existed still
        /// strict-decodes (same tolerance as the bar's optional fields);
        /// nil means off — read through `antigravityPollingEnabled`.
        var antigravityLivePolling: Bool?

        var antigravityPollingEnabled: Bool { antigravityLivePolling ?? false }
    }
    struct CliConfig: Codable {
        var defaultRange: ConfigDefaultRange
        var defaultSort: ConfigDefaultSort
    }
    struct AlertsConfig: Codable {
        var dailyCostThreshold: Double?
    }

    var version: Int
    var bar: BarConfig
    var daemon: DaemonConfig
    var cli: CliConfig
    var alerts: AlertsConfig
    /// Extra per-provider search paths (config-service.ts). No Hub UI for
    /// this yet — edit config.json by hand — but it must still round-trip:
    /// without this field, saving any *other* Hub setting would silently
    /// drop a hand-edited providerPaths entry on the next disk write.
    /// Optional so a config.json from before the field strict-decodes; a
    /// missing key means "none configured" and encodes back as absent.
    var providerPaths: [String: [String]]?
    var modifiedBy: ConfigModifiedBy
    var modifiedAt: String

    /// Menubar color source with the nil-safe default applied.
    var colorSource: MenubarColorSource { bar.menubarColorSource ?? .context }

    /// 7-day chart style with the nil-safe default applied.
    var chartStyle: WeekChartStyle { bar.weekChartStyle ?? .line }

    /// Dashboard port with the default applied. Values outside 1024…65535
    /// clamp, matching clampPositiveInt in config-service.ts.
    var dashboardPort: Int { min(65535, max(1024, bar.dashboardPort ?? Self.defaultDashboardPort)) }
    static let defaultDashboardPort = 8888

    static let defaults = HubUserConfig(
        version: 1,
        bar: .init(refreshSeconds: 30, menubarColorSource: .context, weekChartStyle: .line,
                   dashboardPort: defaultDashboardPort),
        daemon: .init(scanIntervalSeconds: 60, antigravityLivePolling: false),
        cli: .init(defaultRange: .all, defaultSort: .cost),
        alerts: .init(dailyCostThreshold: nil),
        providerPaths: [:],
        modifiedBy: .tokmeter,
        modifiedAt: ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: 0))
    )
}

// ─── Store ────────────────────────────────────────────────────────────────

/// Global singleton. Lazy-loaded on first access — TokmeterLoader subscribes
/// via Combine so UI edits propagate to the bar's refresh cadence without any
/// manual plumbing.
@MainActor
final class HubConfigStore: ObservableObject {
    static let shared = HubConfigStore()
    static let filePath = ""
    @Published private(set) var config: HubUserConfig = .defaults
    @Published private(set) var saveError: String?
    func update(_ mutate: (inout HubUserConfig) -> Void) { var next = config; mutate(&next); config = next }
    func reset() { config = .defaults }
    func reload() {}
}
