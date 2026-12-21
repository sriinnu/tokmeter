import SwiftUI

/// The row supplies both the relative share and its token composition.
/// Only the track and mask change between themes.
struct ModelShareBar: View {
    let theme: AppTheme
    let fraction: Double
    let fill: AnyShapeStyle
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var track: Color { theme.colors.secondary.opacity(0.18) }

    var body: some View {
        Group {
            if theme == .orbit {
                Circle().stroke(track, lineWidth: 3)
                    .overlay {
                        Circle().trim(from: 0, to: fraction)
                            .stroke(fill, lineWidth: 3)
                            .rotationEffect(.degrees(-90))
                    }
                    .frame(width: 20, height: 20)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            } else {
                GeometryReader { geo in
                    let width = min(geo.size.width, safeDim(geo.size.width * fraction, floor: 4))
                    ZStack(alignment: .leading) {
                        Rectangle().fill(track)
                        Rectangle().fill(fill).frame(width: width)
                    }
                    .mask { trackMask }
                    .overlay(alignment: .leading) {
                        if theme == .nocturne {
                            Rectangle().fill(theme.costInk).frame(width: 4, height: 8)
                                .offset(x: max(0, width - 4))
                        }
                    }
                }
                .frame(height: theme == .nocturne ? 2 : 7)
            }
        }
        .animation(reduceMotion ? nil : .spring(response: 0.6, dampingFraction: 0.75), value: fraction)
    }

    @ViewBuilder private var trackMask: some View {
        switch theme {
        case .terminal:
            Canvas { context, size in
                for x in stride(from: 0, to: size.width, by: 6) {
                    context.fill(Path(CGRect(x: x, y: 0, width: 4, height: size.height)), with: .color(.white))
                }
            }
        case .index, .nocturne: Rectangle()
        case .bloom: UnevenRoundedRectangle(topLeadingRadius: 7, bottomTrailingRadius: 7)
        case .nebula:
            GeometryReader { geo in
                Path { p in
                    let size = geo.size
                    p.move(to: CGPoint(x: 0, y: size.height))
                    p.addLine(to: CGPoint(x: 4, y: 0))
                    p.addLine(to: CGPoint(x: size.width, y: 0))
                    p.addLine(to: CGPoint(x: size.width - 4, y: size.height))
                    p.closeSubpath()
                }
            }
        default: Capsule()
        }
    }
}
