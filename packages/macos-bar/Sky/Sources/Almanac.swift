import SwiftUI

extension AppTheme {
    var celestial: Bool { self == .surya || self == .soma }
}

enum Metal {
    static func rgb(_ hex: Int) -> Color {
        Color(.sRGB, red: Double(hex >> 16) / 255, green: Double(hex >> 8 & 255) / 255, blue: Double(hex & 255) / 255)
    }
    static let wine = rgb(0x103749), night = rgb(0x062336), ink = rgb(0x071F2A)
    static let gold = rgb(0xFFCA5C), apricot = rgb(0xFFAC60), ivory = rgb(0xFFEFCA)
    static let flame = rgb(0xFF7348), jade = rgb(0x8AD7BA), sand = rgb(0xBBD8D8)
    static let red = rgb(0xBF3625), garnet = rgb(0x1B5360), brass = rgb(0xCB883B)
    static let indigo = rgb(0x142D52), blue = rgb(0x2F516A), teal = rgb(0x08605E)
    static let lac = rgb(0x87314D), moss = rgb(0x446445), clay = rgb(0xB44D38)
    static let mist = rgb(0xE2F2E9), dawn = rgb(0xF5F1DD), pearl = rgb(0xFFFAE9)
    static let aqua = rgb(0x6CB7AC), kingfisher = rgb(0x1A6592)
}

// Ornament is drawn in a 200pt square. Concentric petals and rays remain crisp
// at either the small picker scale or the large cropped Hub scale.
struct AlmanacSeal: View {
    @EnvironmentObject private var clock: DayClock
    let solar: Bool
    var body: some View {
        let phase = clock.moon
        Canvas { ctx, size in
            let d = min(size.width, size.height) / 200
            ctx.translateBy(x: size.width / 2, y: size.height / 2)
            ctx.scaleBy(x: d, y: d)
            let trim = solar ? Metal.gold : Metal.indigo
            let base = solar ? Metal.garnet : Metal.indigo
            let pearl = solar ? Metal.ivory : Metal.pearl
            func xy(_ r: CGFloat, _ angle: CGFloat) -> CGPoint {
                let t = angle * .pi / 180
                return CGPoint(x: r * sin(t), y: -r * cos(t))
            }
            func disk(_ r: CGFloat, _ color: Color, at p: CGPoint = .zero) {
                ctx.fill(Path(ellipseIn: CGRect(x: p.x-r, y: p.y-r, width: r*2, height: r*2)), with: .color(color))
            }
            func ring(_ r: CGFloat, _ color: Color, _ w: CGFloat = 1) {
                ctx.stroke(Path(ellipseIn: CGRect(x: -r, y: -r, width: r*2, height: r*2)), with: .color(color), lineWidth: w)
            }
            func line(_ p: CGPoint, _ q: CGPoint, _ color: Color, _ w: CGFloat = 1) {
                var path = Path()
                path.move(to: p); path.addLine(to: q)
                ctx.stroke(path, with: .color(color), lineWidth: w)
            }
            func point(_ angle: CGFloat, _ bottom: CGFloat, _ top: CGFloat, _ half: CGFloat, _ fill: Color, _ edge: Color) {
                var path = Path()
                path.move(to: xy(bottom, angle-half))
                path.addLine(to: xy(top, angle))
                path.addLine(to: xy(bottom, angle+half))
                path.closeSubpath()
                ctx.fill(path, with: .color(fill))
                ctx.stroke(path, with: .color(edge), lineWidth: 0.9)
            }
            func petal(_ a: CGFloat, _ len: CGFloat, _ fill: Color, _ edge: Color) {
                var path = Path()
                path.move(to: xy(48, a-12))
                path.addCurve(to: xy(len,a), control1: xy(68,a-16), control2: xy(len-14,a-4))
                path.addCurve(to: xy(48,a+12), control1: xy(len-14,a+4), control2: xy(68,a+16))
                path.closeSubpath()
                ctx.fill(path, with: .color(fill))
                ctx.stroke(path, with: .color(edge), lineWidth: 1.7)
            }
            ring(95, trim.opacity(0.54), 0.9)
            ring(89, trim.opacity(0.76))
            for i in 0..<72 {
                let a = CGFloat(i)*5
                line(xy(i.isMultiple(of: 3) ? 86 : 90, a), xy(94, a), trim, 1)
            }
            for i in 0..<12 {
                let a = CGFloat(i)*30
                disk(3, trim, at: xy(95,a))
                disk(1.4, solar ? Metal.red : Metal.pearl, at: xy(95,a))
                if solar {
                    point(a+7.5, 52, 80, 5, Metal.flame, Metal.apricot)
                    point(a-7.5, 52, 80, 5, Metal.flame, Metal.apricot)
                    point(a+15, 54, 91, 6, Metal.red, Metal.gold)
                    point(a, 51, 96, 7, Metal.gold, Metal.ivory)
                    line(xy(56,a),xy(88,a), Metal.red, 1.5)
                } else {
                    petal(a+15, 86, Metal.aqua, Metal.teal)
                    petal(a, 95, Metal.pearl, Metal.indigo)
                    point(a, 56, 83, 7, Metal.kingfisher, Metal.indigo)
                    disk(2,Metal.lac,at:xy(85,a))
                }
            }
            disk(61, base)
            ring(61, trim, 2)
            ring(57, pearl, 1.4)
            for i in 0..<36 {
                let a = CGFloat(i)*10
                disk(2, i.isMultiple(of: 3) ? Metal.gold : pearl, at: xy(52,a))
            }
            ring(47, Metal.gold, 1.2)
            if solar {
                for i in 0..<16 {
                    let a = CGFloat(i)*22.5
                    point(a, 28, 45, 11, Metal.apricot, Metal.gold)
                }
                disk(30, Metal.red)
                ring(30, Metal.ivory, 2)
                disk(24, Metal.gold)
                for i in 0..<8 { line(xy(8,CGFloat(i)*45),xy(20,CGFloat(i)*45),Metal.red,1.4) }
                disk(10, Metal.red); disk(4.5, Metal.ivory)
            } else {
                disk(43, Metal.indigo)
                MoonDisk.paint(&ctx,.zero,33,phase)
                for (x,y,r) in [(25, -30, 5), (38, 6, 3), (-26, 29, 4), (-36,-15,3)] {
                    var path = Path()
                    for i in 0..<8 {
                        var p = xy(i.isMultiple(of: 2) ? CGFloat(r) : CGFloat(r)*0.32,CGFloat(i)*45)
                        p.x += CGFloat(x); p.y += CGFloat(y)
                        if i==0 { path.move(to:p) } else { path.addLine(to:p) }
                    }
                    path.closeSubpath()
                    ctx.fill(path, with: .color(Metal.gold))
                }
            }
        }.accessibilityHidden(true).allowsHitTesting(false)
    }
}

