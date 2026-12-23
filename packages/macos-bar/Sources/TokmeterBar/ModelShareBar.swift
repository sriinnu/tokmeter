import SwiftUI

/// The row supplies both the relative share and its token composition.
/// Only the track and mask change across the 8 flagship themes.
struct ModelShareBar: View {
    let theme: AppTheme
    let fraction: Double
    let fill: AnyShapeStyle
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var track: Color {
        theme.colors.secondary.opacity(theme.backgroundMode.isLight ? 0.22 : 0.18)
    }

    private var barHeight: CGFloat {
        switch theme {
        case .nocturne: return 2
        case .index, .surya: return 6
        default: return 7
        }
    }

    var body: some View {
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
        .frame(height: barHeight)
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
        case .index, .nocturne:
            Rectangle()
        case .surya:
            RoundedRectangle(cornerRadius: 2, style: .continuous)
        default:
            Capsule()
        }
    }
}
