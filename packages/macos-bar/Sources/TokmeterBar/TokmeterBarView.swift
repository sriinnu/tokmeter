// TokmeterBarView.swift — top-level composition of the menubar popover.
//
// Layout, top to bottom:
//
//   ┌──────────────── HeroHeader ──────────────────┐
//   │  ♾️ TOKMETER              [live ECG trace]    │
//   │  $48.95  today                                │
//   └──────────────────────────────────────────────┘
//        (optional error banner inline)
//   ┌── ScrollView ─────────────────────────────────┐
//   │  StatsGrid (3 KPI cards with sparklines)      │
//   │  ModelsSection (top model bars)               │
//   │  WeekSection (7-day line chart)               │
//   │  SessionsSection (per-project rows)           │
//   └──────────────────────────────────────────────┘
//   Divider
//   FooterBar (Live dot, Refresh, Settings, Update, Quit)
//
// This file is intentionally thin — actual rendering lives in the per-section
// files. Here we only wire state, provide the popover chrome, and pass
// theme + loader down to children.

import SwiftUI

struct TokmeterBarView: View {
    @ObservedObject var loader: TokmeterLoader
    @ObservedObject var updater: UpdaterController
    var demoOptions: DemoLaunchOptions? = nil

    private enum PopoverOverlay: Equatable {
        case cache, rates, anomaly
    }

    /// Persisted theme. `@AppStorage` means picker changes survive app restarts.
    @AppStorage("appTheme") var theme: AppTheme = .defaultTheme

    /// Local UI state — never persisted.
    @State private var breathToggle = false
    @State var usageDetailsExpanded = false
    @State private var demoSolarHour: Double = 11.5
    @State private var demoActiveBurn: Bool = true
    /// Tracks whether this popover's window is actually on screen — see
    /// PanelVisibility.swift. Every ambient animation in the hero/footer is
    /// gated on this so they stop burning CPU while the panel is closed.
    @StateObject private var panelVisibility = PanelVisibility()
    @State private var showSettings = false
    /// Single active overlay for the popover (cache wallet, rates, or pricing anomalies).
    @State private var activeOverlay: PopoverOverlay?
    /// Top-anchored gradient ripple flashed briefly on theme change so the
    /// transition reads as deliberate, not a glitch.
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var themeRipple: Bool = false
    @State private var themeRippleTask: Task<Void, Never>?
    @ObservedObject private var restNudge = RestNudgeMonitor.shared
    @AppStorage("autoDayNightCelestial") private var autoDayNightCelestial = false

    private var maximumPanelHeight: CGFloat {
        min(780, panelVisibility.screenHeight - 32)
    }

    private var c: ThemeColors { theme.colors }
    private var bg: BackgroundMode { theme.backgroundMode }

    private func overlayBinding(_ overlay: PopoverOverlay) -> Binding<Bool> {
        Binding(
            get: { activeOverlay == overlay },
            set: { isPresented in
                if isPresented {
                    activeOverlay = overlay
                } else if activeOverlay == overlay {
                    activeOverlay = nil
                }
            }
        )
    }

