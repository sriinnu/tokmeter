// AlmanacHub.swift — Celestial Hub header, rail, and brand mark using standalone AlmanacSeal.

import SwiftUI

struct AlmanacBrand: View {
    let theme: AppTheme
    @ObservedObject var clock: DayClock = .shared

    var body: some View {
        HStack(spacing: 10) {
            AlmanacSeal(solar: theme == .surya, lunarPhase: clock.moon)
                .frame(width: 44, height: 44)
            VStack(alignment: .leading, spacing: 3) {
                Text("Tokmeter")
                    .font(.system(size: 21, weight: .semibold, design: .serif))
                    .foregroundStyle(theme.backgroundMode.primaryTextColor)
                Text(theme.displayName.uppercased())
                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                    .tracking(3)
                    .foregroundStyle(theme == .surya ? Metal.saffron : MoonInk.blue)
            }
        }
    }
}

struct AlmanacRail: View {
    let solar: Bool
    @ObservedObject var clock: DayClock = .shared

    var body: some View {
        ZStack {
            SkyStock(solar: solar, clock: clock)
            GeometryReader { geo in
                AlmanacSeal(solar: solar, lunarPhase: clock.moon)
                    .frame(width: 294, height: 294)
                    .opacity(solar ? 0.14 : 0.24)
                    .position(x: geo.size.width + 17, y: geo.size.height - 160)
            }
        }
        .overlay(alignment: .trailing) {
            Rectangle()
                .fill((solar ? Metal.saffronGold : MoonInk.blue).opacity(0.35))
                .frame(width: 1)
        }
        .clipped()
        .allowsHitTesting(false)
    }
}

struct SkyStock: View {
    let solar: Bool
    @ObservedObject var clock: DayClock = .shared

    var body: some View {
        let t = clock.light
        let a = solar ? t.blend(0xF7ECD7, 0xF5D9B5, 0xEADEC8) : t.blend(0x132544, 0x222449, 0x0C1731)
        let b = solar ? t.blend(0xEFE0C2, 0xECC89B, 0xE2D1B3) : t.blend(0x0B1830, 0x161931, 0x080F23)
        LinearGradient(colors: [a, b], startPoint: .topLeading, endPoint: .bottomTrailing)
    }
}

struct AlmanacHeader: View {
    @ObservedObject var clock: DayClock = .shared
    let theme: AppTheme
    var subtitle: String = "API estimates + tool reports"
    var eveningWindDownVisible: Bool = false

    private var solar: Bool { theme == .surya }
    private var kickerColor: Color { solar ? Metal.saffronDeep : MoonInk.turquoise }
    private var headlineColor: Color { solar ? Metal.espresso : MoonInk.ice }
    private var subColor: Color { solar ? Metal.umber : MoonInk.silver }

    var body: some View {
        let frame = RoundedRectangle(cornerRadius: solar ? 7 : 13, style: .continuous)
        ZStack(alignment: .leading) {
            DaySky(solar: solar, compact: false, clock: clock)
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 7) {
                    Image(systemName: solar && clock.isDay ? "sun.max.fill" : "moon.stars.fill")
                    Text(!solar && clock.isDay ? "SOMA" : clock.title.uppercased()).tracking(1.7)
                    Text(clock.time).monospacedDigit()
                }
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(kickerColor)

                Text("Overview")
                    .font(.system(size: 32, weight: .semibold, design: .serif))
                    .foregroundStyle(headlineColor)

                HStack(spacing: 5) {
                    if solar {
                        Image(systemName: "sunrise.fill")
                        Text(clock.solar.stamp(clock.solar.rise))
                        Image(systemName: "sunset.fill").padding(.leading, 6)
                        Text(clock.solar.stamp(clock.solar.set))
                    } else {
                        PhaseIcon(phase: clock.moon).frame(width: 17, height: 17)
                        Text(clock.moon.name + " · " + String(clock.moon.percent) + "%")
                    }
                }
                .font(.system(size: 12, weight: .semibold))
                .monospacedDigit()
                .foregroundStyle(kickerColor)

                Text(eveningWindDownVisible ? "Evening wind-down · \(subtitle)" : subtitle)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(subColor)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: solar ? 182 : 196, alignment: .leading)
            .padding(.leading, 22)
        }
        .frame(height: 163)
        .clipShape(frame)
        .overlay(frame.strokeBorder(theme.colors.accent.opacity(0.45), lineWidth: 0.9))
    }
}
