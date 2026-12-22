// SunPrint.swift — Warm sunlit ghat artwork with aspect-fill cropping and solar phase tinting.

import SwiftUI

enum MoonDisk {
    // At each y, the terminator is the ellipse whose x radius is
    // (1 - 2*illuminatedFraction) times the limb radius at that y.
    static func paint(_ c: inout GraphicsContext, _ center: CGPoint, _ radius: CGFloat, _ phase: LunarPhase) {
        var g = c
        g.translateBy(x: center.x, y: center.y)
        let r = radius
        let outer = Path(ellipseIn: CGRect(x: -r, y: -r, width: 2 * r, height: 2 * r))
        g.fill(outer, with: .color(Metal.rgb(0x1B3151)))
        let sign: CGFloat = phase.litRight ? 1 : -1
        var light = Path()
        light.move(to: CGPoint(x: 0, y: -r))
        for i in 0...128 {
            let a = Double(i) * .pi / 128
            light.addLine(to: CGPoint(x: sign * r * sin(a), y: -r * cos(a)))
        }
        for i in (0...128).reversed() {
            let a = Double(i) * .pi / 128
            light.addLine(to: CGPoint(x: sign * r * sin(a) * (1 - 2 * phase.fraction), y: -r * cos(a)))
        }
        light.closeSubpath()
        g.fill(
            light,
            with: .linearGradient(
                Gradient(colors: [.white, Metal.pearl, Metal.rgb(0xC8D9EC)]),
                startPoint: CGPoint(x: 0, y: -r),
                endPoint: CGPoint(x: -r * 0.4, y: r)
            )
        )
        g.stroke(outer, with: .color(Metal.pearl.opacity(0.55)), lineWidth: 0.65)
        g.clip(to: light)
        for (u, v, d) in [(-0.4, -0.23, 0.24), (0.14, -0.5, 0.18), (0.55, 0.2, 0.15), (-0.16, 0.42, 0.12), (0.24, 0.55, 0.075), (-0.57, 0.21, 0.10)] {
            let pit = Path(ellipseIn: CGRect(x: (u - d) * r, y: (v - d) * r, width: 2 * d * r, height: 2 * d * r))
            g.fill(pit, with: .color(Metal.indigo.opacity(0.073)))
        }
    }
}

struct PhaseIcon: View {
    let phase: LunarPhase
    var body: some View {
        Canvas { g, s in
            MoonDisk.paint(&g, CGPoint(x: s.width / 2, y: s.height / 2), min(s.width, s.height) / 2 - 0.7, phase)
        }
        .accessibilityHidden(true)
    }
}

/// Computes an aspect-fill rect covering `bounds` so raster artwork never stretches.
/// `anchorY` picks which vertical slice stays aligned (`0` top, `0.5` center, `1` bottom).
func aspectFillRect(imageSize: CGSize, in bounds: CGRect, anchorY: CGFloat = 0.5) -> CGRect {
    guard imageSize.width > 0, imageSize.height > 0, bounds.width > 0, bounds.height > 0 else {
        return bounds
    }
    let scale = max(bounds.width / imageSize.width, bounds.height / imageSize.height)
    let w = imageSize.width * scale
    let h = imageSize.height * scale
    let clampedAnchor = min(1, max(0, anchorY))
    let overflowY = max(0, h - bounds.height)
    return CGRect(
        x: bounds.midX - w / 2,
        y: bounds.minY - overflowY * clampedAnchor,
        width: w,
        height: h
    )
}

struct SunPrint: View {
    let time: DayLight
    let compact: Bool
    private static let image: NSImage? = Bundle.suryaGhatImage
    private typealias P = CGPoint
    private let river: CGFloat = 135

