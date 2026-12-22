// CardBackground.swift — theme-aware chrome drawn behind every KPI card.

import SwiftUI

/// Theme-driven card backdrop. Apply via `.background(CardBackground(...))`.
struct CardBackground: View {
    let role: Color
    let cardMode: CardMode
    let themeColors: ThemeColors

    var body: some View {
        let radius = cardMode.cornerRadius
        switch cardMode {
        case .skin(let skin):
            SkinCard(skin: skin, role: role)

        case .indexPanel:
            Rectangle().fill(Color.white)
                .overlay(Rectangle().strokeBorder(themeColors.primary.opacity(0.8), lineWidth: 1))

        case .flatDark:
            ZStack {
                RoundedRectangle(cornerRadius: radius).fill(Color(red: 0.10, green: 0.10, blue: 0.105))
                RoundedRectangle(cornerRadius: radius)
                    .strokeBorder(Color.white.opacity(0.16), lineWidth: 0.8)
            }

        case .terminalPanel:
            ZStack {
                RoundedRectangle(cornerRadius: radius).fill(Color.black)
                RoundedRectangle(cornerRadius: radius)
                    .strokeBorder(role.opacity(0.55), lineWidth: 0.8)
                CornerTicks(color: role, lineWidth: 0.8, tickSize: 4)
            }

        case .paperHairline:
            VStack(spacing: 0) {
                InkRule(weight: 2)
                Spacer(minLength: 0)
                InkRule(weight: 0.5, color: Broadsheet.ink.opacity(0.4))
            }

        case .solarPlate:
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .fill(Color(.sRGB, red: 0.996, green: 0.976, blue: 0.933)) // sunlit cream card
                .overlay(
                    RoundedRectangle(cornerRadius: radius, style: .continuous)
                        .strokeBorder(themeColors.accent.opacity(0.32), lineWidth: 0.85)
                )

        case .lunarPlate:
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .fill(
                    LinearGradient(
                        colors: [
                            Color(.sRGB, red: 0.075, green: 0.133, blue: 0.259),
                            Color(.sRGB, red: 0.055, green: 0.102, blue: 0.208),
                        ],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                )
                .overlay(
                    RoundedRectangle(cornerRadius: radius, style: .continuous)
                        .strokeBorder(themeColors.accent.opacity(0.28), lineWidth: 0.85)
                )
        }
    }
}

/// Four tiny L-shaped ticks at each corner of a card — reinforces Terminal's instrument-panel feel.
struct CornerTicks: View {
    let color: Color
    let lineWidth: CGFloat
    let tickSize: CGFloat

    var body: some View {
        GeometryReader { geo in
            Path { p in
                let s = tickSize
                let w = geo.size.width; let h = geo.size.height
                p.move(to: CGPoint(x: 3, y: s + 3)); p.addLine(to: CGPoint(x: 3, y: 3)); p.addLine(to: CGPoint(x: s + 3, y: 3))
                p.move(to: CGPoint(x: w - 3, y: s + 3)); p.addLine(to: CGPoint(x: w - 3, y: 3)); p.addLine(to: CGPoint(x: w - s - 3, y: 3))
                p.move(to: CGPoint(x: 3, y: h - s - 3)); p.addLine(to: CGPoint(x: 3, y: h - 3)); p.addLine(to: CGPoint(x: s + 3, y: h - 3))
                p.move(to: CGPoint(x: w - 3, y: h - s - 3)); p.addLine(to: CGPoint(x: w - 3, y: h - 3)); p.addLine(to: CGPoint(x: w - s - 3, y: h - 3))
            }
            .stroke(color, lineWidth: lineWidth)
        }
        .allowsHitTesting(false)
    }
}
