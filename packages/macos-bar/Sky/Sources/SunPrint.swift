import SwiftUI

enum MoonDisk {
    // At each y, the terminator is the ellipse whose x radius is
    // (1 - 2*illuminatedFraction) times the limb radius at that y.
    static func paint(_ c: inout GraphicsContext, _ center: CGPoint, _ radius: CGFloat, _ phase: LunarPhase) {
        var g = c
        g.translateBy(x:center.x,y:center.y)
        let r = radius
        let outer = Path(ellipseIn:CGRect(x:-r,y:-r,width:2*r,height:2*r))
        g.fill(outer,with:.color(Metal.rgb(0x1B3151)))
        let sign: CGFloat = phase.litRight ? 1 : -1
        var light = Path()
        light.move(to:CGPoint(x:0,y:-r))
        for i in 0...128 {
            let a = Double(i) * .pi / 128
            light.addLine(to:CGPoint(x:sign*r*sin(a),y:-r*cos(a)))
        }
        for i in (0...128).reversed() {
            let a = Double(i) * .pi / 128
            light.addLine(to:CGPoint(x:sign*r*sin(a)*(1-2*phase.fraction),y:-r*cos(a)))
        }
        light.closeSubpath()
        g.fill(light,with:.linearGradient(Gradient(colors:[.white,Metal.pearl,Metal.rgb(0xC8D9EC)]),
            startPoint:CGPoint(x:0,y:-r),endPoint:CGPoint(x:-r*0.4,y:r)))
        g.stroke(outer,with:.color(Metal.pearl.opacity(0.55)),lineWidth:0.65)
        g.clip(to:light)
        for (u,v,d) in [(-0.4,-0.23,0.24),(0.14,-0.5,0.18),(0.55,0.2,0.15),(-0.16,0.42,0.12),(0.24,0.55,0.075),(-0.57,0.21,0.10)] {
            let pit = Path(ellipseIn:CGRect(x:(u-d)*r,y:(v-d)*r,width:2*d*r,height:2*d*r))
            g.fill(pit,with:.color(Metal.indigo.opacity(0.073)))
        }
    }
}

struct PhaseIcon: View {
    let phase: LunarPhase
    var body: some View {
        Canvas { g,s in MoonDisk.paint(&g,CGPoint(x:s.width/2,y:s.height/2),min(s.width,s.height)/2-0.7,phase) }
            .accessibilityHidden(true)
    }
}

