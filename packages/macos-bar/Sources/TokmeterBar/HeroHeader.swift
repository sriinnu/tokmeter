// HeroHeader.swift — the thematic hero strip at the top of the popover.
//
// Shared service and cost states support each theme's layout and controls.

import SwiftUI

/// Top hero region of the popover. Renders a theme-specific backdrop plus
/// the TOKMETER identity + today's cost.
struct HeroHeader: View {
    @ObservedObject var loader: TokmeterLoader
    let theme: AppTheme
    /// Shared slow breathing flag driven by the parent — syncs the hero glow
    /// and any shimmer placeholders when visible.
    let breathToggle: Bool
    /// Whether the popover is actually on screen right now — see
    /// PanelVisibility.swift. Passed down to the always-on ECG trace so it
    /// stops ticking (and the surrounding window stops committing 30
    /// Core Animation frames a second) while nobody can see it.
    let isVisible: Bool
    /// Drives the cache "wallet" slide-out drawer owned by the parent popover.
    /// The header only renders the toggle; the drawer itself lives as an
    /// overlay on the top-level VStack so it floats above the scroll content.
    @Binding var showCachePanel: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var c: ThemeColors { theme.colors }
    private var shouldAnimate: Bool { isVisible && !reduceMotion }

    var body: some View {
        if let skin = theme.skin {
            SkinHero(skin: skin, header: self)
        } else if theme == .paper {
            paperMasthead
        } else {
            themeReadout
        }
    }

    // MARK: - Shared controls & rows

    /// Cache "wallet" toggle — opens the slide-out CACHE & CONTEXT drawer.
    /// Only surfaces when there's cache/context telemetry to show. When
    /// context drag is high/critical it tints to the warning/danger hue and
    /// breathes a touch so the user feels the pressure without opening it.
    @ViewBuilder
    var cacheWalletToggle: some View {
        cacheWalletButton()
    }

    @ViewBuilder
    func cacheWalletButton(
        defaultTint: Color? = nil,
        warningTint: Color? = nil,
        dangerTint: Color? = nil
    ) -> some View {
        if let signals = loader.statbarSignals,
           ContextTelemetryPanel.hasContent(signals) {
            let status = signals.contextPressure?.status
            let pressured = status == "critical" || status == "high"
            let tint: Color = {
                switch status {
                case "critical": return dangerTint ?? theme.statusDanger
                case "high":     return warningTint ?? theme.statusWarning
                default:         return defaultTint ?? foreground.opacity(0.7)
                }
            }()
            Button {
                withAnimation(.spring(response: 0.45, dampingFraction: 0.82)) {
                    showCachePanel = true
                }
            } label: {
                let icon = Image(systemName: "tray.full.fill")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundColor(tint)
                if pressured && shouldAnimate {
                    icon
                        .modifier(ActiveBreathingScale(fromScale: 1.0, toScale: 1.12, duration: 1.1))
                        .id(true)
                } else {
                    icon
                        .id(false)
                }
            }
            .buttonStyle(.plain)
            .help(
                pressured
                    ? "Cache & context — context growth is \(status ?? "high"). Tap to open."
                    : "Cache & context wallet — tap to open."
            )
        }
    }

    /// Shown in place of the headline numbers when the daemon is down — a plain
    /// statement plus where to fix it, instead of a shimmer that implies loading.
    var offlineHero: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(loader.daemonPhase == .needsNode ? "Node.js required" : "Usage service offline")
                .font(.system(size: 18, weight: .semibold, design: theme.fonts.bodyDesign))
                .foregroundColor(foreground)
            Text(loader.daemonPhase == .needsNode
                ? "Install Node 22+ to run the local service."
                : "No live numbers — press ▶ Start below to bring it up.")
                .font(.system(size: 10, weight: .medium, design: theme.fonts.bodyDesign))
                .foregroundColor(foreground.opacity(0.8))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    var estimatedCostText: String {
        guard let basis = loader.statbarSignals?.costBasisToday,
              basis.estimatedRecords > 0 else { return "—" }
        return Fmt.cost(basis.estimatedCost)
    }

    @ViewBuilder
    var tokenBreakdownRow: some View {
        if loader.daemonPhase == .live {
            VStack(alignment: .leading, spacing: 4) {
                if let basis = loader.statbarSignals?.costBasisToday {
                    if basis.reportedRecords > 0 {
                        costLine("Tool-reported cost", value: basis.reportedCost)
                    }
                    if basis.unavailableRecords > 0 {
                        Text("Cost unavailable for some usage")
                            .foregroundColor(theme.statusWarning)
                    } else if basis.estimatedRecords + basis.reportedRecords == 0 {
                        Text("No usage recorded today")
                    }
                } else {
                    // The basis hasn't arrived but the rows may already carry
                    // cost; never claim the breakdown doesn't exist.
                    Text(loader.todayCost > 0
                         ? "Estimate pending · \(Fmt.money(loader.todayCost)) recorded today"
                         : "Estimate pending")
                }
            }
            .font(.system(size: 10, weight: .medium, design: theme.fonts.bodyDesign))
            .foregroundColor(foreground.opacity(0.75))
            .padding(.top, 4)
            .help("API estimates value usage at model rates. Tool-reported costs come from local usage records. Neither is a verified subscription bill.")
        }
    }

