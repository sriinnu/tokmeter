// Theme.swift — curated 8-theme flagship system for TokmeterBar.
//
// Four curated pairs:
//   - Pro Dark:        Terminal (default), Carbon (rawValue: "nocturne")
//   - Editorial Light: Paper, Index
//   - Instruments:     Deck, Rams
//   - Celestial:       Surya, Soma
//
// Retired theme identifiers stored in UserDefaults migrate automatically via
// `legacyRawThemeMap` and `AppTheme.migrateStoredPreference(_:)`.

import SwiftUI

// MARK: - Color roles

/// Six semantic color roles used everywhere in the UI.
struct ThemeColors {
    let primary: Color      // Hero gradient start, dominant tone
    let secondary: Color    // Hero gradient middle, primary data emphasis
    let accent: Color       // Bright accent, chart lines, links
    let highlight: Color    // Monetary/cost color (amber/gold family)
    let warm: Color         // Gradient end, bar fill, sparkline area
    let tertiary: Color     // Streak / third stat card
}

// MARK: - Semantic status colors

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

enum AppTheme: RawRepresentable, CaseIterable, Identifiable, Equatable, Hashable {
    typealias RawValue = String

    // Pro Dark
    case terminal
    case nocturne   // Carbon
    // Editorial Light
    case paper
    case index
    // Instruments (Skins)
    case deck
    case rams
    // Celestial
    case surya
    case soma

    static let defaultTheme: AppTheme = .terminal

    var rawValue: String {
        switch self {
        case .terminal: return "terminal"
        case .nocturne: return "nocturne"
        case .paper:    return "paper"
        case .index:    return "index"
        case .deck:     return "deck"
        case .rams:     return "rams"
        case .surya:    return "surya"
        case .soma:     return "soma"
        }
    }

    /// Migration table mapping both active flagship raw values and all retired
    /// theme identifiers to one of the 8 flagship themes.
    static let legacyRawThemeMap: [String: AppTheme] = [
        "terminal": .terminal,
        "hud": .terminal,
        "blueprint": .terminal,
        "nocturne": .nocturne,
        "nebula": .nocturne,
        "aurora": .nocturne,
        "paper": .paper,
        "daylight": .paper,
        "noise": .paper,
        "mint": .paper,
        "index": .index,
        "bloom": .index,
        "orbit": .index,
        "glass": .index,
        "passbook": .index,
        "deck": .deck,
        "pump": .deck,
        "rams": .rams,
        "meter": .rams,
        "surya": .surya,
        "soma": .soma,
        "synthwave": .soma,
    ]

    static func resolveIfKnown(rawValue: String) -> AppTheme? {
        let normalized = rawValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return legacyRawThemeMap[normalized]
    }

    static func resolve(rawValue: String) -> AppTheme {
        resolveIfKnown(rawValue: rawValue) ?? .defaultTheme
    }

    init?(rawValue: String) {
        guard let resolved = Self.resolveIfKnown(rawValue: rawValue) else { return nil }
        self = resolved
    }

    struct Family: Identifiable {
        let id: String
        let themes: [AppTheme]
    }

    static let families = [
        Family(id: "Pro Dark", themes: [.terminal, .nocturne]),
        Family(id: "Editorial Light", themes: [.paper, .index]),
        Family(id: "Instruments", themes: [.deck, .rams]),
        Family(id: "Celestial", themes: [.surya, .soma]),
    ]
    static let allCases = families.flatMap(\.themes)

    /// Flagship identity for compatibility with existing callers/tests.
    var pickerCase: AppTheme { self }

    /// Rewrite a stored legacy/retired theme string to its flagship replacement.
    /// Run once at launch before `@AppStorage("appTheme")` binds.
    static func migrateStoredPreference(_ defaults: UserDefaults = .standard) {
        guard let raw = defaults.string(forKey: "appTheme"),
              let resolved = resolveIfKnown(rawValue: raw),
              resolved.rawValue != raw else { return }
        defaults.set(resolved.rawValue, forKey: "appTheme")
    }

    var id: String { rawValue }

    var celestial: Bool { self == .surya || self == .soma }

    var displayName: String {
        if let skin { return skin.spec.displayName }
        switch self {
        case .terminal: return "Terminal"
        case .nocturne: return "Carbon"
        case .paper:    return "Paper"
        case .index:    return "Index"
        case .deck, .rams: return skin!.spec.displayName
        case .surya:    return "Surya"
        case .soma:     return "Soma"
        }
    }

    var tagline: String {
        if let skin { return skin.spec.tagline }
        switch self {
        case .terminal: return "Phosphor console"
        case .nocturne: return "Obsidian precision"
        case .paper:    return "Daily broadsheet"
        case .index:    return "Archival folio"
        case .deck, .rams: return skin!.spec.tagline
        case .surya:    return "Sunlit sanctuary"
        case .soma:     return "Moonlit indigo"
        }
    }

