// FooterBar.swift — bottom strip of the popover with status + controls.
//
// App details and pricing status have separate lines above the controls.
//
// The live heartbeat already exists in the hero as a richer ECG. Here we
// keep a compact dot-pulse to show the daemon is reachable even when the
// hero's ECG is off-screen during long scrolls.

import SwiftUI

struct FooterBar: View {
    @ObservedObject var loader: TokmeterLoader
    @ObservedObject var updater: UpdaterController
    /// Bound theme — mutable so the gear-popover can switch it via SettingsPopover.
    @Binding var theme: AppTheme
    @Binding var showSettings: Bool
    /// Drives the anomaly drill-in. Owned by TokmeterBarView so it renders as a
    /// popover-wide overlay (a .sheet from a MenuBarExtra popover has unreliable
    /// event handling — the Close button needed repeated clicks).
    @Binding var showAnomalyPanel: Bool
    /// Whether the popover is actually on screen — see PanelVisibility.swift.
    /// Passed to LiveHeartbeat so its TimelineView stops ticking while
    /// nobody can see it.
    var isVisible: Bool = false

    @Environment(\.openWindow) private var openWindow
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// Refresh icon rotation — spins while `loader.isLoading` is true.
    @State private var refreshAngle: Double = 0
    @State private var dayCardCopied = false
    @State private var dayCardResetTask: Task<Void, Never>?
    @AppStorage(SupportLinks.dismissedKey) private var milestoneDismissed: Bool = false

    private var appVersion: String {
        let short = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.4.1"
        // Include the build number so an install is verifiable at a glance —
        // the short version alone (e.g. "1.7.0") stays fixed across dev rebuilds,
        // making it impossible to tell whether a new build actually landed.
        let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String
        return build.map { "\(short) (\($0))" } ?? short
    }

    var body: some View {
        VStack(spacing: 8) {
            attributionRow
            pricingRow
            controlsRow
        }
    }

    private var attributionRow: some View {
        HStack(spacing: 8) {
            Button("by sriinnu") {
                NSWorkspace.shared.open(URL(string: "https://github.com/sriinnu")!)
            }
            .buttonStyle(.plain)
            .help("Built by sriinnu — open GitHub profile")
            SupportColophonMenu(
                theme: theme,
                printFont: printFont,
                printColor: printColor,
                onInteract: { milestoneDismissed = true }
            )
            Spacer(minLength: 8)
            Text("v\(appVersion)")
                .monospacedDigit()
            if let resources = Bundle.main.resourceURL {
                Text("·").opacity(0.5)
                Button("Licenses") {
                    NSWorkspace.shared.open(resources.appendingPathComponent("Licenses"))
                }
                .buttonStyle(.plain)
                .help("Open license texts, third-party notices, and the source archive")
            }
        }
        .font(printFont)
        .foregroundStyle(printColor)
        .lineLimit(1)
        .fixedSize(horizontal: false, vertical: true)
    }

    /// Small print follows the skin when there is one.
    private var printFont: Font {
        theme.skin?.footer.printFont ?? .system(size: 10, design: theme.fonts.bodyDesign)
    }

    private var printColor: Color {
        theme.skin?.footer.printColor ?? theme.backgroundMode.secondaryTextColor
    }