    /// "Tool-reported cost $0.40": the value sits next to its own label. It
    /// used to float at the far edge, under the estimated-cost column, where
    /// it read as part of the estimate.
    func costLine(_ label: String, value: Double) -> some View {
        HStack(spacing: 6) {
            Text(label)
            Text(Fmt.money(value)).monospacedDigit().foregroundColor(theme.costInk)
            Spacer(minLength: 0)
        }
    }

    enum StatusKind: Equatable {
        case warming, offline, needsNode, delayed, stale, liveSession, liveHud, liveTerminal, liveIdle, hidden
    }

    var resolvedStatusKind: StatusKind {
        switch loader.daemonPhase {
        case .warming:
            return .warming
        case .offline:
            return .offline
        case .needsNode:
            return .needsNode
        case .live:
            if loader.isDaemonDelayed {
                return .delayed
            }
            if loader.lastError != nil && loader.hasFreshData {
                return .stale
            }
            if loader.liveSession != nil {
                return .liveSession
            }
            if loader.isDaemonAlive {
                switch theme {
                case .terminal: return .liveTerminal
                default: return .liveIdle
                }
            }
            return .hidden
        }
    }

    @ViewBuilder
    var statusIndicator: some View {
        switch resolvedStatusKind {
        case .warming:
            warmingPill
        case .offline, .needsNode:
            // Honest: the daemon is down and nothing is starting it. No fake
            // "WARMING" shimmer — a clear OFFLINE badge, with the footer's ▶
            // Start control as the fix.
            offlinePill
        case .delayed:
            delayedPill
        case .stale:
            stalePill
        case .liveSession:
            if let live = loader.liveSession {
                // Something is actively running RIGHT NOW. Replace the generic
                // ECG with a concrete pointer — "claude-code · tokmeter · 4m" —
                // so the bar tells you what's live, not just that "data exists."
                liveSessionPill(live)
                    .transition(.opacity.combined(with: .scale(scale: 0.9)))
            }
        case .liveHud, .liveTerminal, .liveIdle:
            switch resolvedStatusKind {
            case .liveHud:       operationalPill
            case .liveTerminal:  terminalCursor
            default:             EmptyView()
            }
            // No live session right now, but the daemon is alive — show the
            // scrolling ECG as a passive "data is fresh" heartbeat.
            EcgView(color: ecgColor, isVisible: isVisible)
                .frame(width: 78, height: 14)
                .transition(.opacity.combined(with: .scale(scale: 0.9)))
        case .hidden:
            EmptyView()
        }
    }