    var body: some View {
        PanelStack(maxHeight: maximumPanelHeight) {
            if let demoOptions, demoOptions.isDemo {
                DemoInspectorBar(
                    loader: loader,
                    theme: $theme,
                    solarHour: $demoSolarHour,
                    activeBurn: $demoActiveBurn
                )
                .onAppear {
                    demoSolarHour = demoOptions.hour
                    demoActiveBurn = demoOptions.activeBurn
                    DayClock.shared.setDemoHour(demoOptions.hour)
                }
            }

            HeroHeader(
                loader: loader,
                theme: theme,
                breathToggle: breathToggle,
                isVisible: panelVisibility.isVisible,
                showCachePanel: overlayBinding(.cache)
            )
            .cascadeIn(delay: 0.02)

            errorBanner
                .cascadeIn(delay: 0.08)

            // Late-night rest nudge: renders nothing unless a person has been
            // at the keyboard for a while inside the late window.
            RestNudgeLine(monitor: restNudge, theme: theme)
                .padding(.horizontal, 16)
                .padding(.top, (restNudge.isShowing || restNudge.isShowingEveningCue) ? 6 : 0)

            // Natural height when it fits; PanelStack caps it and it scrolls.
            ScrollView(.vertical, showsIndicators: true) {
                UsageOverview(
                    loader: loader,
                    theme: theme,
                    showUsageDetails: $usageDetailsExpanded,
                    showRates: overlayBinding(.rates),
                    isVisible: panelVisibility.isVisible
                )
                .padding(.horizontal, 16)
                .padding(.top, 14)
                .padding(.bottom, 10)
            }
            .panelScrollArea()

            if let skin = theme.skin {
                Rectangle().fill(skin.footer.ruleColor).frame(height: 1)
            } else {
                Divider().opacity(0.3)
            }

            FooterBar(
                loader: loader,
                updater: updater,
                theme: $theme,
                showSettings: $showSettings,
                showAnomalyPanel: overlayBinding(.anomaly),
                isVisible: panelVisibility.isVisible
            )
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .cascadeIn(delay: 0.46)
        }
        .frame(width: 400)
        .frame(minHeight: activeOverlay != nil ? min(maximumPanelHeight, 480) : nil, alignment: .top)
        .fixedSize(horizontal: false, vertical: true)
        // The window follows the panel's height both ways; see fitWindow.
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
            panelVisibility.contentHeightChanged(height)
        }
        .background(popoverBackground)
        .trackPanelVisibility(panelVisibility)
        // Single active overlay — cache wallet, rates, or pricing anomalies.
        .overlay {
            if activeOverlay == .cache, let signals = loader.statbarSignals {
                CacheWalletDrawer(signals: signals, theme: theme, isPresented: overlayBinding(.cache))
                    .zIndex(10)
            } else if activeOverlay == .rates {
                RatesPanel(theme: theme, isPresented: overlayBinding(.rates),
                           refreshKey: "\(loader.todayTokens)|\(loader.todayCost)|\(loader.totalCost)|\(loader.pricingMtime)")
                    .zIndex(11)
            } else if activeOverlay == .anomaly, let anomalies = loader.pricingAnomalies {
                ZStack {
                    Color.black.opacity(0.38)
                        .contentShape(Rectangle())
                        .onTapGesture { activeOverlay = nil }
                    AnomalyDetailSheet(response: anomalies, theme: theme, isPresented: overlayBinding(.anomaly))
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                        .shadow(color: .black.opacity(0.35), radius: 24, y: 8)
                        .padding(12)
                }
                .zIndex(20)
                .transition(.opacity)
            }
        }
        .animation(reduceMotion ? nil : .spring(response: 0.45, dampingFraction: 0.82), value: activeOverlay)
        // Close the anomaly overlay if its data disappears OR ages to zero
        // (daemon restart, transient fetch failure, or all anomalies falling out
        // of the 24h window) so it never lingers showing "0 movements".
        .onChange(of: (loader.pricingAnomalies?.total ?? 0) == 0) { _, isEmpty in
            if isEmpty && activeOverlay == .anomaly { activeOverlay = nil }
        }
        // If signals disappear while the drawer is open (daemon restart, brief
        // /api/statbar-signals failure), the overlay's `if let` clause silently
        // unmounts the drawer but `activeOverlay` stays `.cache`. Clear it so
        // intent matches state.
        .onChange(of: loader.statbarSignals == nil) { _, signalsAreNil in
            if signalsAreNil && activeOverlay == .cache {
                activeOverlay = nil
            }
        }
        // Theme-switch ripple — a top-anchored gradient that flashes the new
        // theme's primary/secondary down from the menubar edge. Hint that the
        // change was real and intentional, not a render glitch.
        .overlay(alignment: .top) {
            LinearGradient(
                colors: [
                    c.primary.opacity(0.55),
                    c.secondary.opacity(0.30),
                    Color.clear,
                ],
                startPoint: .top, endPoint: .bottom
            )
            .frame(height: 240)
            .opacity(themeRipple ? 1 : 0)
            .allowsHitTesting(false)
        }
        // Animate theme color updates throughout the tree.
        .animation(reduceMotion ? nil : .spring(response: 0.50, dampingFraction: 0.82), value: theme)
        // Force the color scheme to match the theme's surface so built-in
        // SwiftUI chrome (Divider, .secondary, system sheets) reads correctly.
        .environment(\.colorScheme, bg.isLight ? .light : .dark)
        .preferredColorScheme(bg.isLight ? .light : .dark)
        // NOT just `breathToggle = visible` — every `.animation(curve.repeatForever(...),
        // value: breathToggle)` site (hero pulse, shimmer bars, glow scale effects,
        // ~a dozen call sites across HeroHeader/HeroBackground/SharedViews) restarts
        // its OWN infinite Core Animation loop on ANY change to breathToggle, not just
        // the first. A plain assignment on hide would kick off a brand-new repeatForever
        // loop breathing toward the "off" resting values — reproducing this exact CPU
        // bug one open/close cycle after "fixing" it. Wrapping the hide transition in a
        // disablesAnimations transaction makes every one of those .animation modifiers
        // skip its curve for this specific change: the value snaps to false with no
        // animation ever entered, so no loop starts. The show transition uses the
        // ambient (animated) transaction as normal, so breathing resumes on reopen.
        .onChange(of: panelVisibility.isVisible, initial: true) { _, visible in
            if visible {
                breathToggle = true
                syncAutoCelestialTheme()
                evaluateEveningNudgeIfLive()
                Task { await loader.handlePopoverOpened() }
            } else {
                var t = Transaction()
                t.disablesAnimations = true
                withTransaction(t) {
                    breathToggle = false
                }
            }
        }
        .onReceive(DayClock.shared.$isDaylightNow.removeDuplicates()) { _ in
            syncAutoCelestialTheme()
        }
        .onChange(of: autoDayNightCelestial) { _, _ in
            syncAutoCelestialTheme()
        }
        .onReceive(DayClock.shared.$currentSolarPhase.removeDuplicates()) { _ in
            evaluateEveningNudgeIfLive()
        }
        .onChange(of: loader.todayCost) { _, _ in
            evaluateEveningNudgeIfLive()
        }
        .onChange(of: theme) { _, _ in
            // Briefly flash the ripple, then fade it out smoothly.
            themeRippleTask?.cancel()
            guard !reduceMotion else { themeRipple = false; return }
            themeRipple = true
            themeRippleTask = Task { @MainActor in
                try? await Task.sleep(nanoseconds: 300_000_000)
                guard !Task.isCancelled else { return }
                withAnimation(.easeOut(duration: 0.55)) { themeRipple = false }
            }
        }
    }

    // MARK: - Background

    private func syncAutoCelestialTheme() {
        let resolved = DayClock.shared.resolvedTheme(for: theme, autoDayNight: autoDayNightCelestial)
        if resolved != theme {
            theme = resolved
        }
    }

    private func evaluateEveningNudgeIfLive() {
        guard demoOptions?.isDemo != true else { return }
        restNudge.evaluateEveningSolarCue(
            solarPhase: DayClock.shared.solarPhase,
            todayCost: loader.todayCost,
            dailyThreshold: HubConfigStore.shared.config.alerts.dailyCostThreshold
        )
    }

    @ViewBuilder
    private var popoverBackground: some View {
        LinearGradient(
            colors: bg.gradientColors(),
            startPoint: .top, endPoint: .bottom
        )
    }

    // MARK: - Error banner

    /// Rendered between the hero and the scroll area. Shows a friendly
    /// collapsed form of the daemon error when there is one AND we're not
    /// still warming up (during warming, the error is normal transient noise).
    /// Slides down from above with a spring when it first appears.
    @ViewBuilder
    private var errorBanner: some View {
        if let error = loader.lastError, !loader.isWarming {
            ConnectionIssueView(error: error, needsNodeSetup: loader.needsNodeSetup,
                                isRetrying: loader.isLoading || loader.isStartingDaemon) {
                Task { await loader.userRefresh() }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 4)
            .transition(
                .asymmetric(
                    insertion: .move(edge: .top).combined(with: .opacity),
                    removal: .move(edge: .top).combined(with: .opacity)
                )
            )
            .animation(reduceMotion ? nil : .spring(response: 0.5, dampingFraction: 0.78), value: loader.lastError)
        }
    }

}

#Preview("Menu Bar — Terminal") {
    TokmeterBarView(
        loader: DemoFixture.makeLoader(activeBurn: true),
        updater: UpdaterController(startingUpdater: false),
        demoOptions: DemoLaunchOptions(isDemo: true, theme: .terminal, hour: 11.5, activeBurn: true, captureDir: nil)
    )
    .defaultAppStorage(UserDefaults(suiteName: "preview-terminal") ?? .standard)
}

#Preview("Menu Bar — Surya & Soma") {
    HStack(spacing: 16) {
        HeroHeader(
            loader: DemoFixture.makeLoader(activeBurn: true),
            theme: .surya,
            breathToggle: false,
            isVisible: true,
            showCachePanel: .constant(false)
        )
        .frame(width: 400)
        HeroHeader(
            loader: DemoFixture.makeLoader(activeBurn: true),
            theme: .soma,
            breathToggle: false,
            isVisible: true,
            showCachePanel: .constant(false)
        )
        .frame(width: 400)
    }
    .padding()
}

#Preview("Hub Overview — Demo") {
    HubOverviewPanel(loader: DemoFixture.makeLoader(activeBurn: true), theme: .surya)
        .frame(width: 820, height: 640)
}
