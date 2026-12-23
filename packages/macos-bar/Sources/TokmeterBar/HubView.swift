// HubView.swift — the full-size "Hub" window.
//
// Opened from the bar's footer, this is the native Mac surface where the user
// explores everything the bar only hints at: per-project drilldown, charts,
// command reference, settings. Shares the same TokmeterLoader as the bar so
// both surfaces refresh off a single timer.
//
// Overview, project detail, command reference, and settings share the bar's
// telemetry and theme.

import SwiftUI

/// Which panel is currently shown in the hub's detail area.
enum HubSection: String, CaseIterable, Identifiable {
    case overview
    case agents
    case projects
    case commands
    case settings

    var id: String { rawValue }

    var title: String {
        switch self {
        case .overview: return "Overview"
        case .agents:   return "Agents"
        case .projects: return "Projects"
        case .commands: return "Commands"
        case .settings: return "Settings"
        }
    }

    var icon: String {
        switch self {
        case .overview: return "chart.bar.doc.horizontal"
        case .agents:   return "person.3.fill"
        case .projects: return "folder.fill"
        case .commands: return "terminal.fill"
        case .settings: return "gearshape.fill"
        }
    }

    var tagline: String {
        switch self {
        case .overview: return "Totals, activity, movers"
        case .agents:   return "Runs, subagents & cost"
        case .projects: return "Drill into one project"
        case .commands: return "Every CLI command, copied"
        case .settings: return "Theme, refresh, thresholds"
        }
    }
}

/// The hub window's content root. Holds the selected section and lays out the
/// sidebar and detail panels in a fixed-sidebar HStack.
struct HubView: View {
    @ObservedObject var loader: TokmeterLoader

    /// Same @AppStorage key as the bar — picking a theme in either surface
    /// retints the other instantly.
    @AppStorage("appTheme") var theme: AppTheme = .defaultTheme
    @AppStorage("autoDayNightCelestial") private var autoDayNightCelestial = false
    @StateObject private var hubVisibility = PanelVisibility(managesWindowFrame: false)

    @State private var selection: HubSection

    init(loader: TokmeterLoader, initialSelection: HubSection = .overview) {
        self.loader = loader
        _selection = State(initialValue: initialSelection)
    }

    private var bg: BackgroundMode { theme.backgroundMode }

    var body: some View {
        // A plain HStack sidebar+detail, NOT a NavigationSplitView. The split view's
        // internal AppKit Auto-Layout machinery (divider/column constraints, bridged
        // through NSHostingView) re-enters the window's Update-Constraints pass at
        // large window sizes and never converges → "more Update Constraints passes
        // than there are views in the window". A fixed-width sidebar + greedy detail
        // in an HStack has no divider negotiation and no split-view constraint graph,
        // so the loop has nowhere to live. Fixed 232pt sidebar matches the prior
        // pinned column.
        HStack(spacing: 0) {
            HubSidebar(
                selection: $selection,
                loader: loader,
                theme: theme,
                isVisible: hubVisibility.isVisible
            )
                .frame(width: 232)
                .frame(maxHeight: .infinity)
                .background(sidebarBackground)
            if theme == .paper {
                // A column rule, in ink.
                Rectangle().fill(Broadsheet.ink).frame(width: 1)
                    .ignoresSafeArea()
            } else if theme == .index {
                Rectangle().fill(theme.colors.primary.opacity(0.85)).frame(width: 1)
                    .ignoresSafeArea()
            } else if theme.celestial {
                Rectangle()
                    .fill((theme == .surya ? Metal.saffronGold : MoonInk.blue).opacity(0.35))
                    .frame(width: 1)
                    .ignoresSafeArea()
            } else if theme.skin != nil {
                Rectangle().fill(bg.primaryTextColor.opacity(0.22)).frame(width: 1)
                    .ignoresSafeArea()
            } else {
                Divider()
                    .ignoresSafeArea()
            }
            detailPanel
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(hubBackground)
        }
        .trackPanelVisibility(hubVisibility)
        .environment(\.colorScheme, bg.isLight ? .light : .dark)
        .preferredColorScheme(bg.isLight ? .light : .dark)
        .onReceive(DayClock.shared.$isDaylightNow.removeDuplicates()) { _ in
            let resolved = DayClock.shared.resolvedTheme(for: theme, autoDayNight: autoDayNightCelestial)
            if resolved != theme { theme = resolved }
        }
        .onChange(of: autoDayNightCelestial) { _, _ in
            let resolved = DayClock.shared.resolvedTheme(for: theme, autoDayNight: autoDayNightCelestial)
            if resolved != theme { theme = resolved }
        }
    }

