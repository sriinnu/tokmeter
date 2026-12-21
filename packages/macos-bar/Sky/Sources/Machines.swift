import SwiftUI

struct Reel: View {
    let fraction: Double
    let turns: Double
    var body: some View {
        Canvas { ctx, s in
            let k = min(s.width,s.height)/100
            ctx.translateBy(x:s.width/2,y:s.height/2)
            ctx.scaleBy(x:k,y:k)
            func disk(_ radius: CGFloat) -> Path {
                Path(ellipseIn:CGRect(x:-radius,y:-radius,width:radius*2,height:radius*2))
            }
            func ring(_ r:CGFloat,_ color:Color,_ width: CGFloat = 1) {
                ctx.stroke(disk(r),with:.color(color),lineWidth:width)
            }
            let dark = Metal.rgb(0x0C0D10)
            let steel: [Color] = [Metal.rgb(0x777D80), Metal.rgb(0xE2DFD7), Metal.rgb(0x7C8186), Metal.rgb(0xF5F1E6), Metal.rgb(0x777C7D)]
            let chrome = GraphicsContext.Shading.conicGradient(Gradient(colors:steel),center:.zero,angle:.degrees(15))
            ctx.fill(disk(50),with:.color(dark))
            ctx.fill(disk(48),with:chrome)
            ring(46,.white.opacity(0.7),0.7);ring(45,dark.opacity(0.65),0.7)
            let tape = CGFloat(sqrt(15*15 + fraction*(43*43-15*15)))
            for n in 0..<3 {
                var clip = ctx
                clip.rotate(by:.degrees(Double(n)*120+turns))
                var cut = Path()
                cut.move(to:CGPoint(x:-8,y:-16))
                cut.addQuadCurve(to:CGPoint(x:-24,y:-28),control:CGPoint(x:-30,y:-20))
                cut.addQuadCurve(to:CGPoint(x:24,y:-28),control:CGPoint(x:0,y:-49))
                cut.addQuadCurve(to:CGPoint(x:8,y:-16),control:CGPoint(x:30,y:-20))
                cut.addQuadCurve(to:CGPoint(x:-8,y:-16),control:CGPoint(x:0,y:-20))
                cut.closeSubpath()
                clip.stroke(cut,with:.color(.white.opacity(0.76)),lineWidth:1.75)
                clip.clip(to:cut)
                clip.fill(disk(45),with:.color(Metal.rgb(0x15181B)))
                clip.fill(disk(tape),with:.color(Metal.rgb(0x593426)))
                for r in stride(from:16.0,through:tape,by:2.1) {
                    clip.stroke(disk(r),with:.color(.black.opacity(0.4)),lineWidth:0.6)
                }
                clip.stroke(disk(tape),with:.color(Metal.rgb(0xDF9254)),lineWidth:1.3)
                clip.stroke(cut,with:.color(.black.opacity(0.67)),lineWidth:3.5)
            }
            ring(14,.black.opacity(0.33)); ring(15,.white.opacity(0.72),0.5)
            ctx.fill(disk(12),with:.color(dark))
            ring(10,Metal.rgb(0x6E6864))
            ctx.rotate(by:.degrees(turns))
            for _ in 0..<3 {
                ctx.rotate(by:.degrees(120))
                ctx.fill(Path(roundedRect:CGRect(x:-1.6,y:-9,width:3.2,height:8),cornerRadius:1.5),with:.color(.white.opacity(0.6)))
                ctx.fill(Path(ellipseIn:CGRect(x:-1.4,y:19,width:2.8,height:2.8)),with:.color(.black.opacity(0.65)))
            }
            ctx.fill(disk(4.5),with:chrome)
        }
        .aspectRatio(1,contentMode:.fit)
        .shadow(color:.black.opacity(0.8),radius:3,x:0,y:3)
        .accessibilityHidden(true)
    }
}

