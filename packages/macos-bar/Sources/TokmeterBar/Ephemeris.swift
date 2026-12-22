// Ephemeris.swift — Local solar place estimation and Meeus astronomical ephemeris.

import Foundation

struct SkyPlace: Equatable {
    let lat: Double
    let lon: Double
    let name: String

    init?(_ lat: Double, _ lon: Double, _ name: String) {
        guard (-90...90).contains(lat), (-180...180).contains(lon) else { return nil }
        self.lat = lat
        self.lon = lon
        self.name = name
    }

    /// Explicit manual reference preset.
    static let vienna = SkyPlace(48.2082, 16.3738, "Vienna")!

    /// Local solar meridian estimation derived strictly from the device's `TimeZone`
    /// without network calls or location permissions.
    static func estimated(for zone: TimeZone = .current, on date: Date = Date()) -> SkyPlace {
        let standardSeconds = zone.secondsFromGMT(for: date)
            - (zone.isDaylightSavingTime(for: date) ? Int(zone.daylightSavingTimeOffset(for: date)) : 0)
        let lon = max(-180, min(180, Double(standardSeconds) / 240.0))
        let lat: Double = {
            let id = zone.identifier
            if id.hasPrefix("Australia/") || id.hasPrefix("Pacific/Auckland")
                || id.hasPrefix("America/Argentina") || id.hasPrefix("America/Sao_Paulo")
                || id.hasPrefix("Africa/Johannesburg") {
                return -30.0
            }
            return 35.0
        }()
        let rawCity = zone.identifier
            .split(separator: "/")
            .last
            .map { $0.replacingOccurrences(of: "_", with: " ") } ?? zone.identifier
        let label = rawCity.isEmpty || rawCity == "GMT" || rawCity == "UTC"
            ? "Local sky"
            : rawCity
        return SkyPlace(lat, lon, label) ?? .vienna
    }
}

let deg = Double.pi / 180
func norm(_ x: Double) -> Double { x - 360 * floor(x / 360) }
func sine(_ x: Double) -> Double { sin(deg * x) }
func cosine(_ x: Double) -> Double { cos(deg * x) }
func epoch(_ date: Date) -> Double { date.timeIntervalSince1970 / 86400 - 10957.5 }

// Meeus, Astronomical Algorithms, chapters 25, 47–48. Truncated series
// sufficient for a disk rendered at menu-bar scale. Angles in degrees.
func sun(_ d: Double) -> (longitude: Double, anomaly: Double) {
    let m = norm(357.52911 + 0.98560028 * d)
    let eq = (1.914602 - 0.0000001314 * d) * sine(m) + 0.019993 * sine(2 * m) + 0.000289 * sine(3 * m)
    return (norm(280.46646 + 0.98564736 * d + eq - 0.00569), m)
}

struct LunarPhase: Equatable {
    let angle: Double
    let fraction: Double
    let southern: Bool

    var litRight: Bool { (angle < 180) != southern }

    var name: String {
        switch angle {
        case 0..<6, 354...360: return "New moon"
        case 6..<84:            return "Waxing crescent"
        case 84..<96:           return "First quarter"
        case 96..<174:          return "Waxing gibbous"
        case 174..<186:         return "Full moon"
        case 186..<264:         return "Waning gibbous"
        case 264..<276:         return "Last quarter"
        default:                return "Waning crescent"
        }
    }

    var percent: Int { Int((100 * fraction).rounded()) }

    init(at date: Date, latitude: Double) {
        let d = epoch(date) + 69.184 / 86400
        let l = norm(218.31645 + 13.17639648 * d)
        let a = norm(297.85019 + 12.19074912 * d)
        let p = norm(134.96340 + 13.06499295 * d)
        let f = norm(93.27210 + 13.22935024 * d)
        let s = sun(d), m = s.anomaly
        var delta = 6.288774 * sine(p) + 1.274027 * sine(2 * a - p) + 0.658314 * sine(2 * a)
        delta += 0.213618 * sine(2 * p) - 0.185116 * sine(m) - 0.114332 * sine(2 * f)
        delta += 0.058793 * sine(2 * a - 2 * p) + 0.057066 * sine(2 * a - m - p) + 0.053322 * sine(2 * a + p)
        delta += 0.045758 * sine(2 * a - m) - 0.040923 * sine(m - p) - 0.034720 * sine(a)
        delta -= 0.030383 * sine(m + p) - 0.015327 * sine(2 * a - 2 * f) + 0.012528 * sine(p + 2 * f)
        delta += 0.010980 * sine(p - 2 * f) + 0.010675 * sine(4 * a - p) + 0.010034 * sine(3 * p)
        angle = norm(l + delta - s.longitude)
        let b = 5.128122 * sine(f) + 0.280602 * sine(p + f) + 0.277693 * sine(p - f) + 0.173237 * sine(2 * a - f)
        let cosElongation = cosine(angle) * cosine(b)
        let phase = atan2(sqrt(max(0, 1 - cosElongation * cosElongation)), 0.00257 - cosElongation)
        fraction = (1 + cos(phase)) / 2
        southern = latitude < 0
    }
}