    var body: some View {
        Canvas { g, size in
            guard size.height > 0 else { return }
            let scale = size.height / 180
            guard scale > 0 else { return }
            g.scaleBy(x: scale, y: scale)
            let w = size.width / scale
            let lead: CGFloat = compact ? 0 : min(275, max(214 / scale, w * 0.316))
            let area = CGRect(x: lead, y: 0, width: max(1, w - lead), height: 180)

            // Warm sunlit sandstone parchment ground
            g.fill(
                Path(CGRect(x: 0, y: 0, width: w, height: 180)),
                with: .linearGradient(
                    Gradient(colors: [Metal.parchmentTop, Metal.parchmentBottom]),
                    startPoint: .zero,
                    endPoint: P(x: w, y: 180)
                )
            )

            var scene = g
            scene.clip(to: Path(area))

            var horizonY: CGFloat = river
            if let ns = Self.image {
                let drawRect = aspectFillRect(imageSize: ns.size, in: area, anchorY: 0.75)
                scene.draw(Image(nsImage: ns), in: drawRect)
                horizonY = min(area.maxY - 6, max(area.minY + 40, drawRect.minY + drawRect.height * 0.75))
            }

            let p = time.progress
            let night = time.night
            let set = time.sunset
            let x = lead + area.width * (0.296 + 0.245 * p)
            let y = (horizonY - 11) - min(63, horizonY * 0.48) * sin(.pi * p)
            let isCivilDusk = !time.sunUp && night < 0.55

            // Full-height golden-hour, civil dusk ember-twilight, or deep indigo-plum night veil
            if !time.sunUp {
                let veilColors: [Color]
                if isCivilDusk {
                    let strength = 0.58 + 0.24 * (night / 0.55)
                    veilColors = [
                        Metal.rgb(0x23244A).opacity(strength),
                        Metal.rgb(0x6D3549).opacity(strength * 0.88),
                        Metal.rgb(0xC65B3A).opacity(strength * 0.72),
                        Metal.rgb(0x2E223A).opacity(strength * 0.78),
                    ]
                } else {
                    let strength = 0.68 + 0.16 * min(1, (night - 0.55) / 0.45)
                    veilColors = [
                        Metal.rgb(0x111A3B).opacity(strength),
                        Metal.rgb(0x1F244D).opacity(strength * 0.90),
                        Metal.rgb(0x2C2854).opacity(strength * 0.80),
                        Metal.rgb(0x0D1630).opacity(strength * 0.86),
                    ]
                }
                scene.fill(
                    Path(area),
                    with: .linearGradient(
                        Gradient(colors: veilColors),
                        startPoint: .zero,
                        endPoint: P(x: 0, y: 180)
                    )
                )
            } else if set > 0.02 || night > 0.02 {
                let topWash = time.blend(0xFFFDF5, p < 0.5 ? 0xE67E66 : 0xD95C4A, 0x1D2856)
                let midWash = time.blend(0xFFFFFF, 0xFF9F54, 0x243062)
                let washOpacity = min(0.58, 0.40 * set + 0.55 * night)
                scene.fill(
                    Path(area),
                    with: .linearGradient(
                        Gradient(colors: [topWash.opacity(washOpacity), midWash.opacity(washOpacity * 0.65), topWash.opacity(washOpacity * 0.25)]),
                        startPoint: .zero,
                        endPoint: P(x: 0, y: 180)
                    )
                )
            }

            // Soft golden-hour or ember-dusk glow along the locked horizon
            if isCivilDusk {
                let emberGlow = Gradient(colors: [Metal.rgb(0xFF9D52).opacity(0.46), Metal.rgb(0xD95C4A).opacity(0.20), .clear])
                scene.fill(
                    Path(area),
                    with: .radialGradient(emberGlow, center: P(x: x, y: horizonY - 2), startRadius: 8, endRadius: 165)
                )
            } else if set > 0.05 && time.sunUp {
                let glow = Gradient(colors: [Metal.warmAmber.opacity(0.24 * set), .clear])
                scene.fill(
                    Path(area),
                    with: .radialGradient(glow, center: P(x: x, y: min(horizonY - 7, y + 12)), startRadius: 6, endRadius: 155)
                )
            }

            if !time.sunUp && night >= 0.55 {
                let starVisibility = min(1, (night - 0.45) / 0.45)
                for i in 0..<62 {
                    let u = CGFloat((i * 149) % 197) / 197
                    let v = CGFloat((i * 39) % 91)
                    let rad = i % 3 == 0 ? 1.1 : 0.65
                    scene.fill(circle(lead + u * area.width * 0.7, 10 + v, rad), with: .color(.white.opacity(starVisibility * 0.73)))
                }
            }

            var sky = scene
            sky.clip(to: Path(CGRect(x: lead, y: 0, width: area.width, height: horizonY)))
            if time.sunUp {
                let altitudeFactor = min(1, max(0, (horizonY - y) / 60))
                let haloRadius = 72 + 59 * altitudeFactor
                let haloAlpha = 0.48 + 0.46 * altitudeFactor
                drawSun(&sky, P(x: x, y: y), set, haloRadius: haloRadius, haloAlpha: haloAlpha)
            } else if !isCivilDusk {
                let center = P(x: x, y: y)
                halo(&sky, center, 85, Metal.mist, 0.17 + time.moon.fraction * 0.54)
                MoonDisk.paint(&sky, center, 26, time.moon)
            }

            var water = scene
            water.clip(to: Path(CGRect(x: lead, y: horizonY, width: area.width, height: max(1, 180 - horizonY))))
            let brightness = time.sunUp ? 1.0 : (isCivilDusk ? 0.52 : time.moon.fraction * 0.72)
            let reflectionColor = isCivilDusk ? Metal.apricot : Metal.pearl
            for i in 0..<68 {
                let v = CGFloat(i) * 0.66
                if horizonY + v > 180 { break }
                let jitter = sin(CGFloat(i * 385)) * (6 + v * 0.41)
                let span = (26 + v * 0.58) * (1 + cos(CGFloat(i * 94)))
                let stripe = CGRect(x: x + jitter - span / 2, y: horizonY + v, width: span, height: i % 3 == 0 ? 1.5 : 0.7)
                water.fill(Path(stripe), with: .color(reflectionColor.opacity(brightness * (0.87 - v / 74))))
            }

            if !compact {
                arch(&g, lead)
            }
        }
        .clipped()
        .accessibilityHidden(true)
        .allowsHitTesting(false)
    }

