// HubSettingsCells.swift — Theme picker cell + action button used by
// HubSettings. Extracted to keep HubSettings.swift focused on the panel.

import SwiftUI

// ─── Theme picker cell (Hub-sized variant) ───────────────────────────────

struct HubThemePickerCell: View {
    let candidate: AppTheme
    let isSelected: Bool
    let currentTheme: AppTheme
    let onTap: () -> Void

    @State private var hovered = false

    private var c: ThemeColors { candidate.colors }

    var body: some View {
        if currentTheme.skin != nil {
            skinBody
        } else if currentTheme == .paper {
            paperBody
        } else {
            standardBody
        }
    }

    /// Skins: a swatch of the candidate's own surface and accent, its name in
    /// the current skin's face; the theme in use sits on the skin's card.
    private var skinBody: some View {
        let host = currentTheme.backgroundMode
        return Button(action: onTap) {
            HStack(spacing: 10) {
                ZStack {
                    if candidate.backgroundMode.usesMaterial {
                        RoundedRectangle(cornerRadius: 5)
                            .fill(Color(red: 0.90, green: 0.94, blue: 0.97))
                    }
                    RoundedRectangle(cornerRadius: 5)
                        .fill(candidate.backgroundMode.surfaceColor)
                    RoundedRectangle(cornerRadius: 5)
                        .strokeBorder(host.primaryTextColor.opacity(0.35), lineWidth: 1)
                    Image(systemName: candidate.icon)
                        .font(.system(size: 13, weight: .bold))
                        .foregroundColor(candidate.backgroundMode.primaryTextColor)
                }
                .frame(width: 32, height: 32)
                VStack(alignment: .leading, spacing: 1) {
                    Text(candidate.displayName)
                        .font(currentTheme.fonts.label(size: 13, weight: .bold))
                        .foregroundColor(host.primaryTextColor)
                        .lineLimit(1)
                    Text(candidate.tagline)
                        .font(currentTheme.fonts.body(size: 10))
                        .foregroundColor(host.secondaryTextColor)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
                if isSelected {
                    Text("IN USE")
                        .font(currentTheme.fonts.label(size: 9, weight: .heavy))
                        .tracking(1.2)
                        .lineLimit(1)
                        .fixedSize()
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .hubSkinKey(currentTheme, filled: true)
                }
            }
            .padding(8)
            .background {
                if isSelected, let skin = currentTheme.skin {
                    SkinCard(skin: skin, role: currentTheme.colors.accent)
                } else if hovered {
                    RoundedRectangle(cornerRadius: 6).fill(host.primaryTextColor.opacity(0.05))
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .onHover { hovered = $0 }
        .accessibilityLabel("\(candidate.displayName) theme")
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    /// Paper: a listing line. Name in serif, tagline in italic, an ink tick
    /// for the current choice; the row inverts on hover like a selected kicker.
    private var paperBody: some View {
        Button(action: onTap) {
            VStack(spacing: 0) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Text(candidate.displayName)
                        .font(.system(size: 15, weight: isSelected ? .bold : .semibold, design: .serif))
                        .foregroundColor(Broadsheet.ink)
                    Text(candidate.tagline)
                        .font(.system(size: 11, design: .serif))
                        .italic()
                        .foregroundColor(Broadsheet.muted)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    if isSelected {
                        Kicker(text: "✓ In use", inverted: true)
                    }
                }
                .padding(.vertical, 9)
                .padding(.horizontal, 4)
                .background(hovered && !isSelected ? Broadsheet.ink.opacity(0.05) : Color.clear)
                InkRule(weight: 0.5, color: Broadsheet.ink.opacity(0.35))
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .onHover { hovered = $0 }
        .accessibilityLabel("\(candidate.displayName) theme")
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private var standardBody: some View {
        Button(action: onTap) {
            HStack(spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: 7)
                        .fill(
                            LinearGradient(
                                colors: candidate.selectedFill,
                                startPoint: .topLeading, endPoint: .bottomTrailing
                            )
                        )
                        .frame(width: 34, height: 34)
                    Image(systemName: candidate.icon)
                        .font(.system(size: 14, weight: .bold))
                        .foregroundColor(candidate.onSelectedInk)
                }
                VStack(alignment: .leading, spacing: 1) {
                    Text(candidate.displayName)
                        .font(.system(size: 12, weight: .semibold,
                                      design: currentTheme.fonts.labelDesign))
                        .foregroundColor(currentTheme.backgroundMode.primaryTextColor)
                    Text(candidate.tagline)
                        .font(.system(size: 9,
                                      design: currentTheme.fonts.bodyDesign))
                        .foregroundColor(currentTheme.backgroundMode.secondaryTextColor)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
                if isSelected {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundColor(c.accent)
                        .transition(.scale(scale: 0.4).combined(with: .opacity))
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(
                RoundedRectangle(cornerRadius: 10)
                    .fill(isSelected ? c.accent.opacity(0.10) : Color.primary.opacity(hovered ? 0.06 : 0.0))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10)
                            .stroke(isSelected ? c.accent.opacity(0.5) : Color.clear, lineWidth: 1)
                    )
            )
            .scaleEffect(isSelected ? 1.02 : (hovered ? 1.015 : 1.0))
            .offset(y: hovered ? -1 : 0)
        }
        .buttonStyle(.borderless)
        .animation(.spring(response: 0.40, dampingFraction: 0.60), value: isSelected)
        .animation(.spring(response: 0.28, dampingFraction: 0.72), value: hovered)
        .onHover { hovered = $0 }
    }
}

// ─── Action button (footer) ──────────────────────────────────────────────

enum HubButtonTint {
    case accent, warning
}

struct HubSettingsActionButton: View {
    let icon: String
    let label: String
    let theme: AppTheme
    let tint: HubButtonTint
    let action: () -> Void

    @State private var hovered = false

    private var c: ThemeColors { theme.colors }
    private var bg: BackgroundMode { theme.backgroundMode }

    private var tintColor: Color {
        switch tint {
        case .accent:  return c.accent
        case .warning: return theme.statusWarning
        }
    }

    var body: some View {
        if theme.skin != nil {
            Button(action: action) {
                HStack(spacing: 6) {
                    Image(systemName: icon)
                        .font(.system(size: 9, weight: .heavy))
                    Text(label)
                }
            }
            .buttonStyle(HubSkinButtonStyle(theme: theme, primary: tint == .accent))
        } else if theme == .paper {
            Button(action: action) {
                HStack(spacing: 6) {
                    Image(systemName: icon)
                        .font(.system(size: 9, weight: .heavy))
                    Text(label)
                }
            }
            .buttonStyle(HubPaperButtonStyle(primary: tint == .accent))
        } else {
            standardBody
        }
    }

    private var standardBody: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: icon)
                    .font(.system(size: 10, weight: .bold))
                Text(label)
                    .font(.system(size: 11, weight: .semibold, design: theme.fonts.labelDesign))
            }
            .foregroundColor(tintColor)
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(
                Capsule()
                    .fill(tintColor.opacity(hovered ? 0.22 : 0.12))
                    .overlay(Capsule().stroke(tintColor.opacity(0.45), lineWidth: 1))
            )
            .scaleEffect(hovered ? 1.03 : 1.0)
        }
        .buttonStyle(.borderless)
        .animation(.spring(response: 0.30, dampingFraction: 0.65), value: hovered)
        .onHover { hovered = $0 }
    }
}