    @ViewBuilder
    private var pricingRow: some View {
        let hasPartialStale = loader.isDaemonAlive && (!loader.partialStaleSections.isEmpty || loader.dailyRefreshFailed)
        let hasUrgentBadge = hasPartialStale
            || !(loader.healthStatus?.unpricedModels.isEmpty ?? true)
            || (loader.pricingAnomalies?.total ?? 0) > 0
            || loader.isRefreshingHistory
            || loader.isDaemonDelayed
            || loader.catchupProgress?.active == true
        let whisperPrompt: MilestoneWhisperPrompt? = (loader.hasFreshData && loader.isDaemonAlive && !hasUrgentBadge)
            ? MilestoneWhisper.evaluate(
                stats: loader.stats,
                totalTokens: loader.totalTokens,
                hasDismissed: milestoneDismissed
            )
            : nil
        if loader.pricingMtime > 0 || hasUrgentBadge || whisperPrompt != nil {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    pricingFreshnessBadge
                    Spacer(minLength: 0)
                    delayedBadge
                    catchupBadge
                    refreshingHistoryBadge
                    partialDataBadge
                    unpricedBadge
                    anomalyBadge
                    if let prompt = whisperPrompt {
                        MilestoneWhisperPill(
                            prompt: prompt,
                            theme: theme,
                            onOpenRepo: {
                                milestoneDismissed = true
                                NSWorkspace.shared.open(SupportLinks.repoURL)
                            },
                            onDismiss: { milestoneDismissed = true }
                        )
                    }
                }
                InlineFlowLayout(horizontalSpacing: 8, verticalSpacing: 4) {
                    pricingFreshnessBadge
                    delayedBadge
                    catchupBadge
                    refreshingHistoryBadge
                    partialDataBadge
                    unpricedBadge
                    anomalyBadge
                    if let prompt = whisperPrompt {
                        MilestoneWhisperPill(
                            prompt: prompt,
                            theme: theme,
                            onOpenRepo: {
                                milestoneDismissed = true
                                NSWorkspace.shared.open(SupportLinks.repoURL)
                            },
                            onDismiss: { milestoneDismissed = true }
                        )
                    }
                }
            }
            .font(printFont)
            .foregroundStyle(printColor)
            .lineLimit(1)
            .fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder
    private var delayedBadge: some View {
        if loader.isDaemonAlive && loader.isDaemonDelayed {
            Label("Service busy…", systemImage: "clock.arrow.circlepath")
                .foregroundStyle(theme.statusWarning)
                .help("Usage service is running but slow to respond — showing last reading.")
        }
    }

    @ViewBuilder
    private var catchupBadge: some View {
        if loader.isDaemonAlive, let catchup = loader.catchupProgress, catchup.active {
            Text("Catching up \(catchup.sealed)/\(catchup.total)d…")
                .foregroundStyle(printColor)
                .help("Backfilling sealed daily history (\(catchup.gapStart) – \(catchup.through)). Today's live totals are already up to date.")
        }
    }

    @ViewBuilder
    private var refreshingHistoryBadge: some View {
        if loader.isDaemonAlive && loader.isRefreshingHistory {
            Text("Syncing history…")
                .foregroundStyle(printColor)
                .help("Daemon is refreshing daily history in the background.")
        }
    }

    @ViewBuilder
    private var pricingFreshnessBadge: some View {
        if loader.pricingMtime > 0 {
            if isVisible && !reduceMotion {
                TimelineView(.periodic(from: .now, by: 60)) { _ in
                    Text("Pricing \(relativeTime(loader.pricingMtime))")
                        .help("When model prices were last updated. Rates older than 24 hours may be stale.")
                }
            } else {
                Text("Pricing \(relativeTime(loader.pricingMtime))")
                    .help("When model prices were last updated. Rates older than 24 hours may be stale.")
            }
        } else {
            Text("Pricing")
        }
    }

    @ViewBuilder
    private var partialDataBadge: some View {
        if loader.isDaemonAlive && (!loader.partialStaleSections.isEmpty || loader.dailyRefreshFailed) {
            Label(loader.dailyRefreshFailed ? "Stale data" : "Partial data", systemImage: "exclamationmark.circle")
                .foregroundStyle(theme.statusWarning)
                .help(
                    loader.dailyRefreshFailed
                        ? "Background daily refresh failed — showing last cached totals."
                        : "Some sections couldn't refresh: \(loader.partialStaleSections.joined(separator: ", "))"
                )
        }
    }

    @ViewBuilder
    private var unpricedBadge: some View {
        if let health = loader.healthStatus, !health.unpricedModels.isEmpty {
            let total = health.unpricedModelsTotal ?? health.unpricedModels.count
            let extra = total > health.unpricedModels.count ? " (+\(total - health.unpricedModels.count) more)" : ""
            Label("\(total) unpriced", systemImage: "exclamationmark.triangle")
                .foregroundStyle(theme.statusWarning)
                .help("Models with usage but no price: \(health.unpricedModels.joined(separator: ", "))\(extra)")
        }
    }

