import SwiftUI

struct MachineHeader: View {
    @EnvironmentObject var clock: DayClock
    let theme: AppTheme
    let title: String
    let subtitle: String
    let dateline: String?
    var deck: Bool { theme == .deck }
    var body: some View {
        HStack(spacing: 17) {
            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 7) {
                    if deck {
                        Circle().fill(DeckSkin.lampRed).frame(width: 6,height: 6)
                            .shadow(color: DeckSkin.lampRed, radius: 4)
                        Text("DECK   /   02").tracking(2.2)
                    } else {
                        Rectangle().fill(Metal.rgb(0xE7541D)).frame(width: 21,height: 6)
                        Text("RAMS   01").tracking(1.7)
                    }
                }
                .font(.system(size: 10,weight:.bold,design:.monospaced))
                .foregroundStyle(deck ? DeckSkin.cyan : RamsSkin.ink)
                Text(title)
                    .font(.system(size: deck ? 29 : 33,weight:deck ? .semibold : .bold,design:.default))
                    .tracking(deck ? 0.5 : -1.0)
                    .foregroundStyle(deck ? DeckSkin.face : RamsSkin.ink)
                    .lineLimit(1).minimumScaleFactor(0.65)
                Text(subtitle)
                    .font(.system(size: 12,weight:.medium))
                    .foregroundStyle(deck ? DeckSkin.face.opacity(0.86) : RamsSkin.muted)
                    .lineLimit(3).fixedSize(horizontal:false, vertical:true)
                if let date = dateline {
                    Text(date.uppercased()).font(.system(size:9, weight:.medium,design:.monospaced))
                        .foregroundStyle(deck ? DeckSkin.legend : RamsSkin.muted).lineLimit(1).minimumScaleFactor(0.8)
                }
            }.frame(maxWidth:.infinity,alignment:.leading)
            if deck {
                TapeMechanism().frame(width:360)
            } else {
                HStack(spacing:22) {
                    Perforations().frame(width:110,height:73)
                    StationClock().frame(width:118,height:118)
                }
            }
        }
        .padding(.leading,deck ? 24 : 20).padding(.trailing,deck ? 19 : 21)
        .padding(.vertical,deck ? 12 : 14)
        .background {
            if deck { DeckCase() }
            else { RamsFace() }
        }
    }
}

struct DeckCase: View {
    @EnvironmentObject var clock: DayClock
    var body: some View {
        let t = clock.light
        let box = RoundedRectangle(cornerRadius:7)
        ZStack {
            LinearGradient(colors:[t.blend(0x535C66,0x514342,0x28323C),Metal.rgb(0x15191D)],startPoint:.topLeading,endPoint:.bottomTrailing)
            Canvas { ctx,s in
                for i in stride(from:CGFloat.zero,through:s.height,by:2) {
                    ctx.fill(Path(CGRect(x:0,y:i,width:s.width,height:0.6)),with:.color(.white.opacity(0.04)))
                }
                for x in [CGFloat.zero,s.width-8] {
                    ctx.fill(Path(CGRect(x:x,y:0,width:8,height:s.height)),with:.color(Metal.rgb(0x8B4628)))
                    for i in 0..<18 {
                        let shift = CGFloat(i)*0.43
                        var path = Path()
                        path.move(to:.init(x:x+shift,y:0))
                        path.addQuadCurve(to:.init(x:x+shift,y:s.height),control:.init(x:x+shift+sin(CGFloat(i))*1.7,y:s.height*0.52))
                        ctx.stroke(path,with:.color(i%2==0 ? .black.opacity(0.4) : .orange.opacity(0.36)),lineWidth:0.38)
                    }
                }
            }
        }.clipShape(box).overlay(box.strokeBorder(Color.white.opacity(0.25),lineWidth:1))
            .shadow(color:.black.opacity(0.32),radius:3,y:2)
    }
}

struct RamsFace: View {
    var body: some View {
        let shape = RoundedRectangle(cornerRadius:12,style:.continuous)
        shape.fill(LinearGradient(colors:[Metal.rgb(0xFEFDF8),Metal.rgb(0xEBEBE5)],startPoint:.top,endPoint:.bottom))
            .overlay(shape.strokeBorder(.white.opacity(0.89)))
            .shadow(color:.black.opacity(0.15),radius:1,y:1)
    }
}

struct RamsReadout: View {
    @EnvironmentObject var clock: DayClock
    let tokens: String
    let cost: String
    let detail: String
    var body: some View {
        HStack(spacing:14) {
            VStack(alignment:.leading,spacing:4) {
                Text("TOKENS TODAY").tracking(1.4)
                Text(tokens).font(.system(size:36,weight:.semibold)).tracking(-1.3).monospacedDigit()
                HStack(alignment:.firstTextBaseline,spacing:6) {
                    Text(cost).font(.system(size:22,weight:.semibold,design:.monospaced))
                        .foregroundStyle(Metal.rgb(0xAE370B))
                    Text("Est. API cost")
                }
                if !detail.isEmpty {
                    Text(detail).font(.system(size:10,design:.monospaced)).foregroundStyle(RamsSkin.muted)
                        .lineLimit(2).fixedSize(horizontal:false,vertical:true)
                }
            }
            .font(.system(size:10,weight:.semibold))
            .foregroundStyle(RamsSkin.ink)
            Spacer(minLength:0)
            StationClock().frame(width:96,height:96)
        }.padding(14).background(RamsFace())
    }
}
