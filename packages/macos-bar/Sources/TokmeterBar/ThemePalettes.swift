// ThemePalettes.swift — harmonized color data for the 8 flagship themes.
//
// Each palette fills the six `ThemeColors` roles:
//   primary    — hero gradient start, dominant tone (and light-mode selectedFill start)
//   secondary  — hero gradient middle, primary data emphasis (and dark-mode selectedFill start)
//   accent     — chart lines, interactive highlights (and dark-mode selectedFill end)
//   highlight  — monetary/cost color
//   warm       — gradient end, bar fill, sparkline area
//   tertiary   — streak / third stat card

import SwiftUI

extension AppTheme {
    /// Concrete color values for this theme.
    var palette: ThemeColors {
        if let skin { return skin.spec.palette }
        switch self {
        case .deck, .rams:
            return skin!.spec.palette

        case .terminal:
            // Pure CRT — phosphor emerald, jade, amber emphasis, slate mint.
            return ThemeColors(
                primary:   Color(.sRGB, red: 0.0,   green: 0.10,  blue: 0.03),   // #001a08 deep phosphor black
                secondary: Color(.sRGB, red: 0.0,   green: 1.000, blue: 0.255),  // #00ff41 phosphor green
                accent:    Color(.sRGB, red: 0.180, green: 1.000, blue: 0.400),  // #2eff66 bright jade
                highlight: Color(.sRGB, red: 1.000, green: 0.690, blue: 0.0),    // #ffb000 amber accent
                warm:      Color(.sRGB, red: 0.545, green: 1.000, blue: 0.325),  // #8bff53 pale phosphor
                tertiary:  Color(.sRGB, red: 0.0,   green: 0.800, blue: 0.200)   // #00cc33 jade green
            )

        case .nocturne:
            // Carbon: cool platinum, ice steel, muted cobalt, copper highlight, tungsten grey.
            return ThemeColors(
                primary:   Color(.sRGB, red: 0.105, green: 0.105, blue: 0.11),
                secondary: Color(.sRGB, red: 0.886, green: 0.898, blue: 0.918), // #E2E5EA cool platinum
                accent:    Color(.sRGB, red: 0.639, green: 0.722, blue: 0.800), // #A3B8CC ice steel
                highlight: Color(.sRGB, red: 1.00,  green: 0.72,  blue: 0.51),  // copper emphasis
                warm:      Color(.sRGB, red: 0.424, green: 0.557, blue: 0.761), // #6C8EC2 muted cobalt
                tertiary:  Color(.sRGB, red: 0.573, green: 0.604, blue: 0.651)  // #929AA6 tungsten grey
            )

        case .paper:
            // Broadsheet: charcoal ink, vermilion accent, slate blue, warm taupe.
            return ThemeColors(
                primary:   Color(.sRGB, red: 0.078, green: 0.078, blue: 0.078), // #141414 charcoal ink
                secondary: Color(.sRGB, red: 0.165, green: 0.165, blue: 0.170), // #2A2A2B near-ink
                accent:    Color(.sRGB, red: 0.043, green: 0.431, blue: 0.471), // #0B6E78 broadsheet teal
                highlight: Color(.sRGB, red: 0.078, green: 0.078, blue: 0.078), // #141414 money in ink
                warm:      Color(.sRGB, red: 0.702, green: 0.224, blue: 0.169), // #B3392B vermilion editorial
                tertiary:  Color(.sRGB, red: 0.231, green: 0.345, blue: 0.471)  // #3B5878 slate blue
            )

        case .index:
            // Index: cobalt rule ink, terracotta stamp, forest archival green, graphite.
            return ThemeColors(
                primary:   Color(.sRGB, red: 0.035, green: 0.055, blue: 0.11),  // deep archival ink
                secondary: Color(.sRGB, red: 0.06,  green: 0.21,  blue: 0.80),  // cobalt rule ink
                accent:    Color(.sRGB, red: 0.02,  green: 0.20,  blue: 0.80),  // cobalt accent
                highlight: Color(.sRGB, red: 0.025, green: 0.10,  blue: 0.47),  // dark cobalt figure ink
                warm:      Color(.sRGB, red: 0.722, green: 0.259, blue: 0.157), // #B84228 terracotta stamp
                tertiary:  Color(.sRGB, red: 0.122, green: 0.420, blue: 0.263)  // #1F6B43 forest archival green
            )

        case .surya:
            // Surya: warm sunlit daytime parchment, espresso ink, burnished saffron & terracotta.
            // `primary` & `secondary` stay dark enough for white ink (>=4.5:1) in selected chips.
            return ThemeColors(
                primary:   Color(.sRGB, red: 0.165, green: 0.114, blue: 0.071), // #2A1D12 espresso ink
                secondary: Color(.sRGB, red: 0.561, green: 0.278, blue: 0.027), // #8F4707 deep saffron
                accent:    Color(.sRGB, red: 0.784, green: 0.427, blue: 0.078), // #C86D14 saffron gold
                highlight: Color(.sRGB, red: 0.280, green: 0.120, blue: 0.005), // #471F01 deep espresso saffron
                warm:      Color(.sRGB, red: 0.878, green: 0.545, blue: 0.149), // #E08B26 warm amber
                tertiary:  Color(.sRGB, red: 0.231, green: 0.431, blue: 0.298)  // #3B6E4C botanical sage
            )

        case .soma:
            // Soma: moonlit indigo night, silver moonlight, lunar cyan, pale lavender.
            // `secondary` & `accent` clear 4.5:1 against dark ink in selected chips.
            return ThemeColors(
                primary:   Color(.sRGB, red: 0.075, green: 0.133, blue: 0.259), // #132242 moonlit indigo
                secondary: Color(.sRGB, red: 0.949, green: 0.961, blue: 0.980), // #F2F5FA silver moonlight
                accent:    Color(.sRGB, red: 0.549, green: 0.706, blue: 0.910), // #8CB4E8 lunar cyan
                highlight: Color(.sRGB, red: 0.960, green: 0.914, blue: 0.784), // #F5E9C8 lunar ivory
                warm:      Color(.sRGB, red: 0.827, green: 0.761, blue: 0.949), // #D3C2F2 pale lavender
                tertiary:  Color(.sRGB, red: 0.604, green: 0.659, blue: 0.875)  // #9AA8DF twilight periwinkle
            )
        }
    }
}