    var icon: String {
        if let skin { return skin.spec.icon }
        switch self {
        case .terminal: return "terminal.fill"
        case .nocturne: return "square.stack.3d.up.fill"
        case .paper:    return "doc.text.fill"
        case .index:    return "square.grid.3x3.fill"
        case .deck, .rams: return skin!.spec.icon
        case .surya:    return "sun.max.fill"
        case .soma:     return "moon.stars.fill"
        }
    }

    /// Whether the hero uses monospaced digits.
    var monoHero: Bool {
        self == .terminal
    }

    var backgroundMode: BackgroundMode {
        if let skin { return .skin(skin) }
        switch self {
        case .terminal: return .terminalBlack
        case .nocturne: return .deepIndigo
        case .paper:    return .paperWarm
        case .index:    return .indexWhite
        case .deck, .rams: return .skin(skin!)
        case .surya:    return .sunlitParchment
        case .soma:     return .moonlitIndigo
        }
    }

    var heroMode: HeroMode {
        if let skin { return .skin(skin) }
        switch self {
        case .terminal: return .terminalCRT
        case .nocturne: return .nocturneCalm
        case .paper:    return .paperEditorial
        case .index:    return .illustrated
        case .deck, .rams: return .skin(skin!)
        case .surya, .soma: return .celestial
        }
    }

    var cardMode: CardMode {
        if let skin { return .skin(skin) }
        switch self {
        case .terminal: return .terminalPanel
        case .nocturne: return .flatDark
        case .paper:    return .paperHairline
        case .index:    return .indexPanel
        case .deck, .rams: return .skin(skin!)
        case .surya:    return .solarPlate
        case .soma:     return .lunarPlate
        }
    }

    /// Opaque monetary ink with >= 4.5:1 contrast on each theme's surface.
    var costInk: Color {
        if let skin { return skin.spec.costInk }
        switch self {
        case .paper:    return Broadsheet.ink
        case .index:    return colors.highlight
        case .nocturne: return Color(.sRGB, red: 1.0, green: 0.72, blue: 0.51)
        case .surya:    return Color(.sRGB, red: 0.280, green: 0.120, blue: 0.005) // #471F01 deep espresso saffron
        case .soma:     return Color(.sRGB, red: 0.960, green: 0.914, blue: 0.784) // #F5E9C8 lunar ivory
        default:
            return backgroundMode.isLight
                ? Color(.sRGB, red: 0.29, green: 0.13, blue: 0.005)
                : Color(.sRGB, red: 1.0, green: 0.82, blue: 0.42)
        }
    }

    /// Fill for selected chips and icon tiles that carry text or a glyph.
    var selectedFill: [Color] {
        backgroundMode.isLight ? [colors.primary, colors.secondary] : [colors.secondary, colors.accent]
    }

    /// Text/glyph colour on `selectedFill`.
    var onSelectedInk: Color {
        backgroundMode.isLight ? .white : Color.black.opacity(0.85)
    }

    /// Bar/chart gradient stops that stay legible on both light and dark surfaces.
    var barGradientColors: [Color] {
        backgroundMode.isLight
            ? [colors.primary, colors.secondary, colors.warm]
            : [colors.secondary, colors.accent, colors.warm]
    }

    /// Type personality for each role.
    var fonts: ThemeFonts {
        if let skin { return skin.spec.fonts }
        switch self {
        case .terminal:
            return ThemeFonts(heroDesign: .monospaced, heroWeight: .regular,
                              valueDesign: .monospaced, valueWeight: .regular,
                              labelDesign: .monospaced, bodyDesign: .monospaced)
        case .nocturne:
            return ThemeFonts(heroDesign: .monospaced, heroWeight: .semibold,
                              valueDesign: .monospaced, valueWeight: .semibold,
                              labelDesign: .default, bodyDesign: .default)
        case .paper:
            return ThemeFonts(heroDesign: .serif, heroWeight: .bold,
                              valueDesign: .serif, valueWeight: .bold,
                              labelDesign: .default, bodyDesign: .default)
        case .index:
            return ThemeFonts(heroDesign: .default, heroWeight: .black,
                              valueDesign: .default, valueWeight: .bold,
                              labelDesign: .default, bodyDesign: .default)
        case .deck, .rams:
            return skin!.spec.fonts
        case .surya:
            return ThemeFonts(heroDesign: .serif, heroWeight: .bold,
                              valueDesign: .serif, valueWeight: .semibold,
                              labelDesign: .monospaced, bodyDesign: .default)
        case .soma:
            return ThemeFonts(heroDesign: .serif, heroWeight: .medium,
                              valueDesign: .rounded, valueWeight: .semibold,
                              labelDesign: .rounded, bodyDesign: .default)
        }
    }

    /// Six-role color palette per theme (ThemePalettes.swift).
    var colors: ThemeColors { palette }
}