    /// Red OFFLINE badge — shown when the daemon is unreachable and no start is
    /// in flight, so the header never claims "WARMING" over a dead service.
    private var offlinePill: some View {
        HStack(spacing: 4) {
            Circle().fill(theme.statusDanger).frame(width: 6, height: 6)
            Text(loader.daemonPhase == .needsNode ? "NODE?" : "OFFLINE")
                .font(.system(size: 9, weight: .heavy, design: .rounded))
                .tracking(1)
                .foregroundColor(theme.statusDanger)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(Capsule().fill(theme.statusDanger.opacity(0.18)))
    }

    /// Live-session pill — green dot + compact session descriptor. Reads as
    /// "something is happening right now and here's what." Tooltip shows the
    /// model + last-record cost for the user who wants the detail.
    @ViewBuilder
    private func liveSessionPill(_ live: LiveSession) -> some View {
        if theme == .paper {
            HStack(spacing: 4) {
                Text("●").foregroundColor(theme.statusSuccess)
                HStack(spacing: 0) {
                    Text(Fmt.projectBasename(live.project).uppercased())
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Text(" · \(Fmt.liveAge(live.ageSeconds))".uppercased())
                        .fixedSize()
                }
                .foregroundColor(Broadsheet.ink)
            }
            .font(Broadsheet.kickerFont)
            .tracking(1)
            .help("Live: \(live.provider) · \(Fmt.shortModel(live.model)) · last call \(Fmt.money(live.lastRecordCost))")
        } else {
            standardLivePill(live)
        }
    }

    private func standardLivePill(_ live: LiveSession) -> some View {
        let dotColor = theme.statusSuccess
        let project = Fmt.projectBasename(live.project)
        return HStack(spacing: 5) {
            let dot = Circle()
                .fill(dotColor)
                .frame(width: 6, height: 6)
                .shadow(color: dotColor.opacity(0.7), radius: 3)
            if shouldAnimate {
                dot
                    .modifier(ActiveBreathingScale(fromScale: 0.75, toScale: 1.0, duration: 1.2))
                    .id(true)
            } else {
                dot
                    .id(false)
            }
            HStack(spacing: 0) {
                Text(project)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text(" · \(Fmt.liveAge(live.ageSeconds))")
                    .fixedSize()
            }
            .font(.system(size: 9, weight: .semibold, design: .rounded))
            .tracking(0.3)
            .foregroundColor(foreground.opacity(0.92))
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(Capsule().fill(dotColor.opacity(0.15)))
        .overlay(Capsule().strokeBorder(dotColor.opacity(0.35), lineWidth: 0.6))
        .help(
            "Live: \(live.provider) · \(Fmt.shortModel(live.model)) · "
            + "last call \(Fmt.money(live.lastRecordCost))"
        )
    }

    private var ecgColor: Color {
        // Prefer a color that reads well against the hero BG per theme.
        switch theme {
        case .paper:    return c.highlight                  // editorial red on cream
        case .index:    return c.accent                     // Swiss cobalt on white
        case .terminal: return c.secondary                  // phosphor green on black
        case .surya:    return c.highlight                  // burnt saffron on sunlit parchment
        case .soma:     return c.secondary                  // silver moonlight on deep indigo
        default:        return theme.backgroundMode.isLight ? Color.black.opacity(0.75) : Color.white.opacity(0.85)
        }
    }

    private var warmingPill: some View {
        HStack(spacing: 4) {
            let dot = Circle()
                .fill(foreground)
                .frame(width: 6, height: 6)
            if shouldAnimate {
                dot
                    .modifier(ActiveBreathingOpacity(minOpacity: 0.5, maxOpacity: 1.0, duration: 1.5))
                    .id(true)
            } else {
                dot
                    .opacity(0.5)
                    .id(false)
            }
            Text("WARMING")
                .font(.system(size: 9, weight: .heavy, design: .rounded))
                .tracking(1)
                .foregroundColor(foreground)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(Capsule().fill(foreground.opacity(0.18)))
    }

    private var delayedPill: some View {
        HStack(spacing: 4) {
            Circle().fill(theme.statusWarning).frame(width: 6, height: 6)
            Text("BUSY")
                .font(.system(size: 9, weight: .heavy, design: .rounded))
                .tracking(1)
                .foregroundColor(theme.statusWarning)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(Capsule().fill(theme.statusWarning.opacity(0.18)))
        .help("Usage service is running but slow to respond — showing last reading.")
    }

    private var stalePill: some View {
        Text("STALE")
            .font(.system(size: 9, weight: .heavy, design: .rounded))
            .tracking(1)
            .foregroundColor(theme.statusWarning)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(Capsule().fill(theme.statusWarning.opacity(0.18)))
    }

    private var operationalPill: some View {
        HStack(spacing: 4) {
            Circle().fill(c.secondary).frame(width: 5, height: 5)
                .shadow(color: c.secondary, radius: 3)
            Text("OPERATIONAL")
                .font(.system(size: 8, weight: .heavy, design: .monospaced))
                .tracking(1.5).foregroundColor(c.secondary)
        }
        .padding(.horizontal, 8).padding(.vertical, 3)
        .overlay(RoundedRectangle(cornerRadius: 3).stroke(c.secondary.opacity(0.6), lineWidth: 0.8))
    }

    @ViewBuilder
    private var terminalCursor: some View {
        let label = Text("READY_")
            .font(.system(size: 9, weight: .regular, design: .monospaced))
            .foregroundColor(c.secondary)
        if shouldAnimate {
            label
                .modifier(ActiveBreathingOpacity(minOpacity: 0.4, maxOpacity: 1.0, duration: 0.7))
                .id(true)
        } else {
            label
                .id(false)
        }
    }

    var skeletonHero: some View {
        HStack(spacing: 8) {
            ShimmerBar(width: 120, height: 30, breathToggle: breathToggle)
            ShimmerBar(width: 42, height: 10, breathToggle: breathToggle)
        }
    }

    // MARK: - Theme-derived visual knobs

    /// Foreground text color tuned per hero. Light surfaces invert; tactical
    /// themes use their signature phosphor/ink hue.
    private var foreground: Color {
        switch theme {
        case .paper, .index:
            return Color.black.opacity(0.92)
        case .surya:
            return theme.backgroundMode.primaryTextColor
        case .terminal:
            return c.secondary
        default:
            if let skin = theme.skin, skin.spec.isLight { return Color.black.opacity(0.92) }
            return Color.white
        }
    }
}
