// HubConfigStore.swift — in-process mirror of ~/.tokmeter/config.json.
//
// The bar and the Hub both read/write the same user-config file the CLI
// owns (packages/core/src/config-service.ts). Swift keeps a thin in-memory
// copy and atomically writes any mutation back to disk with `modifiedBy:
// "user"` so a later cross-machine restore won't silently clobber edits
// made here.
//
// Consumers:
//   - TokmeterLoader subscribes to $config and restarts its refresh timer
//     whenever bar.refreshSeconds changes.
//   - HubSettingsPanel reads/writes the entire struct via `update { ... }`.
//
// The struct and field validation intentionally mirror config-service.ts's
// `UserConfig` so both sides agree on schema, including min/max clamping.

import AppKit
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

    @Published private(set) var config: HubUserConfig
    @Published private(set) var saveError: String?
    private let storagePath: String

    /// Where the file lives. Same path the CLI uses in config-service.ts.
    static let filePath: String = {
        let home = NSHomeDirectory()
        return "\(home)/.tokmeter/config.json"
    }()

    init(filePath: String? = nil) {
        let path = filePath ?? Self.filePath
        self.storagePath = path
        self.config = Self.loadFromDisk(filePath: path) ?? .defaults
    }

    /// Stamp and persist edits before notifying subscribers. Failed writes
    /// retain the prior settings and expose a visible error.
    func update(_ mutate: (inout HubUserConfig) -> Void) {
        var next = config
        mutate(&next)
        next.modifiedBy = .user
        next.modifiedAt = ISO8601DateFormatter().string(from: Date())
        persist(next)
    }

    /// Reload from disk — used when reopening the Settings panel in case the
    /// user also edited the file by hand, or the CLI wrote to it.
    func reload() {
        if let fresh = Self.loadFromDisk(filePath: storagePath) {
            self.config = fresh
        }
    }

    /// Reset to defaults but stamp as user-flagged so a later restore merge
    /// won't resurrect old values from a pre-existing snapshot.
    func reset() {
        var fresh = HubUserConfig.defaults
        fresh.modifiedBy = .user
        fresh.modifiedAt = ISO8601DateFormatter().string(from: Date())
        persist(fresh)
    }

    /// Open the user's `~/.tokmeter/config.json` in the default editor. If
    /// that path has been replaced with a symlink escaping its parent directory
    /// (e.g. to `~/.ssh/id_rsa`), silently refuse rather than leak the target.
    func openConfigFile() {
        let configDir = URL(fileURLWithPath: storagePath).deletingLastPathComponent().path
        let fm = FileManager.default

        // Only initialize a default file when nothing (not even a dangling
        // symlink) exists at `storagePath`.
        if (try? fm.attributesOfItem(atPath: storagePath)) == nil {
            update { _ in }
        }

        // Canonicalize both directory and file via realpath(3). If either fails
        // or the target escapes its directory, refuse without falling back.
        var resolvedDirBuf = [CChar](repeating: 0, count: Int(PATH_MAX))
        var resolvedFileBuf = [CChar](repeating: 0, count: Int(PATH_MAX))
        guard realpath(configDir, &resolvedDirBuf) != nil,
              realpath(storagePath, &resolvedFileBuf) != nil else {
            return
        }
        let resolvedDir = String(cString: resolvedDirBuf)
        let resolvedFile = String(cString: resolvedFileBuf)
        guard resolvedFile.hasPrefix(resolvedDir + "/") else { return }
        NSWorkspace.shared.open(URL(fileURLWithPath: resolvedFile))
    }

    // MARK: - Disk IO

    private static func loadFromDisk(filePath: String) -> HubUserConfig? {
        guard FileManager.default.fileExists(atPath: filePath),
              let data = try? Data(contentsOf: URL(fileURLWithPath: filePath)) else {
            return nil
        }
        // Tolerant decode: a missing field falls back to its default so schema
        // growth on the CLI side doesn't brick the Swift side. The strict path
        // MUST clamp too — the optional fields mean legacy files now succeed
        // here instead of falling through to merge(), and a hand-edited
        // "refreshSeconds": 0 would otherwise drive a near-continuous refresh
        // loop (merge() was the only place the [5,3600] clamp lived).
        if let decoded = try? JSONDecoder().decode(HubUserConfig.self, from: data) {
            return sanitize(decoded)
        }
        // Partial / old schema — try a lenient Any decode and merge over defaults.
        if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            return Self.merge(defaults: .defaults, raw: obj)
        }
        return nil
    }

    /// Range-clamp the numeric knobs, mirroring config-service.ts. Applied to
    /// every strict decode; merge() applies the same bounds on the lenient path.
    private static func sanitize(_ cfg: HubUserConfig) -> HubUserConfig {
        var out = cfg
        let d = HubUserConfig.defaults
        out.bar.refreshSeconds = clamp(out.bar.refreshSeconds, min: 5, max: 3600, def: d.bar.refreshSeconds)
        out.daemon.scanIntervalSeconds = clamp(
            out.daemon.scanIntervalSeconds, min: 10, max: 3600, def: d.daemon.scanIntervalSeconds)
        return out
    }

    /// Publish the new settings only after their atomic disk write succeeds.
    ///
    /// The CLI owns config.json and its schema grows faster than this struct
    /// (customSources landed in 1.14.0 with no Swift field). Encoding the
    /// struct alone dropped every key Swift didn't model on each Hub save, so
    /// the write merges the struct over the file's raw JSON instead: keys we
    /// model win, keys we don't survive untouched.
    private func persist(_ cfg: HubUserConfig) {
        do {
            let url = URL(fileURLWithPath: storagePath)
            let directory = url.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: directory,
                                                     withIntermediateDirectories: true,
                                                     attributes: [.posixPermissions: 0o700])
            // Data.write(.atomic) creates a temporary sibling before rename;
            // keep the whole directory private throughout that write.
            try FileManager.default.setAttributes([.posixPermissions: 0o700],
                                                   ofItemAtPath: directory.path)
            var onDisk: [String: Any] = [:]
            if FileManager.default.fileExists(atPath: storagePath) {
                // A file we can't parse (half-written CLI save, hand edit with
                // a trailing comma) can't be merged, and writing the struct
                // alone would drop its unknown keys — the bug this merge fixes.
                guard let data = try? Data(contentsOf: url),
                      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                    saveError = "Settings weren't saved: config.json couldn't be read. Fix or remove it, then try again."
                    return
                }
                onDisk = obj
            }
            try Self.mergedForWrite(cfg, over: onDisk).write(to: url, options: .atomic)
            try FileManager.default.setAttributes([.posixPermissions: 0o600],
                                                   ofItemAtPath: url.path)
            config = cfg
            saveError = nil
        } catch {
            saveError = "Settings weren't saved: \(error.localizedDescription)"
        }
    }

    /// Optional fields Swift models. JSONEncoder omits a nil optional, which
    /// the merge would read as "unknown, keep the disk value" — so clearing
    /// e.g. the budget would silently resurrect the old one. Each of these is
    /// removed from the disk side first; the struct then re-adds it if set.
    private static let modeledOptionalPaths: [[String]] = [
        ["bar", "menubarColorSource"],
        ["bar", "weekChartStyle"],
        ["bar", "dashboardPort"],
        ["daemon", "antigravityLivePolling"],
        ["alerts", "dailyCostThreshold"],
        ["providerPaths"],
    ]

    /// Encode `cfg` and deep-merge it over the raw on-disk object. Exposed
    /// (internal) for the round-trip test.
    static func mergedForWrite(_ cfg: HubUserConfig, over onDisk: [String: Any]) throws -> Data {
        let encoded = try JSONEncoder().encode(cfg)
        guard let modeled = try JSONSerialization.jsonObject(with: encoded) as? [String: Any] else {
            return encoded
        }
        var base = onDisk
        for path in modeledOptionalPaths { removeValue(at: path, in: &base) }
        let merged = deepMerge(modeled, over: base)
        return try JSONSerialization.data(withJSONObject: merged, options: [.prettyPrinted, .sortedKeys])
    }

    /// Nested objects merge key by key; anything else (scalars, arrays,
    /// providerPaths' per-provider lists) is replaced wholesale by `top`.
    private static func deepMerge(_ top: [String: Any], over base: [String: Any]) -> [String: Any] {
        var out = base
        for (key, value) in top {
            if let child = value as? [String: Any], let baseChild = out[key] as? [String: Any], key != "providerPaths" {
                out[key] = deepMerge(child, over: baseChild)
            } else {
                out[key] = value
            }
        }
        return out
    }

    private static func removeValue(at path: [String], in obj: inout [String: Any]) {
        guard let head = path.first else { return }
        if path.count == 1 {
            obj.removeValue(forKey: head)
        } else if var child = obj[head] as? [String: Any] {
            removeValue(at: Array(path.dropFirst()), in: &child)
            obj[head] = child
        }
    }

    /// Graceful merge — used when the file parses as JSON but doesn't match
    /// the full struct shape. Each field defaults if the disk side is missing
    /// or the wrong type.
    private static func merge(defaults d: HubUserConfig, raw: [String: Any]) -> HubUserConfig {
        var out = d
        if let bar = raw["bar"] as? [String: Any] {
            // Read each bar field independently — a missing refreshSeconds must
            // not also drop menubarColorSource (they were coupled in one `if let`
            // before, silently reverting the user's color choice on the fallback
            // decode path).
            if let refresh = bar["refreshSeconds"] as? Int {
                out.bar.refreshSeconds = clamp(refresh, min: 5, max: 3600, def: d.bar.refreshSeconds)
            }
            if let cs = bar["menubarColorSource"] as? String,
               let src = MenubarColorSource(rawValue: cs) {
                out.bar.menubarColorSource = src
            }
            if let ws = bar["weekChartStyle"] as? String,
               let style = WeekChartStyle(rawValue: ws) {
                out.bar.weekChartStyle = style
            }
            if let port = bar["dashboardPort"] as? Int {
                out.bar.dashboardPort = port
            }
        }
        if let daemon = raw["daemon"] as? [String: Any] {
            // Independent `if let`s, same reasoning as the `bar` block above —
            // a missing scanIntervalSeconds must not also revert
            // antigravityLivePolling (or vice versa).
            if let scan = daemon["scanIntervalSeconds"] as? Int {
                out.daemon.scanIntervalSeconds = clamp(scan, min: 10, max: 3600, def: d.daemon.scanIntervalSeconds)
            }
            // `as? Bool` alone is NOT strict here: on Darwin, JSONSerialization
            // bridges JSON booleans AND JSON numbers to NSNumber (they share
            // the same ObjC type encoding), so `(1 as Any) as? Bool` silently
            // succeeds as `true`. A config.json with `"antigravityLivePolling":
            // 1` would pass this cast and silently enable the exact
            // unsupervised background job this field exists to gate — the
            // opposite of "mirrors the TS side's === true". Guard on the
            // underlying CFTypeID instead: only a real JSON boolean (encoded
            // as __NSCFBoolean) has CFBooleanGetTypeID(); a JSON number does
            // not, even when it happens to be 0 or 1.
            if let num = daemon["antigravityLivePolling"] as? NSNumber,
               CFGetTypeID(num) == CFBooleanGetTypeID() {
                out.daemon.antigravityLivePolling = num.boolValue
            }
        }
        if let cli = raw["cli"] as? [String: Any] {
            if let r = cli["defaultRange"] as? String,
               let range = ConfigDefaultRange(rawValue: r) {
                out.cli.defaultRange = range
            }
            if let s = cli["defaultSort"] as? String,
               let sort = ConfigDefaultSort(rawValue: s) {
                out.cli.defaultSort = sort
            }
        }
        if let alerts = raw["alerts"] as? [String: Any] {
            if let t = alerts["dailyCostThreshold"] as? Double {
                out.alerts.dailyCostThreshold = t
            } else if alerts["dailyCostThreshold"] is NSNull {
                out.alerts.dailyCostThreshold = nil
            }
        }
        if let pp = raw["providerPaths"] as? [String: Any] {
            // Per-key tolerance, matching normalizeProviderPaths in
            // config-service.ts: one provider's malformed value (not an
            // array, or an array of non-strings) must not wipe every OTHER
            // provider's valid entries. `pp as? [String: [Any]]` would have
            // been an all-or-nothing cast — a single bad entry anywhere in
            // the map fails the whole cast and silently drops the rest.
            var merged: [String: [String]] = [:]
            for (providerId, value) in pp {
                guard let rawPaths = value as? [Any] else { continue }
                let cleanPaths = rawPaths.compactMap { $0 as? String }.filter { !$0.isEmpty }
                if !cleanPaths.isEmpty { merged[providerId] = cleanPaths }
            }
            out.providerPaths = merged
        }
        if let mb = raw["modifiedBy"] as? String,
           let flag = ConfigModifiedBy(rawValue: mb) {
            out.modifiedBy = flag
        }
        if let ts = raw["modifiedAt"] as? String {
            out.modifiedAt = ts
        }
        return out
    }

    private static func clamp(_ v: Int, min lo: Int, max hi: Int, def: Int) -> Int {
        guard v >= lo && v <= hi else { return def }
        return v
    }
}
