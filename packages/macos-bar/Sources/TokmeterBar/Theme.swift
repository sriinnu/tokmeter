// Theme.swift — complete theme system for the menubar popover.
//
// Each theme is a full visual language, not just a palette. It defines:
//   - six semantic color roles (primary/secondary/accent/highlight/warm/tertiary)
//   - a background surface mode (dark, light cream, deep indigo, etc)
//   - a hero header mode (gradient, calm, horizon, scanlines)
//   - a card rendering mode (glossy, flat, paper, neon-outlined, HUD panel)
//   - a typography hint (monospaced hero for HUD, rounded for the rest)
//
// Switching a theme re-dresses every surface without changing any view logic.
// The user picks a theme in Settings; persisted via @AppStorage("appTheme").
//
// Picker groups below are shared with Hub settings.

import SwiftUI

// MARK: - Color roles

/// Six semantic color roles used everywhere in the UI. Each theme provides
/// its own values so changing themes re-tints the entire popover.
struct ThemeColors {
    let primary: Color      // Hero gradient start, dominant tone
    let secondary: Color    // Hero gradient middle, primary data emphasis
    let accent: Color       // Bright accent, chart lines, links
    let highlight: Color    // Monetary/cost color (amber/gold family)
    let warm: Color         // Gradient end, bar fill, sparkline area
    let tertiary: Color     // Streak / third stat card
}

// MARK: - Semantic status colors

/// Resolve from the selected theme, independently of the menu window's native
/// appearance. MenuBarExtra can retain Dark Aqua while displaying light Glass.
extension AppTheme {
    /// Shared burn-rate status for the popup, Hub tile, and sidebar badge.
    func burnRateColor(_ costPerHour: Double) -> Color {
        if costPerHour >= 20 { return statusDanger }
        if costPerHour >= 10 { return statusWarning }
        return statusSuccess
    }

    var statusDanger: Color {
        backgroundMode.isLight
            ? Color(.sRGB, red: 0.35, green: 0.025, blue: 0.04)
            : Color(.sRGB, red: 0.96, green: 0.42, blue: 0.42)
    }

    var statusWarning: Color {
        backgroundMode.isLight
            ? Color(.sRGB, red: 0.29, green: 0.13, blue: 0.005)
            : Color(.sRGB, red: 0.95, green: 0.70, blue: 0.30)
    }

    var statusSuccess: Color {
        backgroundMode.isLight
            ? Color(.sRGB, red: 0.025, green: 0.205, blue: 0.10)
            : Color(.sRGB, red: 0.13, green: 0.80, blue: 0.47)
    }
}

// MARK: - Theme enum

enum AppTheme: String, CaseIterable, Identifiable {
    case nebula // Prism; retain the stored identifier for existing preferences.
    case nocturne // Carbon; keep the stored identifier for existing preferences.
    case daylight
    case synthwave
    case hud
    case terminal
    case paper
    case orbit, bloom, index
    case glass
    case aurora // Lagoon; keep the stored identifier for existing preferences.
    case blueprint
    case noise
    case mint
    // Skins (Skins.swift): metaphor themes, one file each.
    case meter
    case pump
    case rams
    case deck
    case passbook

    static let defaultTheme: AppTheme = .terminal

    struct Family: Identifiable {
        let id: String
        let themes: [AppTheme]
    }

    // Classics stay selectable. A saved theme is never replaced by a new design.
    static let families = [
        Family(id: "Dark", themes: [.terminal, .nebula, .aurora, .nocturne]),
        Family(id: "Light", themes: [.paper, .glass]),
        Family(id: "Illustrated", themes: [.orbit, .bloom, .index]),
        Family(id: "Instruments", themes: [.deck, .rams]),
        Family(id: "Classics", themes: [.meter, .pump, .passbook]),
    ]
    static let allCases = families.flatMap(\.themes)