struct TapeMechanism: View {
    @EnvironmentObject var clock: DayClock
    @Environment(\.accessibilityReduceMotion) var reduceMotion
    @Environment(\.scenePhase) var phase
    var compact = false
    var body: some View {
        let ratio = Double(clock.cursor)/Double(clock.solar.lastIndex+1)
        let moving = !reduceMotion && clock.previewMinute == nil && phase == .active
        let h: CGFloat = compact ? 86 : 117
        TimelineView(.animation(minimumInterval: 1.0/8, paused: !moving)) { context in
            let angle = moving ? context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy:120)*12 : ratio*360
            HStack(spacing: compact ? 9 : 11) {
                Reel(fraction:1-ratio,turns:angle+23).frame(width:h,height:h)
                VStack(spacing:6) {
                    Text("TIME").font(.system(size:8,weight:.bold,design:.monospaced)).tracking(1.7)
                        .foregroundStyle(DeckSkin.legend)
                    Text(clock.time).font(.system(size:compact ? 17 : 19,weight:.semibold,design:.monospaced))
                        .monospacedDigit().foregroundStyle(DeckSkin.amber)
                        .shadow(color:.orange.opacity(0.5),radius:4)
                        .padding(.horizontal,7).padding(.vertical,4)
                        .background(RoundedRectangle(cornerRadius:3).fill(Color.black.opacity(0.78)))
                    HStack(spacing:3) {
                        ForEach(0..<14,id:\.self) { i in
                            Rectangle().fill(Double(i)/14 < ratio ? DeckSkin.amber : .white.opacity(0.23))
                                .frame(width:2,height:i % 3 == 0 ? 8 : 5)
                        }
                    }
                }
                Reel(fraction:ratio, turns:angle-12).frame(width:h,height:h)
            }.padding(.horizontal, 12).padding(.vertical,6)
        }.frame(maxWidth:.infinity)
        .background {
            RoundedRectangle(cornerRadius:9)
                .fill(LinearGradient(colors:[Metal.rgb(0x090D10),Metal.rgb(0x2F3438)],startPoint:.top,endPoint:.bottom))
                .overlay(RoundedRectangle(cornerRadius:9).strokeBorder(.black.opacity(0.86),lineWidth:2))
                .overlay {
                    Canvas { ctx,s in
                        for x in [CGFloat(9),s.width-9] {
                            for y in [CGFloat(9),s.height-9] {
                                ctx.fill(Path(ellipseIn:CGRect(x:x-2.7,y:y-2.7,width:5.4,height:5.4)),with:.color(.gray))
                                ctx.fill(Path(CGRect(x:x-1.9,y:y-0.6,width:3.8,height:1.2)),with:.color(.black))
                            }
                        }
                    }
                }
        }
        .help("The reels follow elapsed and remaining time in the day.")
    }
}

struct StationClock: View {
    @EnvironmentObject var clock: DayClock
    @Environment(\.accessibilityReduceMotion) var reduceMotion
    @Environment(\.scenePhase) var phase
    var body: some View {
        let running = !reduceMotion && clock.previewMinute == nil && phase == .active
        TimelineView(.animation(minimumInterval:1, paused:!running)) { context in
            let second = running ? Calendar.autoupdatingCurrent.component(.second,from:context.date) : 0
            let minute = CGFloat(clock.minute)
            let daylight = clock.daylight
            Canvas { ctx,s in
                let scale = min(s.width,s.height)/120
                ctx.translateBy(x:s.width/2,y:s.height/2);ctx.scaleBy(x:scale,y:scale)
                func disk(_ radius: CGFloat) -> Path {
                    Path(ellipseIn:CGRect(x:-radius,y:-radius,width:radius*2,height:radius*2))
                }
                let ink = Metal.rgb(0x212220)
                let orange = Metal.rgb(0xFF5A13)
                let white = Metal.rgb(0xFCFAF3)
                ctx.fill(disk(60),with:.linearGradient(Gradient(colors:[.white,Metal.rgb(0xABA99F)]),startPoint:CGPoint(x:0,y:-60),endPoint:CGPoint(x:0,y:60)))
                ctx.fill(disk(56),with:.color(ink))
                ctx.fill(disk(53),with:.color(white.opacity(daylight)))
                let fg = daylight > 0.5 ? ink : white
                for i in 0..<60 {
                    var tick = ctx
                    tick.rotate(by:.degrees(Double(i)*6))
                    let full = i%5 == 0
                    let a: CGFloat = full ? 2.4 : 0.9
                    tick.fill(Path(CGRect(x:-a/2,y:-49,width:a,height:full ? 8 : 3.2)),with:.color(fg))
                }
                func hand(_ angle:CGFloat,_ length:CGFloat,_ width:CGFloat,_ color:Color,tail:CGFloat) {
                    var arm = ctx
                    arm.rotate(by:.degrees(angle))
                    arm.fill(Path(roundedRect:CGRect(x:-width/2,y:-length,width:width,height:length+tail),cornerRadius:width/3),with:.color(color))
                }
                hand(minute*0.5,30,5.5,fg,tail:6)
                hand(minute*6,43,3.8,fg,tail:8)
                hand(CGFloat(second)*6,46,1.4,orange,tail:13)
                ctx.fill(disk(5),with:.color(orange))
                ctx.fill(disk(1.5),with:.color(ink))
            }
        }
        .aspectRatio(1,contentMode:.fit)
        .shadow(color:.black.opacity(0.25),radius:4,x:0,y:3)
        .accessibilityElement(children:.ignore).accessibilityLabel("Clock, "+clock.time)
    }
}

struct Perforations: View {
    var body: some View {
        Canvas { ctx,s in
            for y in stride(from:CGFloat(3),to:s.height-1,by:6) {
                for x in stride(from:CGFloat(3),to:s.width-1,by:6) {
                    let hole = CGRect(x:x-1.35,y:y-1.35,width:2.7,height:2.7)
                    ctx.fill(Path(ellipseIn:hole.offsetBy(dx:0,dy:1)),with:.color(.white))
                    ctx.fill(Path(ellipseIn:hole),with:.color(.black.opacity(0.7)))
                }
            }
        }.accessibilityHidden(true)
    }
}
