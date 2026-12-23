// Skins.swift — instrument themes that change the metaphor, not just the chrome.
//
// `Deck` (reel-to-reel tape transport) and `Rams` (Braun calculator/chronograph)
// implement `SkinSpec` and `SkinFooterSpec`.

import SwiftUI

enum Skin: String, CaseIterable {
    case rams, deck

    var spec: any SkinSpec.Type {
        switch self {
        case .rams: return RamsSkin.self
        case .deck: return DeckSkin.self
        }
    }
}

protocol SkinSpec {
    static var displayName: String { get }
    static var tagline: String { get }
    /// SF Symbol for the picker swatch.
    static var icon: String { get }
    static var palette: ThemeColors { get }
    /// Flat popover surface. Also used by the Settings sheet and the Hub.
    static var surface: Color { get }
    static var isLight: Bool { get }
    /// Outer background gradient; return `[surface, surface]` for flat.
    static var gradient: [Color] { get }
    static var fonts: ThemeFonts { get }
    /// Opaque ink for money, >= 4.5:1 on `surface`.
    static var costInk: Color { get }
    static var cornerRadius: CGFloat { get }

    @MainActor static func weekChart(days: [DailyUsage], style: WeekChartStyle, theme: AppTheme) -> AnyView?
    @MainActor static func modelTabs(showToday: Binding<Bool>, theme: AppTheme) -> AnyView?
    @MainActor static func disclosureLabel(expanded: Bool, theme: AppTheme) -> AnyView?
    @MainActor static func footnote(_ text: String, theme: AppTheme) -> AnyView?
}

extension AppTheme {
    var skin: Skin? {
        switch self {
        case .rams: return .rams
        case .deck: return .deck
        default: return nil
        }
    }
}

// MARK: - Hook data

/// One all-time ledger row, computed once by StatsGrid.
struct LedgerRowData: Identifiable {
    let id: String
    let name: String
    let note: String
    let value: String
    /// Non-nil only when the reading needs attention (hot pace).
    var alert: Color? = nil
    let trend: RecordedDayTrend?
    let spark: [Double]
    let sparkDays: [DailyUsage]
    let isWarming: Bool
}

/// One model row, computed by ModelsSection.
struct ModelRowData {
    let model: ModelUsage
    let name: String
    /// Provider, shown only when two providers serve the same model name.
    let provider: String?
    /// Cost relative to the costliest row, 0…1.
    let share: Double
    /// No priceable usage: show "n/a", not $0.00.
    let activityOnly: Bool
    /// Tooltip with tokens, cost and token mix.
    let help: String
}

// MARK: - Dispatch

struct SkinHero: View {
    let skin: Skin
    let header: HeroHeader

    var body: some View {
        switch skin {
        case .rams: RamsSkin.Hero(header: header)
        case .deck: DeckSkin.Hero(header: header)
        }
    }
}

struct SkinSignals: View {
    let skin: Skin
    let items: [SignalsRibbon.Item]
    let theme: AppTheme

    var body: some View {
        switch skin {
        case .rams: RamsSkin.Signals(items: items, theme: theme)
        case .deck: DeckSkin.Signals(items: items, theme: theme)
        }
    }
}

struct SkinLedger: View {
    let skin: Skin
    let rows: [LedgerRowData]
    let theme: AppTheme
    var isVisible: Bool = true

    var body: some View {
        switch skin {
        case .rams: RamsSkin.Ledger(rows: rows, theme: theme, isVisible: isVisible)
        case .deck: DeckSkin.Ledger(rows: rows, theme: theme, isVisible: isVisible)
        }
    }
}

struct SkinSectionHead: View {
    let skin: Skin
    let label: String
    let count: Int
    let theme: AppTheme

    var body: some View {
        switch skin {
        case .rams: RamsSkin.SectionHead(label: label, count: count, theme: theme)
        case .deck: DeckSkin.SectionHead(label: label, count: count, theme: theme)
        }
    }
}

struct SkinModelRow: View {
    let skin: Skin
    let row: ModelRowData
    let theme: AppTheme

    var body: some View {
        switch skin {
        case .rams: RamsSkin.ModelRow(row: row, theme: theme)
        case .deck: DeckSkin.ModelRow(row: row, theme: theme)
        }
    }
}

struct SkinProjectRow: View {
    let skin: Skin
    let project: ProjectData
    let theme: AppTheme
    var showDivider: Bool = true
    var canExpand: Bool = false
    var expanded: Bool = false

    var body: some View {
        switch skin {
        case .rams: RamsSkin.ProjectRow(project: project, theme: theme, showDivider: showDivider, canExpand: canExpand, expanded: expanded)
        case .deck: DeckSkin.ProjectRow(project: project, theme: theme, showDivider: showDivider, canExpand: canExpand, expanded: expanded)
        }
    }
}

struct SkinProjectDivider: View {
    let skin: Skin

    var body: some View {
        switch skin {
        case .rams: RamsSkin.ProjectDivider()
        case .deck: DeckSkin.ProjectDivider()
        }
    }
}

struct SkinCard: View {
    let skin: Skin
    let role: Color

    var body: some View {
        switch skin {
        case .rams: RamsSkin.Card(role: role)
        case .deck: DeckSkin.Card(role: role)
        }
    }
}