    @ViewBuilder
    private var anomalyBadge: some View {
        if let anomalies = loader.pricingAnomalies, anomalies.total > 0 {
            let collapsed = collapseAnomalies(anomalies.anomalies)
            AnomalyPill(
                text: "\(collapsed.count) \(collapsed.count == 1 ? "model" : "models") repriced",
                detailCount: anomalies.total,
                modelCount: collapsed.count,
                theme: theme,
                onTap: { showAnomalyPanel = true }
            )
        }
    }

    /// "2h ago" / "12m ago" / "just now" — single decimal precision is overkill
    /// for a footer badge, so we round down to the largest unit.
    private func relativeTime(_ mtimeMs: Double) -> String {
        let seconds = max(0, Date().timeIntervalSince1970 - mtimeMs / 1000.0)
        if seconds < 60 { return "just now" }
        if seconds < 3600 { return "\(Int(seconds / 60))m ago" }
        if seconds < 86_400 { return "\(Int(seconds / 3600))h ago" }
        return "\(Int(seconds / 86_400))d ago"
    }

    private var controlsRow: some View {
        HStack(spacing: theme.skin != nil ? 6 : 10) {
            if let skin = theme.skin {
                skin.footer.lamp(isAlive: loader.isDaemonAlive && !loader.isDaemonDelayed, isVisible: isVisible)
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel(loader.isDaemonAlive
                        ? (loader.isDaemonDelayed ? "Usage service busy" : "Usage service live")
                        : (loader.isStartingDaemon ? "Starting usage service" : "Usage service offline"))
            } else {
                LiveHeartbeat(isAlive: loader.isDaemonAlive, isStarting: loader.isStartingDaemon,
                              isDelayed: loader.isDaemonDelayed,
                              theme: theme, isVisible: isVisible)
            }

            // Daemon control: Start when it's down, Restart when it's live. The
            // heartbeat dot + this button are the "start / restart / health"
            // surface for the local usage service.
            FooterIconButton(
                // A bolt, not a circular arrow: next to Refresh (a circular
                // arrow) the two read as the same button.
                systemImage: loader.daemonPhase == .live
                    ? "bolt.horizontal.circle"
                    : "play.circle",
                theme: theme,
                help: loader.isStartingDaemon
                    ? "Starting usage service…"
                    : (loader.daemonPhase == .live ? "Restart usage service" : "Start usage service"),
                disabled: loader.isStartingDaemon
            ) {
                if loader.daemonPhase == .live {
                    loader.restartDaemon()
                } else {
                    loader.startDaemonFromUI()
                }
            }

            let isRefreshSpinning = loader.isLoading && isVisible && !reduceMotion
            Button(action: { Task { await loader.userRefresh() } }) {
                if let skin = theme.skin {
                    skin.footer.refreshKey(label: loader.isLoading ? "Sync…" : "Refresh",
                                           angle: refreshAngle, busy: loader.isLoading)
                        .id(isRefreshSpinning)
                } else {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.clockwise")
                            .rotationEffect(.degrees(refreshAngle))
                            .id(isRefreshSpinning)
                        Text(loader.isLoading ? "Refreshing…" : "Refresh")
                            .lineLimit(1)
                            .fixedSize()
                    }
                    .font(.system(size: 11, design: theme.fonts.bodyDesign))
                }
            }
            .buttonStyle(.borderless)
            .accessibilityLabel(loader.isLoading ? "Refreshing" : "Refresh")
            .foregroundColor(theme.backgroundMode.secondaryTextColor)
            .disabled(loader.isLoading)
            .keyboardShortcut("r", modifiers: [.command])
            .onChange(of: isRefreshSpinning, initial: true) { _, spinning in
                if spinning {
                    // Continuous 0.9s/rev linear spin — `repeatForever` on a
                    // rotationEffect angle is the cheapest spinner SwiftUI offers.
                    withAnimation(.linear(duration: 0.9).repeatForever(autoreverses: false)) {
                        refreshAngle = 360
                    }
                } else {
                    var t = Transaction()
                    t.disablesAnimations = true
                    withTransaction(t) {
                        refreshAngle = 0
                    }
                }
            }

            Spacer(minLength: 0)

            shareDayCardMenu

            FooterIconButton(systemImage: "macwindow", theme: theme, help: "Open Hub (⌘H)") {
                openWindow(id: "tokmeter-hub")
            }
            .keyboardShortcut("h", modifiers: [.command])

            FooterIconButton(systemImage: "gearshape", theme: theme, help: "Settings") {
                showSettings.toggle()
            }
            .popover(isPresented: $showSettings) {
                SettingsPopover(theme: $theme, loader: loader)
            }

            FooterIconButton(systemImage: "arrow.down.circle",
                             theme: theme,
                             help: "Check for updates",
                             disabled: !updater.canCheckForUpdates) {
                updater.checkForUpdates()
            }

            FooterIconButton(systemImage: "power", theme: theme, help: "Quit Tokmeter") {
                NSApplication.shared.terminate(nil)
            }
        }
    }

    private var shareDayCardMenu: some View {
        Menu {
            Button {
                let snapshot = DayCardSnapshot.from(loader: loader, redacted: true)
                if DayCardExporter.copyToPasteboard(snapshot: snapshot, theme: theme) {
                    flashDayCardCopied()
                }
            } label: {
                Label("Copy Redacted Day Card", systemImage: "eye.slash")
            }
            Button {
                let snapshot = DayCardSnapshot.from(loader: loader, redacted: false)
                if DayCardExporter.copyToPasteboard(snapshot: snapshot, theme: theme) {
                    flashDayCardCopied()
                }
            } label: {
                Label("Copy Day Card", systemImage: "doc.on.doc")
            }
            Divider()
            Button {
                let snapshot = DayCardSnapshot.from(loader: loader, redacted: true)
                DayCardExporter.saveWithPanel(snapshot: snapshot, theme: theme)
            } label: {
                Label("Save Redacted PNG…", systemImage: "square.and.arrow.down")
            }
            Button {
                let snapshot = DayCardSnapshot.from(loader: loader, redacted: false)
                DayCardExporter.saveWithPanel(snapshot: snapshot, theme: theme)
            } label: {
                Label("Save PNG…", systemImage: "photo")
            }
        } label: {
            Image(systemName: dayCardCopied ? "checkmark" : "square.and.arrow.up")
                .font(.system(size: 12))
                .foregroundColor(
                    dayCardCopied ? theme.statusSuccess : theme.backgroundMode.secondaryTextColor
                )
                .opacity(loader.hasFreshData ? 1.0 : 0.38)
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .disabled(!loader.hasFreshData)
        .accessibilityLabel(dayCardCopied ? "Day card copied" : "Share Day Card")
        .help(dayCardCopied ? "Day card copied to clipboard" : "Copy or save a shareable Day Card")
    }

    private func flashDayCardCopied() {
        dayCardResetTask?.cancel()
        dayCardCopied = true
        dayCardResetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            if !Task.isCancelled { dayCardCopied = false }
        }
    }

}

