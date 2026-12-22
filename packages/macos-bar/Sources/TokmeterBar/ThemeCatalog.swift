import SwiftUI

/// Keep order and keyboard traversal identical in both pickers.
struct ThemeCatalog<Cell: View>: View {
    let host: AppTheme
    var spacious = false
    @ViewBuilder let cell: (AppTheme) -> Cell

    var body: some View {
        VStack(alignment: .leading, spacing: spacious ? 15 : 10) {
            ForEach(AppTheme.families) { family in
                VStack(alignment: .leading, spacing: 5) {
                    HStack {
                        Text(family.id.uppercased())
                            .font(host.fonts.label(size: 10, weight: .bold)).tracking(1.1)
                            .foregroundStyle(host.backgroundMode.secondaryTextColor)
                            .accessibilityAddTraits(.isHeader)
                        Rectangle().fill(host.backgroundMode.secondaryTextColor.opacity(0.3)).frame(height: 1)
                    }
                    LazyVGrid(columns: [GridItem(.flexible(), spacing: spacious ? 18 : 6), GridItem(.flexible())],
                              spacing: spacious && host != .paper ? 9 : 4) {
                        ForEach(family.themes) { theme in cell(theme) }
                    }
                }
            }
        }
    }
}

struct ThemeSwatch: View {
    let theme: AppTheme
    let isSelected: Bool
    var size: CGFloat = 28

    var body: some View {
        ZStack {
            theme.backgroundMode.surfaceColor
            switch theme {
            case .terminal:
                Text(">_")
                    .font(.system(size: size * 0.48, weight: .bold, design: .monospaced))
                    .foregroundStyle(theme.colors.secondary)
            case .nocturne:
                CarbonCaliperMark(accent: theme.costInk, ink: theme.colors.secondary)
                    .padding(size * 0.16)
            case .paper:
                Text("T")
                    .font(Broadsheet.display(size * 0.68, weight: .bold))
                    .foregroundStyle(Broadsheet.ink)
            case .index:
                IndexMark()
                    .foregroundStyle(theme.colors.accent)
                    .padding(size * 0.18)
            case .surya:
                AlmanacSeal(solar: true)
                    .padding(size * 0.08)
            case .soma:
                AlmanacSeal(solar: false)
                    .padding(size * 0.08)
            case .deck, .rams:
                Image(systemName: theme.icon)
                    .foregroundStyle(theme.backgroundMode.primaryTextColor)
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: 6))
        .overlay {
            RoundedRectangle(cornerRadius: 6)
                .strokeBorder(isSelected ? theme.colors.accent : .gray.opacity(0.35), lineWidth: isSelected ? 2 : 1)
        }
        .accessibilityHidden(true)
    }
}
