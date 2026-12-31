// SupportMenu.swift — quiet colophon support menu + one-time Milestone Whisper.
//
// Keeps the Dieter-Rams stillness of the footer intact: no nag banners, no
// extra row height. The colophon heart sits quietly beside `by sriinnu`, and
// the Milestone Whisper pill appears at most once (persisted in UserDefaults)
// after a genuine local-ledger milestone when no urgent badge needs the slot.

import AppKit
import SwiftUI

enum SupportLinks {
    static let repoURL = URL(string: "https://github.com/sriinnu/tokmeter")!
    static let sponsorURL = URL(string: "https://github.com/sponsors/sriinnu")!
    static let dismissedKey = "tokmeter.support.milestoneDismissed.v1"
}

struct MilestoneWhisperPrompt: Equatable {
    let message: String
    let accessibilityLabel: String
}

enum MilestoneWhisper {
    static let streakThresholdDays = 7
    static let tokenThreshold = 10_000_000
    static let activeDaysThreshold = 14

    /// Returns a one-time appreciation prompt for a genuine local milestone,
    /// or `nil` when dismissed, empty, or below every threshold.
    static func evaluate(
        stats: StatsData?,
        totalTokens: Int,
        hasDismissed: Bool
    ) -> MilestoneWhisperPrompt? {
        guard !hasDismissed, let stats else { return nil }

        if stats.longestStreak >= streakThresholdDays {
            let msg = "\(stats.longestStreak)-day streak · Enjoying Tokmeter?"
            return MilestoneWhisperPrompt(
                message: msg,
                accessibilityLabel: "\(msg) Star Tokmeter on GitHub."
            )
        }

        let bestTokens = max(totalTokens, stats.totalTokens)
        if bestTokens >= tokenThreshold {
            let msg = "\(Fmt.number(bestTokens)) tracked · Enjoying Tokmeter?"
            return MilestoneWhisperPrompt(
                message: msg,
                accessibilityLabel: "\(msg) Star Tokmeter on GitHub."
            )
        }

        if stats.activeDays >= activeDaysThreshold {
            let msg = "\(stats.activeDays) days tracked · Enjoying Tokmeter?"
            return MilestoneWhisperPrompt(
                message: msg,
                accessibilityLabel: "\(msg) Star Tokmeter on GitHub."
            )
        }

        return nil
    }

    static func isDismissed(defaults: UserDefaults = .standard) -> Bool {
        defaults.bool(forKey: SupportLinks.dismissedKey)
    }

    static func dismiss(defaults: UserDefaults = .standard) {
        defaults.set(true, forKey: SupportLinks.dismissedKey)
    }
}

/// Quiet `· ♥` control beside `by sriinnu` opening Star & Sponsor links.
struct SupportColophonMenu: View {
    let theme: AppTheme
    let printFont: Font
    let printColor: Color
    let onInteract: () -> Void

    @State private var hovered = false

    var body: some View {
        HStack(spacing: 6) {
            Text("·").opacity(0.5)
            Menu {
                Button {
                    onInteract()
                    NSWorkspace.shared.open(SupportLinks.repoURL)
                } label: {
                    Label("Star on GitHub", systemImage: "star")
                }
                Button {
                    onInteract()
                    NSWorkspace.shared.open(SupportLinks.sponsorURL)
                } label: {
                    Label("Sponsor on GitHub", systemImage: "heart")
                }
            } label: {
                Image(systemName: hovered ? "heart.fill" : "heart")
                    .font(printFont)
                    .foregroundStyle(hovered ? theme.colors.accent : printColor)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .onHover { hovered = $0 }
            .accessibilityLabel("Support Tokmeter")
            .help("Star or sponsor Tokmeter on GitHub")
        }
    }
}

/// One-time dismissible milestone pill sharing the footer's pricing slot.
struct MilestoneWhisperPill: View {
    let prompt: MilestoneWhisperPrompt
    let theme: AppTheme
    let onOpenRepo: () -> Void
    let onDismiss: () -> Void

    @State private var hovered = false

    var body: some View {
        HStack(spacing: 4) {
            Button(action: onOpenRepo) {
                HStack(spacing: 4) {
                    Image(systemName: "star")
                        .font(.system(size: 9, weight: .semibold))
                    Text(prompt.message)
                        .font(.system(size: 10, weight: .medium, design: theme.fonts.bodyDesign))
                }
                .foregroundColor(theme.colors.accent)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(prompt.accessibilityLabel)
            .help("Open Tokmeter on GitHub to leave a star")

            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.system(size: 8, weight: .semibold))
                    .foregroundColor(theme.backgroundMode.secondaryTextColor)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss")
            .help("Dismiss this note")
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(
            RoundedRectangle(cornerRadius: 5)
                .fill(theme.colors.accent.opacity(hovered ? 0.14 : 0.08))
        )
        .contentShape(Rectangle())
        .animation(.easeInOut(duration: 0.15), value: hovered)
        .onHover { hovered = $0 }
    }
}
