import SwiftUI

struct IllustrationBackground: View {
    let theme: AppTheme
    var body: some View {
        ZStack(alignment: .bottom) {
            theme.backgroundMode.surfaceColor
            switch theme {
            case .orbit:
                RadialGradient(colors: [Color.indigo.opacity(0.38), .clear],
                               center: .leading, startRadius: 0, endRadius: 215)
            case .bloom:
                LinearGradient(colors: [.white.opacity(0.35), .pink.opacity(0.09)],
                               startPoint: .leading, endPoint: .trailing)
            default: EmptyView()
            }
            Rectangle().fill(theme.colors.accent.opacity(theme == .index ? 1 : 0.3)).frame(height: 1)
        }.accessibilityHidden(true)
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
        }.accessibilityHidden(true)
    }
}

struct TidalLines: View {
    let color: Color
    var body: some View {
        Canvas { context, size in
            for i in 0...8 {
                let step = CGFloat(i)
                let y = size.height - step * 1.8
                var line = Path()
                line.move(to: CGPoint(x: 0, y: y))
                line.addCurve(to: CGPoint(x: size.width, y: y - 16 + step * 2),
                              control1: CGPoint(x: size.width * 0.45, y: y + 34),
                              control2: CGPoint(x: size.width * 0.58, y: y - 32 + step * 2))
                context.stroke(line, with: .color(color.opacity(0.45 - step * 0.035)), lineWidth: 0.8)
            }
        }.clipped().accessibilityHidden(true)
    }
}

struct OrbitalArt: View {
    var body: some View {
        Canvas { context, size in
            let unit = min(size.width, size.height) / 82
            context.translateBy(x: size.width / 2, y: size.height / 2)
            context.scaleBy(x: unit, y: unit)
            for (x, y) in [(-37.0, -17.0), (25, -31), (11, 34), (-29, 22), (40, 4), (-11, -34)] {
                context.fill(Path(ellipseIn: CGRect(x: x, y: y, width: 1.6, height: 1.6)), with: .color(.white))
            }
            context.rotate(by: .degrees(-32))
            for (radius, color) in [(39.0, Color.cyan), (29, .white), (20, .purple)] {
                let ring = CGRect(x: -radius, y: -radius * 0.72, width: radius * 2, height: radius * 1.44)
                context.stroke(Path(ellipseIn: ring), with: .color(color.opacity(0.75)), lineWidth: 0.9)
            }
            context.fill(Path(ellipseIn: CGRect(x: 35, y: -4, width: 8, height: 8)), with: .color(.cyan))
            context.fill(Path(ellipseIn: CGRect(x: -3, y: 18, width: 6, height: 6)), with: .color(.white))
            context.fill(Path(ellipseIn: CGRect(x: -13, y: -13, width: 26, height: 26)),
                         with: .linearGradient(Gradient(colors: [.white, .cyan, .indigo]),
                                               startPoint: CGPoint(x: 2, y: -14), endPoint: CGPoint(x: 0, y: 11)))
        }.accessibilityHidden(true)
    }
}

struct BloomArt: View {
    var body: some View {
        Canvas { context, size in
            let unit = min(size.width, size.height) / 82
            context.translateBy(x: size.width / 2, y: size.height / 2)
            context.scaleBy(x: unit, y: unit)
            let rose = Color(red: 0.88, green: 0.15, blue: 0.32)
            let berry = Color(red: 0.52, green: 0.03, blue: 0.19)
            for i in 0..<10 {
                let petal = Path(ellipseIn: CGRect(x: -11, y: -39, width: 22, height: 41))
                context.fill(petal, with: .linearGradient(
                    Gradient(colors: [i.isMultiple(of: 2) ? .orange.opacity(0.42) : .pink.opacity(0.38),
                                      rose.opacity(0.78), berry]),
                    startPoint: CGPoint(x: 0, y: -39), endPoint: .zero))
                context.rotate(by: .degrees(36))
            }
            context.fill(Path(ellipseIn: CGRect(x: -9, y: -9, width: 18, height: 18)), with: .color(berry))
            for _ in 0..<8 {
                context.fill(Path(ellipseIn: CGRect(x: -1, y: -7, width: 2, height: 2)), with: .color(.yellow))
                context.rotate(by: .degrees(45))
            }
        }.accessibilityHidden(true)
    }
}
