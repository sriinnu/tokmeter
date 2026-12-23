// MoonPrint.swift — Moonlit indigo lake artwork with aspect-fill cropping and lunar phase disk.

import SwiftUI

enum MoonInk {
    static let deep = Metal.rgb(0x080F23)
    static let sky = Metal.rgb(0x0C1731)
    static let lake = Metal.rgb(0x132242)
    static let lapis = Metal.rgb(0x172343)
    static let ice = Metal.rgb(0xF2F5FA)
    static let silver = Metal.rgb(0xB8C7E0)
    static let blue = Metal.rgb(0x8CB4E8)
    static let turquoise = Metal.rgb(0x5DDDDC)
    static let lotus = Metal.rgb(0xFFADB9)
    static let lamp = Metal.rgb(0xFFCA7D)
}

struct MoonPrint: View {
    private static let image: NSImage? = Bundle.somaLakeImage
    private typealias P = CGPoint
    let time: DayLight
    let compact: Bool

    var body: some View {
        Canvas { g, size in
            guard size.height > 0 else { return }
            let scale = size.height / 180
            guard scale > 0 else { return }
            g.scaleBy(x: scale, y: scale)
            let width = size.width / scale
            let inset: CGFloat = compact ? 0 : min(378, max(232, width * 0.365))
            let area = CGRect(x: inset, y: 0, width: max(1, width - inset), height: 180)
            g.fill(Path(CGRect(x: 0, y: 0, width: width, height: 180)), with: .color(MoonInk.sky))

            var art = g
            art.clip(to: Path(area))
            var horizonY: CGFloat = 135
            if let ns = Self.image {
                let drawRect = aspectFillRect(imageSize: ns.size, in: area, anchorY: 0.75)
                art.draw(Image(nsImage: ns), in: drawRect)
                horizonY = min(area.maxY - 6, max(area.minY + 40, drawRect.minY + drawRect.height * 0.75))
            }
            if !compact {
                art.fill(Path(area), with: .color(MoonInk.sky.opacity(0.10)))
            }

            let dusk = time.sunset
            let gradient = Gradient(colors: [
                Metal.rgb(0x3D2D71).opacity(0.52 * dusk),
                Metal.rgb(0xB04872).opacity(0.36 * dusk),
                Metal.rgb(0xF5A057).opacity(0.31 * dusk),
                Metal.rgb(0x8B4570).opacity(0.21 * dusk),
            ])
            art.fill(Path(area), with: .linearGradient(gradient, startPoint: .zero, endPoint: P(x: 0, y: 180)))

            // The arc tracks progress through the night. The illuminated
            // fraction is physical; the moon's placement is illustrative.
            let p = time.progress
            let x = area.minX + area.width * (0.32 + p * 0.215)
            let y = 79 - 17 * sin(p * .pi)
            let r = min(compact ? 31 : 28, area.width * 0.071)
            let light = CGFloat(time.moon.fraction)
            var celestial = art
            celestial.translateBy(x: x, y: y)
            celestial.scaleBy(x: r / 31, y: r / 31)
            ornament(&celestial, light: light)
            MoonDisk.paint(&celestial, .zero, 31, time.moon)
            reflection(&art, x: x, horizon: horizonY, light: light)
            if !compact {
                doorway(&g, leading: inset)
            }
        }
        .clipped()
        .allowsHitTesting(false)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Soma, \(time.moon.name), \(time.moon.percent) percent illuminated")
    }

    private func disk(_ radius: CGFloat, _ center: P = .zero) -> Path {
        Path(ellipseIn: CGRect(x: center.x - radius, y: center.y - radius, width: 2 * radius, height: 2 * radius))
    }

