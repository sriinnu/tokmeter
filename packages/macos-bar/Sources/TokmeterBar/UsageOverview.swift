// Shared by the live popover and the fixture-backed visual demo.
import SwiftUI

struct UsageOverview: View {
    @ObservedObject var loader: TokmeterLoader
    let theme: AppTheme
    @State private var showAllSessions = false
    @Binding var showUsageDetails: Bool
    var showRates: Binding<Bool>? = nil
    var isVisible: Bool = true

    init(loader: TokmeterLoader, theme: AppTheme, showUsageDetails: Binding<Bool> = .constant(false),
         showRates: Binding<Bool>? = nil, isVisible: Bool = true) {
        self.loader = loader
        self.theme = theme
        _showUsageDetails = showUsageDetails
        self.showRates = showRates
        self.isVisible = isVisible
    }

    var body: some View {
        // Built once per render: the label is both the disclosure's content
        // and the signal that the style should omit its own chevron.
        let customDisclosure = theme.skin?.spec.disclosureLabel(expanded: showUsageDetails, theme: theme)
        let warming = loader.daemonPhase == .warming
        let hasModelRows = !loader.topModels.isEmpty || !loader.todayModels.isEmpty
        let hasProjectRows = !loader.todayProjects.isEmpty
        VStack(alignment: .leading, spacing: 16) {
            QuotaSection(windows: loader.quotaWindows, theme: theme, isVisible: isVisible)
            // "Busiest 15–18 · 25% of 30-day cost"; nothing when the daemon
            // is older or there aren't 7 days with an hourly curve yet.
            let hasTimeOfDay = loader.statbarSignals?.timeOfDay?.busiestLine != nil
            let hasSubagentSummary = SubagentTodayLine.summaryText(for: loader.statbarSignals?.subagentToday) != nil
            if hasTimeOfDay || hasSubagentSummary {
                VStack(alignment: .leading, spacing: 4) {
                    if hasTimeOfDay {
                        BusiestHoursLine(profile: loader.statbarSignals?.timeOfDay, theme: theme)
                    }
                    if hasSubagentSummary {
                        SubagentTodayLine(subagent: loader.statbarSignals?.subagentToday, theme: theme)
                    }
                }
            }
            if !hasModelRows && !hasProjectRows && !warming {
                compactOnboardingCard
            }
            if hasModelRows || warming {
                ModelsSection(loader: loader, theme: theme, showRates: showRates, isVisible: isVisible)
            }
            if hasProjectRows || warming {
                SessionsSection(loader: loader, theme: theme, showAll: $showAllSessions, isVisible: isVisible)
            }
            if hasModelRows || hasProjectRows {
                if let custom = theme.skin?.spec.footnote(
                    "Model and project costs may combine estimates and tool reports.", theme: theme) {
                    custom
                } else {
                    Text("Model and project costs may combine estimates and tool reports.")
                        .font(theme == .paper
                              ? .system(size: 10, design: .serif).italic()
                              : .system(size: 9, design: theme.fonts.bodyDesign))
                        .foregroundColor(theme.backgroundMode.secondaryTextColor)
                }
            }
            DisclosureGroup(isExpanded: $showUsageDetails) {
                VStack(spacing: 14) {
                    SignalsRibbon(loader: loader, theme: theme, isVisible: isVisible)
                    StatsGrid(loader: loader, theme: theme, isVisible: isVisible)
                    if loader.recentDaily.count > 1 || warming {
                        WeekSection(loader: loader, theme: theme, isVisible: isVisible)
                    }
                }
                .padding(.top, 10)
            } label: {
                if let custom = customDisclosure {
                    custom
                } else if theme == .paper {
                    Kicker(text: "Usage details")
                } else {
                    Text("Usage details")
                        .foregroundStyle(theme.backgroundMode.primaryTextColor)
                }
            }
            .disclosureGroupStyle(FullRowDisclosureStyle(
                paper: theme == .paper,
                customLabel: customDisclosure != nil))
            .font(.system(size: 11, weight: .medium, design: theme.fonts.bodyDesign))
            .tint(theme.backgroundMode.secondaryTextColor)
        }
    }

    private var compactOnboardingCard: some View {
        let icon: String
        let message: String
        switch loader.daemonPhase {
        case .needsNode:
            icon = "shippingbox"
            message = "Install Node.js 22+ to enable local tracking."
        case .offline:
            icon = "play.circle"
            message = "Press Start below to load local usage history."
        case .live, .warming:
            icon = "sparkles"
            message = "No usage yet — run a supported agent, then refresh."
        }
        return HStack(spacing: 6) {
            Image(systemName: icon)
                .font(.system(size: 10, weight: .semibold))
                .foregroundColor(theme == .paper ? Broadsheet.ink : theme.colors.accent)
                .accessibilityHidden(true)
            Text(message)
                .font(.system(size: 10, design: theme == .paper ? .serif : theme.fonts.bodyDesign))
                .foregroundColor(theme == .paper ? Broadsheet.muted : theme.backgroundMode.secondaryTextColor)
                .lineLimit(1)
                .minimumScaleFactor(0.9)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            if theme == .paper {
                Rectangle().strokeBorder(Broadsheet.ink.opacity(0.35), lineWidth: 0.75)
            } else {
                RoundedRectangle(cornerRadius: theme == .index ? 0 : 7)
                    .fill(theme.colors.accent.opacity(theme.backgroundMode.isLight ? 0.06 : 0.08))
                    .overlay(
                        RoundedRectangle(cornerRadius: theme == .index ? 0 : 7)
                            .strokeBorder(theme.colors.accent.opacity(0.22), lineWidth: 0.7)
                    )
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// One button owns the chevron, label, and remaining row width, so every
/// click toggles once and keyboard activation uses the same action.
private struct FullRowDisclosureStyle: DisclosureGroupStyle {
    /// Paper: a ruled kicker row with a printer's triangle, not a chevron.
    var paper = false
    /// A skin drew the whole label, chevron included.
    var customLabel = false

    func makeBody(configuration: Configuration) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if paper { InkRule() }
            Button {
                configuration.isExpanded.toggle()
            } label: {
                HStack(spacing: 5) {
                    if customLabel {
                        EmptyView()
                    } else if paper {
                        Text(configuration.isExpanded ? "▾" : "▸")
                            .font(.system(size: 10, weight: .heavy))
                            .foregroundStyle(Broadsheet.ink)
                            .accessibilityHidden(true)
                    } else {
                        Image(systemName: configuration.isExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(.secondary)
                            .accessibilityHidden(true)
                    }
                    configuration.label
                    Spacer(minLength: 0)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 4)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(configuration.isExpanded ? "Expanded" : "Collapsed")
            if configuration.isExpanded {
                configuration.content
            }
        }
    }
}
