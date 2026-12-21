import Foundation

@main enum CheckSky {
    static func main() {
        let v = SkyPlace.vienna
        let tz = TimeZone(identifier:"Europe/Vienna")!
        func date(_ s: String)->Date { ISO8601DateFormatter().date(from: s + ":00Z")! }
        let d = SolarDay(on:date("2026-12-20T14:00"),place:v,zone:tz)
        print(d.stamp(d.rise), d.stamp(d.set), LunarPhase(at:date("2026-12-20T20:45"), latitude:48).percent)
        // timeanddate Vienna, Dec 20 2026, 07:41 / 16:02
        precondition(abs(d.minute(d.rise!)-461)<=2 && abs(d.minute(d.set!)-962)<=2)
        for t in 0..<1440 {
            let at = d.at(t)
            precondition(d.minute(at)==t && d.isDay(at) == (at >= d.rise! && at < d.set!))
            precondition((0...1).contains(d.progress(at)))
        }
        // USNO Dec 2026 primary phases in UTC
        for (t,a,lit) in [("01T06:08",270.0,0.5),("09T00:52",0,0),("17T05:42",90,0.5),("24T01:28",180,1)] {
            let m = LunarPhase(at:date("2026-12-"+t),latitude:10)
            let other = LunarPhase(at:date("2026-12-"+t),latitude:-10)
            print(m.name,m.angle,m.percent)
            precondition(abs(m.fraction - lit)<0.006 && m.litRight != other.litRight)
            precondition(abs((m.angle-a).remainder(dividingBy:360)) < 0.2)
        }
        for (day,h) in [("03-29",23),("10-25",25)] {
            let x = SolarDay(on:date("2026-"+day+"T12:00"),place:v,zone:tz)
            precondition(x.end.timeIntervalSince(x.start)==Double(h*3600))
            precondition(x.lastIndex + 1 == h*60)
            for i in 0...x.lastIndex {
                precondition(x.index(x.instant(i)) == i)
                if i > 0 { precondition(x.instant(i).timeIntervalSince(x.instant(i-1)) == 60) }
            }
            if h == 23 {
                precondition(x.minute(x.instant(119)) == 119 && x.minute(x.instant(120)) == 180)
            } else {
                precondition(x.minute(x.instant(120)) == 120 && x.minute(x.instant(180)) == 120)
                precondition(tz.secondsFromGMT(for:x.instant(120)) != tz.secondsFromGMT(for:x.instant(180)))
            }
            precondition(x.isDay(x.at(720)) && x.isDay(x.rise!) && !x.isDay(x.set!))
        }
        for month in ["06","12"] {
            let x = SolarDay(on:date("2026-"+month+"-20T12:00"),place:SkyPlace(69.65,18.96,"Tromsø")!,zone:tz)
            precondition(x.today.isEmpty && x.isDay(x.at(720)) == (month=="06"))
        }
        precondition(SkyPlace(95,0,"invalid")==nil && SkyPlace(0,-195,"invalid")==nil)
        print("All checks passed")
    }
}