/// One model's anomalies, after collapsing per-field rows back into a single
/// event. `worst` is the field with the largest |deltaPct| — the headline the
/// pill tooltip should lead with.
struct AnomalyGroup {
    let key: String
    let fieldCount: Int
    let worst: PricingAnomaly
}

/// Collapse kosha's per-field anomalies into one row per model. Stable order:
/// groups sorted by the worst |deltaPct| within each group (biggest first).
func collapseAnomalies(_ anomalies: [PricingAnomaly]) -> [AnomalyGroup] {
    var byKey: [String: [PricingAnomaly]] = [:]
    for a in anomalies {
        byKey[a.key, default: []].append(a)
    }
    let groups = byKey.map { (key, items) -> AnomalyGroup in
        let worst = items.max(by: { abs($0.deltaPct) < abs($1.deltaPct) }) ?? items[0]
        return AnomalyGroup(key: key, fieldCount: items.count, worst: worst)
    }
    return groups.sorted { abs($0.worst.deltaPct) > abs($1.worst.deltaPct) }
}

/// Self-contained heartbeat indicator. Drives its own animation loop via
/// TimelineView so phase changes don't bubble up to FooterBar / TokmeterBarView,
/// which used to rebuild on every frame of the breath animation.
///
/// This is one of the two always-mounted TimelineViews (the other is the
/// hero's EcgView) that kept ticking at 30fps in the background even with
/// the popover closed — MenuBarExtra(.window) doesn't unmount its content,
/// confirmed via `sample`. `isVisible` (from PanelVisibility.swift) gates
/// the TimelineView itself so a closed panel means genuinely zero ticks.
struct LiveHeartbeat: View {
    let isAlive: Bool
    var isStarting: Bool = false
    var isDelayed: Bool = false
    let theme: AppTheme
    var isVisible: Bool = false

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var shouldPulse: Bool {
        isVisible && !reduceMotion && isAlive && !isDelayed
    }