    /// The visible theme a retired one maps to. A stored hidden theme kept
    /// rendering (its code paths still exist) while the picker showed nothing
    /// selected, so users were stuck on a look they couldn't see or leave.
    var pickerCase: AppTheme {
        switch self {
        case .daylight, .mint, .blueprint: return .paper
        case .hud, .synthwave: return .terminal
        case .noise: return .nebula
        default: return self
        }
    }

    /// Rewrite a stored hidden theme to its visible replacement. Run once at
    /// launch, before any @AppStorage("appTheme") reader renders.
    static func migrateStoredPreference(_ defaults: UserDefaults = .standard) {
        guard let raw = defaults.string(forKey: "appTheme"),
              let stored = AppTheme(rawValue: raw),
              stored.pickerCase != stored else { return }
        defaults.set(stored.pickerCase.rawValue, forKey: "appTheme")
    }

    var id: String { rawValue }

    var displayName: String {
        if let skin { return skin.spec.displayName }
        switch self {
        case .meter, .pump, .rams, .deck, .passbook: return skin!.spec.displayName
        case .orbit:     return "Orbit"
        case .bloom:     return "Bloom"
        case .index:     return "Index"
        case .nebula:    return "Prism"
        case .nocturne:  return "Carbon"
        case .daylight:  return "Daylight"
        case .synthwave: return "Synthwave"
        case .hud:       return "HUD"
        case .terminal:  return "Terminal"
        case .paper:     return "Paper"
        case .glass:     return "Glass"
        case .aurora:    return "Lagoon"
        case .blueprint: return "Blueprint"
        case .noise:     return "Noise"
        case .mint:      return "Mint"
        }
    }

    var tagline: String {
        if let skin { return skin.spec.tagline }
        switch self {
        case .meter, .pump, .rams, .deck, .passbook: return skin!.spec.tagline
        case .orbit:     return "Cobalt arcs"
        case .bloom:     return "Rose petals"
        case .index:     return "Swiss grid"
        case .nebula:    return "Cut violet glass"
        case .nocturne:  return "Copper & graphite"
        case .daylight:  return "Cream daytime view"
        case .synthwave: return "Retrofuture neon"
        case .hud:       return "Tactical panel"
        case .terminal:  return "Phosphor console"
        case .paper:     return "Daily broadsheet"
        case .glass:     return "Frosted glass"
        case .aurora:    return "Mint & deep teal"
        case .blueprint: return "Drafting paper, cyan grid"
        case .noise:     return "Neobrutalist canary yellow"
        case .mint:      return "Warm peach + lime accent"
        }
    }

    var icon: String {
        if let skin { return skin.spec.icon }
        switch self {
        case .meter, .pump, .rams, .deck, .passbook: return skin!.spec.icon
        case .orbit:     return "circle.dashed"
        case .bloom:     return "camera.macro"
        case .index:     return "square.grid.3x3.fill"
        case .nebula:    return "diamond.fill"
        case .nocturne:  return "square.stack.3d.up.fill"
        case .daylight:  return "sun.max.fill"
        case .synthwave: return "sunrise.fill"
        case .hud:       return "scope"
        case .terminal:  return "terminal.fill"
        case .paper:     return "doc.text.fill"
        case .glass:     return "circle.lefthalf.filled"
        case .aurora:    return "water.waves"
        case .blueprint: return "ruler.fill"
        case .noise:     return "exclamationmark.octagon.fill"
        case .mint:      return "leaf.fill"
        }
    }

    /// Convenience: whether the hero uses monospaced digits (HUD + Terminal +
    /// Blueprint). Kept so the view has a quick readability signal.
    var monoHero: Bool {
        switch self {
        case .hud, .terminal, .blueprint: return true
        default: return false
        }
    }

    var backgroundMode: BackgroundMode {
        if let skin { return .skin(skin) }
        switch self {
        case .meter, .pump, .rams, .deck, .passbook: return .skin(skin!)
        case .orbit:     return .orbitNight
        case .bloom:     return .bloomRose
        case .index:     return .indexWhite
        case .nebula:    return .darkGradient
        case .nocturne:  return .deepIndigo
        case .daylight:  return .lightCream
        case .synthwave: return .deepMagenta
        case .hud:       return .tactical
        case .terminal:  return .terminalBlack
        case .paper:     return .paperWarm
        case .glass:     return .glassBlur
        case .aurora:    return .auroraDrift
        case .blueprint: return .blueprintGrid
        case .noise:     return .noiseYellow
        case .mint:      return .mintPeach
        }
    }

