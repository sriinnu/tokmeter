import SwiftUI

struct AlmanacBrand: View {
    let theme: AppTheme
    var body: some View {
        HStack(spacing: 10) {
            Image(nsImage:NSApp.applicationIconImage).resizable().frame(width:48,height:48)
            VStack(alignment: .leading, spacing: 3) {
                Text("Tokmeter").font(.system(size: 21,weight:.semibold,design:.serif))
                    .foregroundStyle(theme.backgroundMode.primaryTextColor)
                Text(theme.displayName.uppercased()).font(.system(size: 10,weight:.bold,design:.monospaced))
                    .tracking(3).foregroundStyle(theme.colors.secondary)
            }
        }
    }
}

struct AlmanacRail: View {
    let solar: Bool
    var body: some View {
        ZStack {
            SkyStock(solar: solar)
            GeometryReader { geo in
                AlmanacSeal(solar: solar).frame(width: 294, height: 294)
                    .opacity(solar ? 0.13 : 0.24).position(x: geo.size.width + 17, y: geo.size.height-160)
            }
        }.overlay(alignment: .trailing) {
            Rectangle().fill((solar ? Metal.gold : MoonInk.blue).opacity(0.38)).frame(width: 1)
        }.clipped().allowsHitTesting(false)
    }
}

struct SkyStock: View {
    @EnvironmentObject var clock: DayClock
    let solar: Bool
    var body: some View {
        let t = clock.light
        let a = solar ? t.blend(0x124751,0x103641,0x102039) : t.blend(0x1B3A58,0x2A264A,0x111E3D)
        let b = solar ? t.blend(0x061927,0x091C2D,0x090D1C) : t.blend(0x0B192F,0x161931,0x080F23)
        LinearGradient(colors:[a,b], startPoint:.topLeading,endPoint:.bottomTrailing)
    }
}

struct AlmanacHeader: View {
    @EnvironmentObject var clock: DayClock
    let theme: AppTheme
    private var solar: Bool { theme == .surya }
    var body: some View {
        let frame = RoundedRectangle(cornerRadius: solar ? 7 : 13)
        ZStack(alignment: .leading) {
            DaySky(solar: solar)
            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 7) {
                    Image(systemName: clock.isDay ? "sun.max.fill" : "moon.stars.fill")
                    Text(clock.title.uppercased()).tracking(1.7)
                    Text(clock.time).monospacedDigit()
                }
                .font(.system(size: 11,weight:.semibold,design:.monospaced))
                .foregroundStyle(solar ? Metal.gold : MoonInk.turquoise)
                Text("Overview")
                    .font(.system(size: 34,weight:.semibold,design:.serif))
                    .foregroundStyle(solar ? Metal.pearl : MoonInk.ice)
                HStack(spacing:5) {
                    if solar {
                        Image(systemName:"sunrise.fill")
                        Text(clock.solar.stamp(clock.solar.rise))
                        Image(systemName:"sunset.fill").padding(.leading,6)
                        Text(clock.solar.stamp(clock.solar.set))
                    } else {
                        PhaseIcon(phase:clock.moon).frame(width:17,height:17)
                        Text(clock.moon.name + " · " + String(clock.moon.percent) + "%")
                    }
                }.font(.system(size:12,weight:.semibold)).monospacedDigit()
                    .foregroundStyle(solar ? Metal.gold : MoonInk.ice)
                Text("API estimates + tool reports")
                    .font(.system(size: 11,weight:.medium)).foregroundStyle(Metal.pearl)
                    .fixedSize(horizontal: false, vertical: true)
            }.padding(.leading, 22)
        }
        .frame(height: 163)
        .clipShape(frame)
        .overlay(frame.strokeBorder(theme.colors.secondary.opacity(0.55),lineWidth:0.9))
    }
}
