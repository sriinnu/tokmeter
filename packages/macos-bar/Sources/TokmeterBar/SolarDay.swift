// SolarDay.swift — NOAA sunrise/sunset solver + continuous solar phase & daylight fraction.

import Foundation

enum SolarPhase: String, CaseIterable, Equatable {
    case dawn
    case day
    case goldenHour
    case dusk
    case night

    var label: String {
        switch self {
        case .dawn:       return "Dawn"
        case .day:        return "Daylight"
        case .goldenHour: return "Golden hour"
        case .dusk:       return "Dusk"
        case .night:      return "Night"
        }
    }

    var isEveningWindDown: Bool {
        self == .dusk || self == .night
    }
}

// Solve the apparent sunrise/sunset threshold against absolute instants,
// then partition by local civil date (including 23/25-hour days).
// https://gml.noaa.gov/grad/solcalc/calcdetails.html
struct SolarDay {
    let place: SkyPlace
    let calendar: Calendar
    let start, end: Date

    struct Event {
        let date: Date
        let rising: Bool
    }

    let edges: [Event]
    let startsLit: Bool

    var today: [Event] { edges.filter { $0.date >= start && $0.date < end } }
    var rise: Date? { today.first(where: { $0.rising })?.date }
    var set: Date? { today.first(where: { !$0.rising })?.date }

    static func altitude(_ date: Date, _ place: SkyPlace) -> Double {
        let d = epoch(date)
        let lambda = sun(d).longitude
        let tilt = 23.439291 - 0.0000003563 * d
        let dec = asin(sine(tilt) * sine(lambda))
        let ra = atan2(cosine(tilt) * sine(lambda), cosine(lambda)) / deg
        let hour = norm(280.46061837 + 360.98564736629 * d + place.lon - ra)
        let z = sine(place.lat) * sin(dec) + cosine(place.lat) * cos(dec) * cosine(hour)
        return asin(min(1, max(-1, z))) / deg
    }

    init(on date: Date, place: SkyPlace, zone: TimeZone) {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = zone
        calendar = cal
        self.place = place
        let interval = cal.dateInterval(of: .day, for: date)!
        start = interval.start
        end = interval.end
        var list = [Event]()
        func lit(_ date: Date) -> Bool { Self.altitude(date, place) >= -0.833 }
        var left = interval.start.addingTimeInterval(-86400)
        let limit = interval.end.addingTimeInterval(86400)
        var above = lit(left)
        startsLit = above
        while left < limit {
            let right = left.addingTimeInterval(120)
            let next = lit(right)
            if above != next {
                var low = left, high = right
                for _ in 0..<13 {
                    let mid = low.addingTimeInterval(high.timeIntervalSince(low) / 2)
                    if lit(mid) == above { low = mid } else { high = mid }
                }
                let rounded = Date(timeIntervalSince1970: (high.timeIntervalSince1970 / 60).rounded() * 60)
                list.append(Event(date: rounded, rising: next))
            }
            above = next
            left = right
        }
        edges = list
    }

    func isDay(_ date: Date) -> Bool {
        edges.last(where: { $0.date <= date })?.rising ?? startsLit
    }

    func progress(_ date: Date) -> Double {
        guard let a = edges.last(where: { $0.date <= date }),
              let b = edges.first(where: { $0.date > date }) else {
            return date.timeIntervalSince(start) / end.timeIntervalSince(start)
        }
        return date.timeIntervalSince(a.date) / b.date.timeIntervalSince(a.date)
    }

    /// Continuous 0...1 daylight fraction for smooth sky, golden-hour, and dial transitions.
    func daylightFraction(at date: Date) -> Double {
        let altitude = Self.altitude(date, place)
        let t = min(1, max(0, (altitude + 6.0) / 20.0))
        return t * t * (3 - 2 * t)
    }

    /// Discrete solar phase derived from solar altitude and rise/set progress.
    func solarPhase(at date: Date) -> SolarPhase {
        let altitude = Self.altitude(date, place)
        let p = progress(date)
        if !isDay(date) {
            if altitude < -6.0 { return .night }
            return p >= 0.5 ? .dawn : .dusk
        }
        if altitude < 7.0 && p < 0.25 { return .dawn }
        if altitude < 13.0 && p >= 0.72 { return .goldenHour }
        return .day
    }

    // A timeline index counts actual minutes since the start of this day.
    // Wall-clock times can repeat or be absent during a daylight-saving change.
    var lastIndex: Int { Int(end.timeIntervalSince(start) / 60) - 1 }

    func index(_ date: Date) -> Int {
        min(lastIndex, max(0, Int(date.timeIntervalSince(start) / 60)))
    }

    func instant(_ index: Int) -> Date {
        start.addingTimeInterval(Double(min(lastIndex, max(0, index))) * 60)
    }

    func minute(_ date: Date) -> Int {
        calendar.component(.hour, from: date) * 60 + calendar.component(.minute, from: date)
    }

    func stamp(_ date: Date?) -> String {
        guard let date else { return "—" }
        let m = minute(date)
        return String(format: "%02d:%02d", m / 60, m % 60)
    }

    func at(_ m: Int) -> Date {
        let d = calendar.date(
            bySettingHour: m / 60,
            minute: m % 60,
            second: 0,
            of: start,
            matchingPolicy: .nextTime,
            repeatedTimePolicy: .first
        ) ?? start
        return min(end.addingTimeInterval(-60), max(start, d))
    }
}