    private func ornament(_ g: inout GraphicsContext, light: CGFloat) {
        let n = 0.1 + 0.9 * light
        let bloom = Gradient(colors: [
            MoonInk.ice.opacity(0.94 * n),
            MoonInk.blue.opacity(0.41 * n),
            MoonInk.turquoise.opacity(0.09 * n),
            MoonInk.blue.opacity(0),
        ])
        g.fill(disk(108), with: .radialGradient(bloom, center: .zero, startRadius: 25, endRadius: 108))
        for (r, alpha) in [(34.5, 0.87), (38, 0.54), (45, 0.30), (57, 0.22)] {
            g.stroke(disk(r), with: .color(MoonInk.ice.opacity(alpha)), lineWidth: 0.68)
        }
        for i in 0..<27 {
            let a = 2 * CGFloat.pi * CGFloat(i) / 27 - CGFloat.pi / 2
            func pt(_ d: CGFloat, _ da: CGFloat = 0) -> P { P(x: d * cos(a + da), y: d * sin(a + da)) }
            let major = i.isMultiple(of: 3)
            let tint = major ? MoonInk.lamp : MoonInk.ice
            var bud = Path()
            bud.move(to: pt(38, -0.10))
            bud.addQuadCurve(to: pt(major ? 51 : 45), control: pt(44, -0.09))
            bud.addQuadCurve(to: pt(38, 0.10), control: pt(44, 0.09))
            g.stroke(bud, with: .color(tint.opacity(major ? 0.86 : 0.53)), lineWidth: 0.76)
            if major {
                var star = Path()
                star.addLines([pt(49), pt(54, -0.026), pt(60), pt(54, 0.026)])
                star.closeSubpath()
                g.fill(star, with: .color(tint))
            } else {
                g.fill(disk(1.05, pt(49)), with: .color(tint.opacity(0.9)))
            }
        }
    }

    private func reflection(_ g: inout GraphicsContext, x: CGFloat, horizon: CGFloat, light: CGFloat) {
        guard light > 0.001 else { return }
        var c = g
        c.clip(to: Path(CGRect(x: x - 85, y: horizon, width: 170, height: 180 - horizon)))
        let glow = Gradient(colors: [MoonInk.ice.opacity(light * 0.56), MoonInk.turquoise.opacity(light * 0.22), MoonInk.ice.opacity(0)])
        let origin = P(x: x, y: horizon)
        c.fill(disk(67, origin), with: .radialGradient(glow, center: origin, startRadius: 1, endRadius: 65))
        for i in 0..<76 {
            let v = CGFloat(i) * 0.67
            let dx = sin(CGFloat(i) * 97.17) * (8 + v * 0.5)
            let l = (12 + v * 0.53) * (1 + cos(CGFloat(i) * 124.19))
            let path = Path(roundedRect: CGRect(x: x + dx - l / 2, y: horizon + v, width: l, height: i % 4 == 0 ? 1.4 : 0.74), cornerRadius: 0.5)
            c.fill(path, with: .color((i % 3 == 0 ? MoonInk.turquoise : MoonInk.ice).opacity(light * (1 - v / 60))))
        }
    }

    private func doorway(_ g: inout GraphicsContext, leading: CGFloat) {
        func edge(_ x: CGFloat) -> Path {
            var p = Path()
            p.move(to: .zero)
            p.addLine(to: P(x: x + 33, y: 0))
            p.addCurve(to: P(x: x + 5, y: 56), control1: P(x: x + 28, y: 27), control2: P(x: x + 2, y: 24))
            p.addQuadCurve(to: P(x: x - 2, y: 90), control: P(x: x - 4, y: 72))
            p.addQuadCurve(to: P(x: x + 5, y: 124), control: P(x: x - 4, y: 108))
            p.addCurve(to: P(x: x + 33, y: 180), control1: P(x: x + 2, y: 156), control2: P(x: x + 28, y: 153))
            p.addLine(to: P(x: 0, y: 180))
            p.closeSubpath()
            return p
        }
        let base = edge(leading + 4)
        g.fill(base, with: .linearGradient(Gradient(colors: [MoonInk.lake, MoonInk.lapis, MoonInk.deep]), startPoint: .zero, endPoint: P(x: leading, y: 180)))
        g.stroke(base, with: .color(MoonInk.blue.opacity(0.88)), lineWidth: 1.55)
        g.stroke(edge(leading - 1), with: .color(MoonInk.blue.opacity(0.5)), lineWidth: 0.8)
        for y in [56.0, 124.0] {
            g.fill(disk(2.5, P(x: leading + 6, y: y)), with: .color(MoonInk.lamp))
        }
        var star = Path()
        star.addLines([P(x: leading, y: 81), P(x: leading + 3, y: 90), P(x: leading, y: 99), P(x: leading - 4, y: 90)])
        g.fill(star, with: .color(MoonInk.lamp))
    }
}