struct SunPrint: View {
    let time: DayLight
    let compact: Bool
    private static let image: NSImage? = Bundle.main.url(forResource:"SuryaGhat",withExtension:"png").flatMap(NSImage.init(contentsOf:))
    private typealias P = CGPoint
    private let river: CGFloat = 135
    var body: some View {
        Canvas { g, size in
            let scale = size.height / 180
            guard scale > 0 else { return }
            g.scaleBy(x:scale,y:scale)
            let w = size.width/scale
            let lead: CGFloat = compact ? 0 : min(260,max(198,w*0.316))
            let area = CGRect(x:lead,y:0,width:w-lead,height:180)
            g.fill(Path(CGRect(x:0,y:0,width:w,height:180)),with:.color(Metal.rgb(0x082636)))
            if let ns = Self.image { g.draw(Image(nsImage:ns),in:area) }
            var scene = g
            scene.clip(to:Path(area))
            let p = time.progress
            let night = time.night
            let set = time.sunset
            let x = lead + area.width*(0.296+0.245*p)
            let y = 124 - 63*sin(.pi*p)
            scene.blendMode = .multiply
            let start = time.blend(0xFFF9E5,p < 0.5 ? 0xD85A80 : 0xAA3E62,0x293472)
            let middle = time.blend(0xFFFFFF,0xFF9953,0x6461AC)
            let lower = time.blend(0xFFFFFF,0xFFB05D,0x3E498A)
            scene.fill(Path(area),with:.linearGradient(Gradient(colors:[start,middle,lower]),startPoint:.zero,endPoint:P(x:0,y:170)))
            scene.blendMode = .normal
            if !time.sunUp {
                scene.fill(Path(area),with:.color(Metal.indigo.opacity(0.32*night)))
                for i in 0..<62 {
                    let u = CGFloat((i*149)%197)/197
                    let v = CGFloat((i*39)%91)
                    let rad = i % 3 == 0 ? 1.1 : 0.65
                    scene.fill(circle(lead+u*area.width*0.7,10+v,rad),with:.color(.white.opacity(night*0.73)))
                }
            }
            var sky = scene
            sky.clip(to:Path(CGRect(x:lead,y:0,width:area.width,height:131)))
            if time.sunUp {
                drawSun(&sky,P(x:x,y:y),set)
            } else {
                let center = P(x:x,y:y)
                halo(&sky,center,85,Metal.mist,0.17+time.moon.fraction*0.54)
                MoonDisk.paint(&sky,center,26,time.moon)
            }
            let brightness = time.sunUp ? 1.0 : time.moon.fraction * 0.72
            for i in 0..<68 {
                let v = CGFloat(i)*0.66
                let jitter = sin(CGFloat(i*385))*(6+v*0.41)
                let span = (26+v*0.58)*(1+cos(CGFloat(i*94)))
                let stripe = CGRect(x:x+jitter-span/2,y:river+v,width:span,height:i%3 == 0 ? 1.5 : 0.7)
                scene.fill(Path(stripe),with:.color(Metal.pearl.opacity(brightness*(0.87-v/74))))
            }
            if !compact { arch(&g,lead) }
        }.accessibilityHidden(true).allowsHitTesting(false)
    }
    private func circle(_ x: CGFloat,_ y: CGFloat,_ r: CGFloat)->Path {
        Path(ellipseIn:CGRect(x:x-r,y:y-r,width:r*2,height:r*2))
    }
    private func halo(_ g: inout GraphicsContext,_ center:P,_ r: CGFloat,_ ink:Color,_ alpha:Double) {
        let grad = Gradient(colors:[ink.opacity(alpha),ink.opacity(alpha*0.37),ink.opacity(0)])
        g.fill(circle(center.x,center.y,r),with:.radialGradient(grad,center:center,startRadius:20,endRadius:r))
    }
    private func drawSun(_ g: inout GraphicsContext,_ center:P,_ warmth:Double) {
        halo(&g,center,131,Metal.rgb(0xFFF2A5),0.94)
        g.translateBy(x:center.x,y:center.y)
        let red = Metal.rgb(0xBD361A)
        let sun = Metal.rgb(0xFF691B)
        for i in 0..<72 {
            let a = CGFloat(i)*CGFloat.pi/36
            let large = i%3==0
            let d: CGFloat = large ? (i%6==0 ? 65 : 56) : 46
            func pt(_ r:CGFloat,_ da:CGFloat=0)->P { P(x:r*cos(a+da),y:r*sin(a+da)) }
            var ray = Path()
            ray.move(to:pt(34,-0.043))
            ray.addQuadCurve(to:pt(d),control:pt(42,large ? -0.084 : -0.02))
            ray.addQuadCurve(to:pt(34,0.043),control:pt(42,large ? 0.084 : 0.02))
            ray.closeSubpath()
            g.fill(ray,with:.color((large ? red : sun).opacity(0.75)))
            if large {
                let tip = pt(d+4)
                g.fill(circle(tip.x,tip.y,1.35),with:.color(red.opacity(0.72)))
            }
        }
        for (r,opacity) in [(73.0,0.28),(78,0.13),(36,0.78),(32,0.92)] {
            g.stroke(circle(0,0,r),with:.color(red.opacity(opacity)),lineWidth:0.8)
        }
        g.fill(circle(0,0,31),with:.color(sun))
        g.fill(circle(0,0,27.7),with:.linearGradient(Gradient(colors:[.white,Metal.rgb(0xFFFCDA),Metal.rgb(warmth>0.65 ? 0xFFBD54 : 0xFFE992)]),startPoint:P(x:0,y:-15),endPoint:P(x:0,y:28)))
        g.stroke(circle(0,0,29),with:.color(Metal.ivory),lineWidth:0.8)
    }
    private func arch(_ g: inout GraphicsContext,_ lead:CGFloat) {
        func edge(_ x:CGFloat)->Path {
            var a = Path()
            a.move(to:P(x:x,y:0))
            a.addCurve(to:P(x:x+25,y:90),control1:P(x:x+40,y:25),control2:P(x:x-6,y:65))
            a.addCurve(to:P(x:x,y:180),control1:P(x:x-6,y:115),control2:P(x:x+40,y:155))
            a.addLine(to:P(x:0,y:180))
            a.addLine(to:.zero)
            return a
        }
        let base = edge(lead)
        g.fill(base,with:.linearGradient(Gradient(colors:[Metal.rgb(0x114353),Metal.rgb(0x081C2C)]),startPoint:.zero,endPoint:P(x:lead,y:180)))
        g.stroke(base,with:.color(Metal.gold),lineWidth:2)
        g.stroke(edge(lead-5),with:.color(Metal.gold.opacity(0.6)),lineWidth:0.75)
        g.fill(circle(lead+12,90,3),with:.color(Metal.gold))
    }
}
