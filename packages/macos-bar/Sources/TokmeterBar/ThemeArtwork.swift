import SwiftUI

struct IllustrationBackground: View {
    let theme: AppTheme

    var body: some View {
        ZStack(alignment: .bottom) {
            theme.backgroundMode.surfaceColor
            switch theme {
            case .surya:
                AlmanacSky(solar: true)
            case .soma:
                AlmanacSky(solar: false)
            default:
                EmptyView()
            }
            Rectangle()
                .fill(theme.colors.accent.opacity(theme == .index ? 1 : 0.35))
                .frame(height: 1)
        }
        .accessibilityHidden(true)
    }
}

struct IndexMark: View {
    var body: some View {
        Canvas { context, size in
            let d = min(size.width, size.height) / 3
            for i in 0..<3 {
                for j in i..<3 {
                    let tile = CGRect(x: CGFloat(i) * d, y: CGFloat(j) * d, width: d, height: d)
                    context.fill(Path(tile.insetBy(dx: 0.5, dy: 0.5)), with: .foreground)
                }
            }
        }
        .accessibilityHidden(true)
    }
}

/// Precision geometric caliper / aperture mark for Carbon (`.nocturne`).
struct CarbonCaliperMark: View {
    let accent: Color
    let ink: Color

    var body: some View {
        Canvas { context, size in
            let d = min(size.width, size.height)
            let center = CGPoint(x: size.width / 2, y: size.height / 2)
            let outer = CGRect(x: center.x - d * 0.42, y: center.y - d * 0.42, width: d * 0.84, height: d * 0.84)
            let inner = CGRect(x: center.x - d * 0.18, y: center.y - d * 0.18, width: d * 0.36, height: d * 0.36)
            context.stroke(Path(ellipseIn: outer), with: .color(ink.opacity(0.45)), lineWidth: 1)
            context.stroke(Path(ellipseIn: inner), with: .color(accent), lineWidth: 1.5)
            var crosshair = Path()
            crosshair.move(to: CGPoint(x: center.x - d * 0.48, y: center.y))
            crosshair.addLine(to: CGPoint(x: center.x - d * 0.24, y: center.y))
            crosshair.move(to: CGPoint(x: center.x + d * 0.24, y: center.y))
            crosshair.addLine(to: CGPoint(x: center.x + d * 0.48, y: center.y))
            crosshair.move(to: CGPoint(x: center.x, y: center.y - d * 0.48))
            crosshair.addLine(to: CGPoint(x: center.x, y: center.y - d * 0.24))
            crosshair.move(to: CGPoint(x: center.x, y: center.y + d * 0.24))
            crosshair.addLine(to: CGPoint(x: center.x, y: center.y + d * 0.48))
            context.stroke(crosshair, with: .color(ink.opacity(0.6)), lineWidth: 0.9)
        }
        .accessibilityHidden(true)
    }
}

/// Static monospace terminal prompt + Braille sparkline badge for Terminal Hub header.
struct TerminalStatusBadge: View {
    let isLive: Bool
    let isActiveBurn: Bool
    let daily: [DailyUsage]
    let theme: AppTheme

    private static let brailleScale = ["⣀", "⣄", "⣤", "⣦", "⣶", "⣷", "⣿"]

    private var sparkline: String {
        let values = daily.suffix(8).map(\.cost)
        guard let maxVal = values.max(), maxVal > 0 else { return "⣀⣀⣤⣶⣤⣀" }
        return values.map { val in
            let idx = min(Self.brailleScale.count - 1, max(0, Int((val / maxVal) * Double(Self.brailleScale.count - 1))))
            return Self.brailleScale[idx]
        }.joined()
    }

    var body: some View {
        HStack(spacing: 10) {
            Text(">_")
                .font(.system(size: 13, weight: .bold, design: .monospaced))
                .foregroundColor(theme.colors.secondary)
            Text(sparkline)
                .font(.system(size: 12, weight: .regular, design: .monospaced))
                .foregroundColor(theme.colors.accent)
            Text(isActiveBurn ? "BURN" : (isLive ? "LIVE" : "IDLE"))
                .font(.system(size: 9, weight: .bold, design: .monospaced))
                .tracking(1.2)
                .foregroundColor(isActiveBurn ? theme.costInk : theme.colors.secondary)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: 4)
                .fill(Color.black)
                .overlay(
                    RoundedRectangle(cornerRadius: 4)
                        .strokeBorder(theme.colors.secondary.opacity(0.45), lineWidth: 0.8)
                )
        )
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Terminal status: \(isActiveBurn ? "active burn" : (isLive ? "live" : "idle"))")
    }
}
