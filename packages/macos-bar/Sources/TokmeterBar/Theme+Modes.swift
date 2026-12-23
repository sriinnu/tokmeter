// Theme+Modes.swift — BackgroundMode / HeroMode / CardMode / ThemeFonts.
//
// Pure visual mode descriptors for the 8 flagship themes; AppTheme picks one
// of each via its computed properties.

import AppKit
import SwiftUI

// MARK: - Background surface

/// How the whole popover surface paints itself.
enum BackgroundMode {
    case terminalBlack    // True black (Terminal)
    case deepIndigo       // Neutral graphite (Carbon)
    case paperWarm        // Warm off-white editorial (Paper)
    case indexWhite       // Crisp archival stock (Index)
    case sunlitParchment  // Warm sunlit sandstone/ivory (Surya)
    case moonlitIndigo    // Deep nocturnal indigo (Soma)
    case skin(Skin)       // A skin's own surface (Skins.swift: Deck, Rams)

    /// The base surface color painted as the popover's background.
    var surfaceColor: Color {
        switch self {
        case .skin(let skin):
            return skin.spec.surface
        case .terminalBlack:
            return Color(red: 0.0, green: 0.02, blue: 0.01)
        case .deepIndigo:
            return Color(red: 0.065, green: 0.065, blue: 0.07)
        case .paperWarm:
            return Broadsheet.stock
        case .indexWhite:
            return Color(red: 0.975, green: 0.98, blue: 0.99)
        case .sunlitParchment:
            return Color(.sRGB, red: 0.984, green: 0.957, blue: 0.902) // #FBF4E6
        case .moonlitIndigo:
            return Color(.sRGB, red: 0.047, green: 0.090, blue: 0.192) // #0C1731
        }
    }

    /// Opaque surface used by floating tooltips.
    var tooltipSurfaceColor: Color {
        surfaceColor
    }

    /// Whether this surface is light (drives text color inversion).
    var isLight: Bool {
        switch self {
        case .skin(let skin): return skin.spec.isLight
        case .paperWarm, .indexWhite, .sunlitParchment: return true
        case .terminalBlack, .deepIndigo, .moonlitIndigo: return false
        }
    }

    /// Retained as false across the 8 flagship themes for HubView compatibility until M5 cleanup.
    var usesMaterial: Bool { false }

    /// Primary body text color appropriate for this surface.
    var primaryTextColor: Color {
        switch self {
        case .sunlitParchment:
            return Color(.sRGB, red: 0.165, green: 0.114, blue: 0.071) // #2A1D12
        case .moonlitIndigo:
            return Color(.sRGB, red: 0.949, green: 0.961, blue: 0.980) // #F2F5FA
        default:
            return isLight ? Color.black.opacity(0.88) : Color.white.opacity(0.92)
        }
    }

    /// Secondary/label text color.
    var secondaryTextColor: Color {
        switch self {
        case .sunlitParchment:
            return Color(.sRGB, red: 0.420, green: 0.318, blue: 0.231) // #6B513B
        case .moonlitIndigo:
            return Color(.sRGB, red: 0.722, green: 0.780, blue: 0.878) // #B8C7E0
        default:
            return isLight ? Color.black.opacity(0.65) : Color.white.opacity(0.69)
        }
    }

    /// The subtle gradient pair applied to the outer background.
    func gradientColors() -> [Color] {
        let base = surfaceColor
        switch self {
        case .skin(let skin):
            return skin.spec.gradient
        case .terminalBlack:
            return [Color.black, Color(red: 0.01, green: 0.03, blue: 0.01)]
        case .deepIndigo, .paperWarm, .indexWhite:
            return [base, base]
        case .sunlitParchment:
            return [
                Color(.sRGB, red: 0.984, green: 0.957, blue: 0.902), // #FBF4E6
                Color(.sRGB, red: 0.953, green: 0.906, blue: 0.812), // #F3E7CF
            ]
        case .moonlitIndigo:
            return [
                Color(.sRGB, red: 0.047, green: 0.090, blue: 0.192), // #0C1731
                Color(.sRGB, red: 0.075, green: 0.133, blue: 0.259), // #132242
            ]
        }
    }
}

// MARK: - Hero header style

/// How the giant "$48.95 / today" header renders.
enum HeroMode {
    case terminalCRT        // Pure black + dense scanlines + green phosphor + cursor
    case nocturneCalm       // Carbon: flat graphite and copper rule
    case paperEditorial     // Cream, large serif display number, hairline rule
    case illustrated        // Index: archival white + accent hairline
    case celestial          // Surya / Soma atmospheric sky backdrop
    case skin(Skin)         // The skin draws its own hero (SkinHero)
}

// MARK: - Card style

/// How KPI cards and list rows render — fill, border, corner radius, shadow.
enum CardMode {
    case terminalPanel      // Terminal: black fill, green hairline border, mono
    case flatDark           // Carbon: flat graphite fill
    case paperHairline      // Paper: no fill, thin black hairline border, serif
    case indexPanel         // Index: crisp white, sharp corners, ink frame
    case solarPlate         // Surya: sunlit ivory plate, warm bronze hairline
    case lunarPlate         // Soma: nocturnal indigo plate, lunar cyan border
    case skin(Skin)         // The skin's own card (SkinCard)

    /// Corner radius — Terminal & Index go sharp; Celestial & Carbon stay refined.
    var cornerRadius: CGFloat {
        switch self {
        case .terminalPanel: return 4
        case .paperHairline: return 2
        case .indexPanel: return 0
        case .flatDark: return 3
        case .solarPlate: return 6
        case .lunarPlate: return 12
        case .skin(let skin): return skin.spec.cornerRadius
        }
    }
}

// MARK: - Per-theme typography

/// Font personality for a theme.
struct ThemeFonts {
    let heroDesign: Font.Design
    let heroWeight: Font.Weight
    let valueDesign: Font.Design
    let valueWeight: Font.Weight
    let labelDesign: Font.Design
    let bodyDesign: Font.Design

    func hero(size: CGFloat) -> Font {
        Font.system(size: size, weight: heroWeight, design: heroDesign)
    }
    func value(size: CGFloat) -> Font {
        Font.system(size: size, weight: valueWeight, design: valueDesign)
    }
    func label(size: CGFloat, weight: Font.Weight = .medium) -> Font {
        Font.system(size: size, weight: weight, design: labelDesign)
    }
    func body(size: CGFloat, weight: Font.Weight = .regular) -> Font {
        Font.system(size: size, weight: weight, design: bodyDesign)
    }
}
