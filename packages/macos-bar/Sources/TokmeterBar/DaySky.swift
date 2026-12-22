// DaySky.swift — Dispatches SunPrint vs MoonPrint against DayClock without @EnvironmentObject traps.

import SwiftUI

struct DaySky: View {
    let solar: Bool
    var compact = false
    @ObservedObject var clock: DayClock = .shared

    var body: some View {
        if solar {
            SunPrint(time: clock.light, compact: compact)
        } else {
            MoonPrint(time: clock.light, compact: compact)
        }
    }
}
