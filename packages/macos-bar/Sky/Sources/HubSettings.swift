// Sky provides offline settings and usage for the shared native views.
import AppKit
import SwiftUI

struct HubSettingsPanel: View {
    @ObservedObject var loader: TokmeterLoader
    @Binding var theme: AppTheme

    @StateObject private var store = HubConfigStore.shared

    // Deep rescan is a mutation (rewrites sealed relay days), so it's gated
    // behind an explicit confirm — never a one-tap surprise.
    @State private var showRescanConfirm = false

    private var c: ThemeColors { theme.colors }
    private var bg: BackgroundMode { theme.backgroundMode }

    var body: some View {
        ScrollView(.vertical, showsIndicators: true) {
            VStack(alignment: .leading, spacing: 20) {
                header.cascadeIn(delay: 0.04)
                if let error = store.saveError {
                    Text(error)
                        .font(.system(size: 12, design: theme.fonts.bodyDesign))
                        .foregroundColor(theme.statusDanger)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                themeSection.cascadeIn(delay: 0.12)
            }
            .padding(28)
        }
        .onAppear { store.reload() }
    }

    // MARK: - Header

    @ViewBuilder
    private var header: some View {
        if theme.skin != nil {
            HubSkinPageHeader(theme: theme,
                title: "Settings",
                subtitle: "Offline · These choices apply only to Tokmeter Sky."
            )
        } else if theme == .paper {
            HubPaperPageHeader(
                title: "Settings",
                subtitle: "Offline · These choices apply only to Tokmeter Sky."
            )
        } else {
            standardHeader
        }
    }

    private var standardHeader: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Settings")
                .font(.system(size: 24, weight: .bold, design: theme.fonts.heroDesign))
                .foregroundColor(bg.primaryTextColor)
            Text("Offline · These choices apply only to Tokmeter Sky.")
                .font(.system(size: 12, design: theme.fonts.bodyDesign))
                .foregroundColor(bg.secondaryTextColor)
        }
    }

    // MARK: - Theme

    private var themeSection: some View {
        HubSettingsSection(title: "Theme", icon: "paintpalette.fill", theme: theme) {
            ThemeCatalog(host: theme, spacious: true) { t in
                HubThemePickerCell(candidate: t, isSelected: theme == t, currentTheme: theme) {
                    // Switching the whole Hub during animation re-enters layout.
                    theme = t
                }
            }
        }
    }


}

// ─── Section wrapper ─────────────────────────────────────────────────────

struct HubSettingsSection<Content: View>: View {
    let title: String
    let icon: String
    let theme: AppTheme
    let content: () -> Content

    init(title: String, icon: String, theme: AppTheme,
         @ViewBuilder content: @escaping () -> Content) {
        self.title = title
        self.icon = icon
        self.theme = theme
        self.content = content
    }

    private var c: ThemeColors { theme.colors }
    private var bg: BackgroundMode { theme.backgroundMode }

    var body: some View {
        HubCard(theme: theme) {
            VStack(alignment: .leading, spacing: 12) {
                if theme.skin != nil {
                    HubSkinTitle(text: title, theme: theme)
                } else if theme == .paper {
                    HubPaperTitle(text: title)
                } else {
                HStack(spacing: 8) {
                    Image(systemName: icon)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundColor(c.accent)
                    Text(title)
                        .font(.system(size: 13, weight: .semibold, design: theme.fonts.labelDesign))
                        .foregroundColor(bg.primaryTextColor)
                    Spacer()
                }
                }
                content()
            }
        }
    }
}
