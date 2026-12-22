// HeroBackground.swift — theme-specific hero backdrops for the 8 flagship themes.

import SwiftUI

struct HeroBackground: View {
    let theme: AppTheme
    let breathToggle: Bool
    var isVisible: Bool = true

    private var c: ThemeColors { theme.colors }

    var body: some View {
        switch theme.heroMode {
        case .illustrated:    IllustrationBackground(theme: theme)
        case .celestial:      CelestialHeroSky(solar: theme == .surya)
        case .nocturneCalm:   nocturne
        case .terminalCRT:    terminal
        case .paperEditorial: paper
        case .skin:           Color.clear
        }
    }

    // MARK: - Carbon (legacy Nocturne identifier)

    private var nocturne: some View {
        ZStack(alignment: .bottomLeading) {
            Color(red: 0.105, green: 0.105, blue: 0.11)
            Rectangle().fill(c.secondary.opacity(0.16)).frame(height: 1)
        }
    }

    // MARK: - Terminal

    private var terminal: some View {
        ZStack {
            Color.black
            GeometryReader { geo in
                Path { p in
                    let count = Int(geo.size.height / 2)
                    for i in 0..<count {
                        let y = CGFloat(i) * 2
                        p.move(to: CGPoint(x: 0, y: y))
                        p.addLine(to: CGPoint(x: geo.size.width, y: y))
                    }
                }
                .stroke(c.secondary.opacity(0.08), lineWidth: 0.5)
            }
            .allowsHitTesting(false)
            RadialGradient(
                colors: [c.secondary.opacity(0.18), Color.clear],
                center: .bottomLeading, startRadius: 10, endRadius: 220
            )
            RadialGradient(
                colors: [Color.clear, Color.black.opacity(0.50)],
                center: .center, startRadius: 60, endRadius: 260
            )
            .blendMode(.multiply)
        }
    }

    // MARK: - Paper

    private var paper: some View {
        ZStack {
            Color(red: 0.962, green: 0.943, blue: 0.904)
            GeometryReader { geo in
                Path { p in
                    p.move(to: CGPoint(x: 18, y: 40))
                    p.addLine(to: CGPoint(x: geo.size.width - 18, y: 40))
                }
                .stroke(Color.black.opacity(0.16), lineWidth: 0.5)
            }
            LinearGradient(
                colors: [
                    Color(red: 0.97, green: 0.95, blue: 0.91),
                    Color(red: 0.94, green: 0.92, blue: 0.87),
                ],
                startPoint: .topLeading, endPoint: .bottomTrailing
            )
            .blendMode(.multiply).opacity(0.5)
        }
    }
}

private struct CelestialHeroSky: View {
    let solar: Bool
    @ObservedObject private var clock: DayClock = .shared

    var body: some View {
        AlmanacSky(solar: solar, light: clock.light)
    }
}
