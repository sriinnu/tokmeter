// HubCard.swift — Themed card wrapper + empty-state used across the Hub.

import SwiftUI

/// Themed card wrapper used by every surface in the Hub so spacing, fill,
/// border, and hover behavior stay consistent.
struct HubCard<Content: View>: View {
    let theme: AppTheme
    var nested = false
    var fillHeight = false
    let content: () -> Content

    init(theme: AppTheme, nested: Bool = false, fillHeight: Bool = false, @ViewBuilder content: @escaping () -> Content) {
        self.theme = theme
        self.nested = nested
        self.fillHeight = fillHeight
        self.content = content
    }

    private var c: ThemeColors { theme.colors }
    private var bg: BackgroundMode { theme.backgroundMode }

    private var panelRadius: CGFloat {
        switch theme {
        case .nocturne: return 6
        case .index: return 0
        case .surya: return 6
        case .soma: return 12
        default: return 14
        }
    }

    private var panelFill: Color {
        switch theme {
        case .nocturne: return Color(red: 0.10, green: 0.10, blue: 0.105)
        case .surya: return Color(.sRGB, red: 0.996, green: 0.976, blue: 0.933)
        case .soma: return Color(.sRGB, red: 0.075, green: 0.133, blue: 0.259)
        default: return Color.primary.opacity(bg.isLight ? 0.03 : 0.05)
        }
    }

    var body: some View {
        if nested && (theme == .deck || theme == .rams) {
            content()
                .padding(10)
                .frame(maxWidth: .infinity, maxHeight: fillHeight ? .infinity : nil, alignment: fillHeight ? .topLeading : .leading)
                .background(
                    RoundedRectangle(cornerRadius: theme == .deck ? 3 : 7)
                        .fill(theme == .deck ? Color.white.opacity(0.045) : Color.black.opacity(0.055))
                )
                .frame(maxWidth: .infinity, maxHeight: fillHeight ? .infinity : nil, alignment: fillHeight ? .topLeading : .leading)
        } else if let skin = theme.skin {
            content()
                .padding(nested ? 10 : 14)
                .frame(maxWidth: .infinity, maxHeight: fillHeight ? .infinity : nil, alignment: fillHeight ? .topLeading : .leading)
                .background(SkinCard(skin: skin, role: c.accent))
                .frame(maxWidth: .infinity, maxHeight: fillHeight ? .infinity : nil, alignment: fillHeight ? .topLeading : .leading)
        } else if theme == .paper {
            VStack(alignment: .leading, spacing: 0) {
                InkRule(weight: nested ? 1 : 2)
                content()
                    .padding(.top, nested ? 8 : 12)
                    .padding(.bottom, nested ? 4 : 10)
                    .frame(maxWidth: .infinity, maxHeight: fillHeight ? .infinity : nil, alignment: fillHeight ? .topLeading : .leading)
            }
            .frame(maxWidth: .infinity, maxHeight: fillHeight ? .infinity : nil, alignment: fillHeight ? .topLeading : .leading)
        } else {
            standardBody
        }
    }

    private var standardBody: some View {
        content()
            .padding(nested ? 10 : 14)
            .frame(maxWidth: .infinity, maxHeight: fillHeight ? .infinity : nil, alignment: fillHeight ? .topLeading : .leading)
            .background {
                if theme.celestial && nested {
                    RoundedRectangle(cornerRadius: theme == .surya ? 4 : 9)
                        .fill(theme.colors.accent.opacity(theme == .surya ? 0.08 : 0.10))
                } else if theme.hasCustomReadout {
                    CardBackground(role: c.accent, cardMode: theme.cardMode, themeColors: c)
                } else {
                    RoundedRectangle(cornerRadius: panelRadius)
                        .fill(panelFill)
                        .overlay(
                            RoundedRectangle(cornerRadius: panelRadius)
                                .stroke(c.accent.opacity(0.14), lineWidth: 1)
                        )
                }
            }
            .frame(maxWidth: .infinity, maxHeight: fillHeight ? .infinity : nil, alignment: fillHeight ? .topLeading : .leading)
    }
}

struct HubEmptyState: View {
    let icon: String
    let message: String
    let theme: AppTheme

    var body: some View {
        VStack(spacing: 10) {
            QuietDoodle(theme: theme, isVisible: false)
            Text(message)
                .font(.system(size: 11, design: theme.fonts.bodyDesign))
                .foregroundColor(theme.backgroundMode.secondaryTextColor)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 26)
    }
}
