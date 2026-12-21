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
            case .orbit: OrbitalArt()
            case .bloom: BloomArt()
            case .index: IndexMark().foregroundStyle(theme.colors.accent).padding(5)
            case .nebula:
                PrismHeroBackdrop(colors: theme.colors)
                Image(systemName: "diamond.fill").foregroundStyle(theme.colors.accent)
            case .aurora:
                Image(systemName: "water.waves").foregroundStyle(theme.colors.secondary)
            case .nocturne:
                Text("///").font(.system(size: 14, weight: .black)).foregroundStyle(theme.costInk)
            case .terminal:
                Text(">_").font(.system(size: 14, weight: .bold, design: .monospaced))
                    .foregroundStyle(theme.colors.secondary)
            case .paper:
                Text("T").font(Broadsheet.display(20, weight: .bold)).foregroundStyle(Broadsheet.ink)
            default:
                Image(systemName: theme.icon).foregroundStyle(theme.backgroundMode.primaryTextColor)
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