struct LineFinial: View {
    let color: Color
    var body: some View {
        HStack(spacing: 5) {
            Rectangle().frame(height: 0.7)
            Rectangle().frame(width: 4, height: 4).rotationEffect(.degrees(45))
            Circle().frame(width: 3, height: 3)
            Rectangle().frame(width: 4, height: 4).rotationEffect(.degrees(45))
            Rectangle().frame(height: 0.7)
        }.foregroundStyle(color.opacity(0.82)).accessibilityHidden(true)
    }
}

struct AlmanacSky: View {
    let solar: Bool
    var body: some View {
        ZStack {
            LinearGradient(colors: solar ? [Metal.garnet,Metal.night, Metal.wine] : [MoonInk.lake,MoonInk.lapis,MoonInk.deep], startPoint: .topLeading, endPoint: .bottomTrailing)
            Canvas { ctx, s in
                let color = solar ? Metal.gold : MoonInk.blue
                let x = solar ? 0.18 * s.width : 0.82 * s.width
                let origin = CGPoint(x: x, y: s.height * 0.50)
                for i in 1...8 {
                    let r = CGFloat(60+i*6)
                    ctx.stroke(Path(ellipseIn: CGRect(x: origin.x-r, y: origin.y-r, width: r*2, height: r*2)), with: .color(color.opacity(0.105)), lineWidth: 0.7)
                }
                for i in 0..<82 {
                    let px = CGFloat((i * 197 + 239) % 521) / 521 * s.width
                    let py = CGFloat((i * i * 31 + 120) % 271) / 271 * s.height
                    let d: CGFloat = i % 4 == 0 ? 2 : 1
                    ctx.fill(Path(ellipseIn: CGRect(x: px, y: py, width: d, height: d)), with: .color(color.opacity(0.28)))
                }
            }
        }.clipped().allowsHitTesting(false)
    }
}

struct EnamelPlate: View {
    let solar: Bool
    var body: some View {
        let color = solar ? Metal.gold : MoonInk.blue
        let box = RoundedRectangle(cornerRadius: solar ? 5 : 14)
        box.fill(LinearGradient(colors:solar ? [Metal.wine,Metal.wine] : [MoonInk.lake,MoonInk.lapis],startPoint:.topLeading,endPoint:.bottomTrailing))
            .overlay(box.strokeBorder(color.opacity(solar ? 0.48 : 0.34), lineWidth: 0.85))
            .overlay(box.inset(by: 3).stroke(color.opacity(solar ? 0.16 : 0.07), lineWidth: 0.6))
            .overlay {
                if solar {
                    Canvas { ctx, size in
                        for x in [CGFloat(5), size.width-5] {
                            for y in [CGFloat(5), size.height-5] {
                                var diamond = Path()
                                diamond.move(to: .init(x:x-2.7,y:y))
                                diamond.addLine(to: .init(x:x,y:y-2.7))
                                diamond.addLine(to: .init(x:x+2.7,y:y))
                                diamond.addLine(to: .init(x:x,y:y+2.7))
                                diamond.closeSubpath()
                                ctx.fill(diamond,with:.color(color.opacity(0.74)))
                            }
                        }
                    }
                }
            }.allowsHitTesting(false)
    }
}
