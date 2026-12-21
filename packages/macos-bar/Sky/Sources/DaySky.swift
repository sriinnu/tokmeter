import SwiftUI

struct DaySky: View {
    @EnvironmentObject var clock: DayClock
    let solar: Bool
    var compact = false
    var body: some View {
        if solar {
            SunPrint(time:clock.light,compact:compact)
        } else {
            MoonPrint(time:clock.light,compact:compact)
        }
    }
}