    var heroMode: HeroMode {
        if let skin { return .skin(skin) }
        switch self {
        case .meter, .pump, .rams, .deck, .passbook: return .skin(skin!)
        case .orbit, .bloom, .index: return .illustrated
        case .nebula:    return .nebulaGradient
        case .nocturne:  return .nocturneCalm
        case .daylight:  return .daylightSoft
        case .synthwave: return .synthwaveHorizon
        case .hud:       return .hudScanlines
        case .terminal:  return .terminalCRT
        case .paper:     return .paperEditorial
        case .glass:     return .glassMaterial
        case .aurora:    return .auroraDrift
        case .blueprint: return .blueprintTechnical
        case .noise:     return .noiseBrutal
        case .mint:      return .mintEditorial
        }
    }

    var cardMode: CardMode {
        if let skin { return .skin(skin) }
        switch self {
        case .meter, .pump, .rams, .deck, .passbook: return .skin(skin!)
        case .orbit:     return .orbitPanel
        case .bloom:     return .bloomPanel
        case .index:     return .indexPanel
        case .nebula:    return .glossyDark
        case .nocturne:  return .flatDark
        case .daylight:  return .lightPaper
        case .synthwave: return .neonOutlined
        case .hud:       return .hudPanel
        case .terminal:  return .terminalPanel
        case .paper:     return .paperHairline
        case .glass:     return .glassFrost
        case .aurora:    return .auroraGlass
        case .blueprint: return .blueprintFrame
        case .noise:     return .noiseStuck
        case .mint:      return .mintHairline
        }
    }

    /// Opaque monetary ink with contrast on each theme's light or dark surface.
    var costInk: Color {
        if let skin { return skin.spec.costInk }
        if self == .paper { return Broadsheet.ink }
        if self == .orbit || self == .bloom || self == .index { return colors.highlight }
        if self == .nocturne { return Color(.sRGB, red: 1.0, green: 0.72, blue: 0.51) }
        if self == .aurora { return Color(.sRGB, red: 1.0, green: 0.75, blue: 0.64) }
        return backgroundMode.isLight
            ? Color(.sRGB, red: 0.29, green: 0.13, blue: 0.005)
            : Color(.sRGB, red: 1.0, green: 0.82, blue: 0.42)
    }

    /// Fill for selected chips and icon tiles that carry text or a glyph.
    /// Dark themes used to fade primary (dark) into secondary (their light
    /// data colour) under white ink, so the light end failed contrast: about
    /// 1.3:1 on Terminal's phosphor. Dark themes now select in their light
    /// data colours under dark ink (inverse video, which suits Terminal);
    /// light themes keep the dark ink fill under white.
    var selectedFill: [Color] {
        backgroundMode.isLight ? [colors.primary, colors.secondary] : [colors.secondary, colors.accent]
    }

    /// Text/glyph colour on `selectedFill`.
    var onSelectedInk: Color {
        backgroundMode.isLight ? .white : Color.black.opacity(0.85)
    }

    /// Bar/chart gradient stops that stay legible on both light and dark surfaces.
    /// Avoids `colors.primary` on dark themes because it often holds the dark backdrop hue.
    var barGradientColors: [Color] {
        backgroundMode.isLight
            ? [colors.primary, colors.secondary, colors.warm]
            : [colors.secondary, colors.accent, colors.warm]
    }