    // MARK: - Detail panel switching

    // Panel switching is a plain `.id`-keyed swap — NO `.transition` here and NO
    // `.animation(value: selection)` on the NavigationSplitView (see body). An
    // implicit animation on a NavigationSplitView tries to animate the split
    // view's own AppKit Auto Layout constraints; combined with a `.transition`
    // on `.id`-keyed detail content it re-enters the window's Update-Constraints
    // pass without converging and AppKit throws "more Update Constraints passes
    // than there are views in the window", crashing on *every* navigation.
    // Each panel still animates its own entrance via `cascadeIn`, so the staged
    // fade-in stays — only the crashing split-view-level animation is gone.
    @ViewBuilder
    private var detailPanel: some View {
        switch selection {
        case .overview:
            HubOverviewPanel(loader: loader, theme: theme, isVisible: hubVisibility.isVisible)
                .id(HubSection.overview)
        case .agents:
            AgentBoard(loader: loader, theme: theme, isVisible: hubVisibility.isVisible)
                .id(HubSection.agents)
        case .projects:
            HubProjectsPanel(loader: loader, theme: theme).id(HubSection.projects)
        case .commands:
            HubCommandsPanel(theme: theme).id(HubSection.commands)
        case .settings:
            HubSettingsPanel(loader: loader, theme: $theme).id(HubSection.settings)
        }
    }

    // MARK: - Backgrounds

    /// Sidebar paints a slightly darker variant of the main surface so the
    /// split reads as intentional, not a matte seam.
    @ViewBuilder
    private var sidebarBackground: some View {
        if theme.celestial {
            AlmanacRail(solar: theme == .surya)
        } else if theme == .paper {
            Broadsheet.stock
        } else if theme == .index {
            Color(.sRGB, red: 0.945, green: 0.953, blue: 0.972)
        } else if theme.skin != nil {
            // The skin's surface, a shade deeper: the sidebar is the fascia.
            ZStack {
                bg.surfaceColor
                Color.black.opacity(bg.isLight ? 0.04 : 0.18)
            }
        } else if theme == .terminal {
            Color(.sRGB, red: 0.027, green: 0.051, blue: 0.035)
        } else if theme == .nocturne {
            Color(.sRGB, red: 0.078, green: 0.078, blue: 0.086)
        } else {
            LinearGradient(
                colors: [
                    bg.surfaceColor.opacity(bg.isLight ? 1.0 : 0.90),
                    bg.surfaceColor.opacity(bg.isLight ? 1.0 : 0.75),
                ],
                startPoint: .top, endPoint: .bottom
            )
        }
    }

    /// Main detail surface — gradient variant of the theme background so the
    /// hub reads as one continuous surface with the bar.
    @ViewBuilder
    private var hubBackground: some View {
        if theme.celestial {
            SkyStock(solar: theme == .surya)
        } else if theme == .paper {
            Broadsheet.stock
        } else if theme.skin != nil {
            LinearGradient(colors: bg.gradientColors(), startPoint: .top, endPoint: .bottom)
        } else {
            LinearGradient(
                colors: bg.gradientColors(),
                startPoint: .top, endPoint: .bottom
            )
        }
    }
}
