// TokmeterBarApp.swift — App entry point.
//
// Uses SwiftUI's MenuBarExtra to put a small icon + cost indicator in the
// system menu bar. Supports `--demo` for offline UI inspection without touching
// live ~/.tokmeter, daemon sockets, Sparkle, or UserDefaults.standard.

import SwiftUI

@main
struct TokmeterBarApp: App {
    @StateObject private var loader: TokmeterLoader
    @StateObject private var updater: UpdaterController
    @ObservedObject private var config = HubConfigStore.shared
    private let demoOptions: DemoLaunchOptions
    private let appStorageDefaults: UserDefaults

    init() {
        let options = DemoLaunchOptions.current
        self.demoOptions = options

        if options.isDemo {
            let suiteName = "com.sriinnu.tokmeterbar.demo.\(UUID().uuidString)"
            let isolatedDefaults = UserDefaults(suiteName: suiteName) ?? .standard
            if let requestedTheme = options.theme {
                isolatedDefaults.set(requestedTheme.rawValue, forKey: "appTheme")
            }
            self.appStorageDefaults = isolatedDefaults
            _loader = StateObject(wrappedValue: DemoFixture.makeLoader(activeBurn: options.activeBurn))
            _updater = StateObject(wrappedValue: UpdaterController(startingUpdater: false))

            if let captureDir = options.captureDir {
                Task { @MainActor in
                    try? DemoFixture.exportCaptures(to: captureDir, activeBurn: options.activeBurn)
                    NSApp.terminate(nil)
                }
            }
        } else {
            // Migrate any retired theme identifier before @AppStorage("appTheme") binds.
            AppTheme.migrateStoredPreference(.standard)
            self.appStorageDefaults = .standard
            _loader = StateObject(wrappedValue: TokmeterLoader())
            _updater = StateObject(wrappedValue: UpdaterController())
            // Once-a-minute idle sampling for the late-night rest nudge.
            RestNudgeMonitor.shared.start()
        }
    }

    var body: some Scene {
        MenuBarExtra {
            TokmeterBarView(loader: loader, updater: updater, demoOptions: demoOptions.isDemo ? demoOptions : nil)
                .defaultAppStorage(appStorageDefaults)
        } label: {
            MenuBarTrayLabel(
                costLabel: costLabel,
                isLive: labelState == .live,
                band: menubarBand,
                tint: menubarTint,
                accessibilityLabel: accessibilityLabel
            )
        }
        .menuBarExtraStyle(.window)

        Window("Tokmeter Hub", id: "tokmeter-hub") {
            HubView(loader: loader)
                .frame(minWidth: 860, minHeight: 560)
                .defaultAppStorage(appStorageDefaults)
        }
        .defaultSize(width: 980, height: 660)
        .windowResizability(.contentMinSize)
    }

    private var costLabel: String {
        switch labelState {
        case .unavailable: return "?"
        case .starting: return "…"
        case .live: break
        }
        if let pct = activePct {
            return "\(Int(pct.rounded()))%"
        }
        return "\(Fmt.number(loader.todayTokens)) tok"
    }

    private enum LabelState { case live, starting, unavailable }

    private var labelState: LabelState {
        if loader.lastError != nil { return .unavailable }
        switch loader.daemonPhase {
        case .live: return .live
        case .warming: return .starting
        case .offline, .needsNode: return .unavailable
        }
    }

    private var activePct: Double? {
        switch config.config.colorSource {
        case .context: return loader.liveContextFillPct
        case .block: return loader.blockPct
        case .budget, .off: return nil
        }
    }

    private var menubarBand: HealthBand? {
        if labelState != .live { return nil }
        switch config.config.colorSource {
        case .off:
            return nil
        case .context:
            return loader.liveContextFillPct.map { HealthBand.forPct($0) }
        case .block:
            return loader.blockPct.map { HealthBand.forPct($0) }
        case .budget:
            guard let budget = config.config.alerts.dailyCostThreshold, budget > 0 else { return nil }
            return HealthBand.forPct(loader.todayCost / budget * 100)
        }
    }

    private var menubarTint: Color {
        menubarBand?.color ?? .primary
    }

    private var accessibilityLabel: String {
        switch labelState {
        case .unavailable: return "Tokmeter: daemon offline"
        case .starting: return "Tokmeter: usage service starting"
        case .live: break
        }
        let base = "Tokmeter: \(Fmt.number(loader.todayTokens)) tokens today"
        guard let band = menubarBand else { return base }
        let pct: Double? = {
            if let activePct { return activePct }
            if config.config.colorSource == .budget,
               let budget = config.config.alerts.dailyCostThreshold, budget > 0 {
                return loader.todayCost / budget * 100
            }
            return nil
        }()
        guard let pct else { return base }
        let sourceName: String
        switch config.config.colorSource {
        case .context: sourceName = "context fill"
        case .block: sourceName = "billing block"
        case .budget: sourceName = "daily budget"
        default: sourceName = "usage"
        }
        return "\(base). \(sourceName) \(Int(pct.rounded())) percent, \(band.accessibilityName)."
    }
}

private struct MenuBarTrayLabel: View {
    let costLabel: String
    let isLive: Bool
    let band: HealthBand?
    let tint: Color
    let accessibilityLabel: String
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        Label {
            Text(costLabel)
        } icon: {
            Image(
                nsImage: StatusBarLedgerIcon.image(
                    isLive: isLive,
                    band: band,
                    isDarkAppearance: colorScheme == .dark
                )
            )
        }
        .foregroundStyle(tint)
        .accessibilityLabel(accessibilityLabel)
    }
}