    /// Type personality for each role. The view reads this to pick fonts.
    var fonts: ThemeFonts {
        if let skin { return skin.spec.fonts }
        switch self {
        case .meter, .pump, .rams, .deck, .passbook: return skin!.spec.fonts
        case .orbit:
            return ThemeFonts(heroDesign: .rounded, heroWeight: .semibold,
                              valueDesign: .rounded, valueWeight: .bold,
                              labelDesign: .monospaced, bodyDesign: .default)
        case .bloom:
            return ThemeFonts(heroDesign: .serif, heroWeight: .medium,
                              valueDesign: .rounded, valueWeight: .semibold,
                              labelDesign: .rounded, bodyDesign: .rounded)
        case .index:
            return ThemeFonts(heroDesign: .default, heroWeight: .black,
                              valueDesign: .default, valueWeight: .bold,
                              labelDesign: .default, bodyDesign: .default)
        case .nebula:
            return ThemeFonts(heroDesign: .default, heroWeight: .bold,
                              valueDesign: .default, valueWeight: .bold,
                              labelDesign: .default, bodyDesign: .default)
        case .nocturne:
            return ThemeFonts(heroDesign: .monospaced, heroWeight: .semibold,
                              valueDesign: .monospaced, valueWeight: .semibold,
                              labelDesign: .default, bodyDesign: .default)
        case .daylight:
            return ThemeFonts(heroDesign: .default,    heroWeight: .bold,
                              valueDesign: .default,   valueWeight: .bold,
                              labelDesign: .default,   bodyDesign: .default)
        case .synthwave:
            // SF default with heavy weight reads "digital display" better than rounded
            return ThemeFonts(heroDesign: .default,    heroWeight: .heavy,
                              valueDesign: .default,   valueWeight: .heavy,
                              labelDesign: .rounded,   bodyDesign: .rounded)
        case .hud:
            return ThemeFonts(heroDesign: .monospaced, heroWeight: .bold,
                              valueDesign: .monospaced, valueWeight: .bold,
                              labelDesign: .monospaced, bodyDesign: .monospaced)
        case .terminal:
            // Terminal uses regular weight mono everywhere — CRT readability, not bold
            return ThemeFonts(heroDesign: .monospaced, heroWeight: .regular,
                              valueDesign: .monospaced, valueWeight: .regular,
                              labelDesign: .monospaced, bodyDesign: .monospaced)
        case .paper:
            // Serif display numbers; clean sans for labels and body (editorial dual-font)
            return ThemeFonts(heroDesign: .serif,      heroWeight: .bold,
                              valueDesign: .serif,     valueWeight: .bold,
                              labelDesign: .default,   bodyDesign: .default)
        case .glass:
            return ThemeFonts(heroDesign: .default,    heroWeight: .medium,
                              valueDesign: .default,   valueWeight: .semibold,
                              labelDesign: .default,   bodyDesign: .default)
        case .aurora:
            // Lagoon: rounded values and clear body labels.
            return ThemeFonts(heroDesign: .rounded,    heroWeight: .semibold,
                              valueDesign: .rounded,   valueWeight: .semibold,
                              labelDesign: .rounded,   bodyDesign: .rounded)
        case .blueprint:
            // Mono digits + serif labels = drafting/technical-document feel
            return ThemeFonts(heroDesign: .monospaced, heroWeight: .bold,
                              valueDesign: .monospaced, valueWeight: .bold,
                              labelDesign: .serif,      bodyDesign: .default)
        case .noise:
            // Heavy black sans across the board — neobrutalist commits to
            // weight, not contrast tricks. Hero numbers hit like headlines.
            return ThemeFonts(heroDesign: .default,    heroWeight: .black,
                              valueDesign: .default,   valueWeight: .heavy,
                              labelDesign: .default,   bodyDesign: .default)
        case .mint:
            // Editorial: serif hero (display-y), default sans for labels and
            // body. Friendly, warm, considered.
            return ThemeFonts(heroDesign: .serif,      heroWeight: .semibold,
                              valueDesign: .default,   valueWeight: .semibold,
                              labelDesign: .default,   bodyDesign: .default)
        }
    }

    /// Six-role color palette per theme. Defined in ThemePalettes.swift to
    /// keep this file focused on structure + personality; the palettes are
    /// just data values that are likely to be tweaked independently.
    var colors: ThemeColors { palette }
}