    private func circle(_ x: CGFloat, _ y: CGFloat, _ r: CGFloat) -> Path {
        Path(ellipseIn: CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2))
    }

    private func halo(_ g: inout GraphicsContext, _ center: P, _ r: CGFloat, _ ink: Color, _ alpha: Double) {
        let grad = Gradient(colors: [ink.opacity(alpha), ink.opacity(alpha * 0.37), ink.opacity(0)])
        g.fill(circle(center.x, center.y, r), with: .radialGradient(grad, center: center, startRadius: 20, endRadius: r))
    }

    private func drawSun(_ g: inout GraphicsContext, _ center: P, _ warmth: Double, haloRadius: CGFloat, haloAlpha: Double) {
        halo(&g, center, haloRadius, Metal.rgb(0xFFF2A5), haloAlpha)
        g.translateBy(x: center.x, y: center.y)
        let red = Metal.rgb(0xBD361A)
        let sun = Metal.rgb(0xFF691B)
        for i in 0..<72 {
            let a = CGFloat(i) * CGFloat.pi / 36
            let large = i % 3 == 0
            let d: CGFloat = large ? (i % 6 == 0 ? 65 : 56) : 46
            func pt(_ r: CGFloat, _ da: CGFloat = 0) -> P { P(x: r * cos(a + da), y: r * sin(a + da)) }
            var ray = Path()
            ray.move(to: pt(34, -0.043))
            ray.addQuadCurve(to: pt(d), control: pt(42, large ? -0.084 : -0.02))
            ray.addQuadCurve(to: pt(34, 0.043), control: pt(42, large ? 0.084 : 0.02))
            ray.closeSubpath()
            g.fill(ray, with: .color((large ? red : sun).opacity(0.75)))
            if large {
                let tip = pt(d + 4)
                g.fill(circle(tip.x, tip.y, 1.35), with: .color(red.opacity(0.72)))
            }
        }
        for (r, opacity) in [(73.0, 0.28), (78, 0.13), (36, 0.78), (32, 0.92)] {
            g.stroke(circle(0, 0, r), with: .color(red.opacity(opacity)), lineWidth: 0.8)
        }
        g.fill(circle(0, 0, 31), with: .color(sun))
        g.fill(
            circle(0, 0, 27.7),
            with: .linearGradient(
                Gradient(colors: [.white, Metal.rgb(0xFFFCDA), Metal.rgb(warmth > 0.65 ? 0xFFBD54 : 0xFFE992)]),
                startPoint: P(x: 0, y: -15),
                endPoint: P(x: 0, y: 28)
            )
        )
        g.stroke(circle(0, 0, 29), with: .color(Metal.ivory), lineWidth: 0.8)
    }

    private func arch(_ g: inout GraphicsContext, _ lead: CGFloat) {
        func edge(_ x: CGFloat) -> Path {
            var a = Path()
            a.move(to: P(x: x, y: 0))
            a.addCurve(to: P(x: x + 25, y: 90), control1: P(x: x + 40, y: 25), control2: P(x: x - 6, y: 65))
            a.addCurve(to: P(x: x, y: 180), control1: P(x: x - 6, y: 115), control2: P(x: x + 40, y: 155))
            a.addLine(to: P(x: 0, y: 180))
            a.addLine(to: .zero)
            return a
        }
        let base = edge(lead)
        g.fill(
            base,
            with: .linearGradient(
                Gradient(colors: [Metal.parchmentTop, Metal.parchmentBottom]),
                startPoint: .zero,
                endPoint: P(x: lead, y: 180)
            )
        )
        g.stroke(base, with: .color(Metal.saffronGold), lineWidth: 2)
        g.stroke(edge(lead - 5), with: .color(Metal.saffronGold.opacity(0.45)), lineWidth: 0.75)
        g.fill(circle(lead + 12, 90, 3), with: .color(Metal.saffronGold))
    }
}