    var body: some View {
        if shouldPulse {
            TimelineView(.animation(minimumInterval: 1.0 / 30.0)) { timeline in
                dot(at: timeline.date)
            }
        } else {
            dot(at: Date())
        }
    }

    @ViewBuilder
    private func dot(at date: Date) -> some View {
        // 2-second-period sine wave normalized to [0, 1]. We sample analytically
        // every frame instead of holding @State that triggers re-renders.
        let t = date.timeIntervalSinceReferenceDate
        let phase = shouldPulse ? (CGFloat(sin(t * .pi)) * 0.5 + 0.5) : 0
        let dotColor = (isAlive && !isDelayed) ? theme.statusSuccess : ((isStarting || isDelayed) ? theme.statusWarning : theme.statusDanger)
        let statusText = isAlive ? (isDelayed ? "Busy" : "Live") : (isStarting ? "Starting…" : "Offline")
        HStack(spacing: 4) {
            ZStack {
                if isAlive && !isDelayed && !reduceMotion {
                    // Expanding ring — fades as it scales outward
                    Circle()
                        .stroke(theme.statusSuccess.opacity(0.8 - 0.8 * Double(phase)), lineWidth: 1)
                        .frame(width: 7, height: 7)
                        .scaleEffect(1.0 + phase * 2.4)
                }
                Circle()
                    .fill(dotColor)
                    .frame(width: 7, height: 7)
                    .shadow(color: (isAlive && !isDelayed) ? theme.statusSuccess.opacity(0.6) : .clear, radius: 4)
                    .scaleEffect((isAlive && !isDelayed) ? (1.0 + phase * 0.3) : 1.0)
            }
            .frame(width: 24, height: 24)
            Text(statusText)
                .font(.system(size: 9, weight: .semibold, design: theme.fonts.bodyDesign))
                .lineLimit(1)
                .fixedSize()
                .foregroundColor(theme.backgroundMode.isLight ? theme.backgroundMode.primaryTextColor : ((isAlive && !isDelayed) ? theme.statusSuccess : ((isStarting || isDelayed) ? theme.statusWarning : theme.statusDanger.opacity(0.8))))
        }
        .accessibilityLabel(isAlive ? (isDelayed ? "Daemon busy" : "Daemon running") : (isStarting ? "Starting daemon" : "Daemon offline"))
    }
}

/// Compact icon-only button for the footer with a consistent hover lift +
/// brightness response. Extracted so each button has its own @State and only
/// the hovered button re-renders, not the whole footer row.
struct FooterIconButton: View {
    let systemImage: String
    let theme: AppTheme
    let help: String
    var disabled: Bool = false
    let action: () -> Void

    @State private var hovered: Bool = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Button(action: action) {
            if let skin = theme.skin {
                skin.footer.key(symbol: systemImage, hovered: hovered, disabled: disabled)
            } else {
                Image(systemName: systemImage)
                    .font(.system(size: 12))
                    .foregroundColor(
                        hovered ? theme.colors.accent : theme.backgroundMode.secondaryTextColor
                    )
                    .opacity(disabled ? 0.38 : 1.0)
                    .scaleEffect(hovered ? 1.10 : 1.0)
            }
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(help)
        .disabled(disabled)
        .help(help)
        .onHover { hovered = !disabled && $0 }
        .animation(reduceMotion ? nil : .spring(response: 0.30, dampingFraction: 0.72), value: hovered)
    }
}
