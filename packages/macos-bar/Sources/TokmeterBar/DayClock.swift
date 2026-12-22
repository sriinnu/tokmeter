// DayClock.swift — Local-timezone solar clock, phase computation, and demo scrubbing.
//
// Defaults to `TimeZone.current` meridian estimation (`SkyPlace.estimated`)
// when `override == nil`, preserving optional manual coordinates or single-shot
// `SkyLocator` readings. Cleans up timers and Combine observers in `deinit`.

import Combine
import SwiftUI

extension AppTheme {
    var followsClock: Bool { celestial || self == .deck || self == .rams }
}

@MainActor
final class DayClock: ObservableObject {
    static let shared = DayClock()

    /// Elapsed timeline minute for interactive scrubbing or `--hour` / `--phase` demo mode.
    @Published var previewMinute: Int? {
        didSet {
            syncTransitions()
        }
    }

    private var customZone: TimeZone?
    private var lastMacZone = TimeZone.current

    @Published private var now: Date
    @Published private(set) var solar: SolarDay
    @Published private(set) var override: SkyPlace?
    @Published private(set) var locating = false
    @Published private(set) var issue: String?
    /// Transition-only daylight flag so non-celestial root views only invalidate on sunrise/sunset flips.
    @Published private(set) var isDaylightNow: Bool
    /// Transition-only solar phase so evening wind-down listeners skip per-minute redraws.
    @Published private(set) var currentSolarPhase: SolarPhase

    private let locator = SkyLocator()
    private var update: Timer?
    private var changes = Set<AnyCancellable>()
    private let autoStartTimer: Bool

    var locationTitle: String {
        solar.place.name + (override == nil ? " (est.)" : "")
    }

    init(startTimer: Bool = true, initialDate: Date = Date()) {
        self.autoStartTimer = startTimer
        let zone = TimeZone.current
        let place = SkyPlace.estimated(for: zone, on: initialDate)
        let initialSolar = SolarDay(on: initialDate, place: place, zone: zone)
        self.now = initialDate
        self.solar = initialSolar
        self.isDaylightNow = initialSolar.isDay(initialDate)
        self.currentSolarPhase = initialSolar.solarPhase(at: initialDate)
        if startTimer {
            schedule()
            registerSystemObservers()
        }
    }

    deinit {
        update?.invalidate()
        update = nil
        changes.removeAll()
    }

    func stop() {
        update?.invalidate()
        update = nil
        changes.removeAll()
        locator.cancel()
    }

    private func registerSystemObservers() {
        for notice in [Notification.Name.NSSystemTimeZoneDidChange, Notification.Name.NSSystemClockDidChange] {
            NotificationCenter.default.publisher(for: notice)
                .receive(on: RunLoop.main)
                .sink { [weak self] _ in
                    self?.reset()
                    self?.schedule()
                }
                .store(in: &changes)
        }
        NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.willSleepNotification)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                self?.update?.invalidate()
                self?.update = nil
            }
            .store(in: &changes)
        NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.didWakeNotification)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                self?.refresh(Date())
                self?.schedule()
            }
            .store(in: &changes)
    }

    func locate() {
        locating = true
        issue = nil
        locator.locate { [weak self] value in
            self?.locating = false
            if let value {
                self?.use(value)
            } else {
                self?.issue = "Location unavailable. Check Location Services in System Settings or enter coordinates below."
            }
        }
    }

    func use(_ place: SkyPlace?, zone: TimeZone? = nil) {
        customZone = zone
        previewMinute = nil
        locator.cancel()
        locating = false
        issue = nil
        override = place
        refresh(Date(), force: true)
    }

    /// Scrubs the solar clock to a fractional hour `[0, 24]` for `--demo` previews.
    func setDemoHour(_ hour: Double?) {
        guard let hour else {
            previewMinute = nil
            return
        }
        let clamped = min(23.98, max(0, hour))
        let minutes = Int((clamped * 60).rounded())
        previewMinute = min(solar.lastIndex, max(0, minutes))
    }

    /// Resolves `.surya` / `.soma` when `autoDayNightCelestial` is enabled, leaving
    /// all non-celestial themes (`Terminal`, `Carbon`, `Paper`, `Index`, `Deck`, `Rams`) untouched.
    func resolvedTheme(for theme: AppTheme, autoDayNight: Bool) -> AppTheme {
        guard autoDayNight, theme.celestial else { return theme }
        return isDay ? .surya : .soma
    }

    private func schedule() {
        guard autoStartTimer else { return }
        update?.invalidate()
        let next = Date(timeIntervalSince1970: (floor(Date().timeIntervalSince1970 / 60) + 1) * 60)
        let timer = Timer(fire: next, interval: 60, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.refresh(Date())
            }
        }
        timer.tolerance = 5
        RunLoop.main.add(timer, forMode: .common)
        update = timer
    }

    func refresh(_ date: Date, force: Bool = false) {
        let mac = TimeZone.current
        if mac != lastMacZone {
            if override?.name == "My location" {
                override = nil
                issue = "Time zone changed. Use My Location again for new local times."
            }
            lastMacZone = mac
        }
        let zone = override == nil ? mac : (customZone ?? mac)
        let place = override ?? SkyPlace.estimated(for: zone, on: date)
        let changed = date < solar.start || date >= solar.end || zone != solar.calendar.timeZone || place != solar.place
        if changed || force {
            let nextSolar = SolarDay(on: date, place: place, zone: zone)
            solar = nextSolar
            if changed && previewMinute != nil {
                // Keep manual demo scrub within the new day's bounds.
                let clamped = min(max(0, previewMinute ?? 0), nextSolar.lastIndex)
                previewMinute = clamped
            }
            now = date
        } else if previewMinute == nil && Int(date.timeIntervalSince1970 / 60) != Int(now.timeIntervalSince1970 / 60) {
            now = date
        }
        syncTransitions()
    }

    private func syncTransitions() {
        let nextDay = isDay
        if nextDay != isDaylightNow {
            isDaylightNow = nextDay
        }
        let nextPhase = solarPhase
        if nextPhase != currentSolarPhase {
            currentSolarPhase = nextPhase
        }
    }

    func reset() {
        previewMinute = nil
        refresh(Date(), force: true)
    }

    var instant: Date { previewMinute.map(solar.instant) ?? now }
    var minute: Int { solar.minute(instant) }
    var cursor: Int { solar.index(instant) }

    var zoneLabel: String {
        let zone = solar.calendar.timeZone
        return zone.abbreviation(for: instant) ?? zone.identifier
    }

    var displayTime: String { time + " " + zoneLabel }
    func jump(to date: Date) { previewMinute = solar.index(date) }
    var time: String { solar.stamp(instant) }
    var hour: Double { Double(minute) / 60 }
    var moon: LunarPhase { LunarPhase(at: instant, latitude: solar.place.lat) }
    var isDay: Bool { solar.isDay(instant) }
    var solarPhase: SolarPhase { solar.solarPhase(at: instant) }
    var daylightFraction: Double { solar.daylightFraction(at: instant) }
    var light: DayLight { DayLight(solar, instant) }
    var daylight: Double { light.day }

    var title: String {
        if solar.today.isEmpty { return isDay ? "Polar day" : "Polar night" }
        switch solarPhase {
        case .dawn:       return "Dawn"
        case .day:
            let p = solar.progress(instant)
            if p < 0.40 { return "Morning" }
            if p < 0.62 { return "Midday" }
            return "Afternoon"
        case .goldenHour: return "Golden hour"
        case .dusk:       return "Dusk"
        case .night:      return "Night"
        }
    }
}

struct DayLight {
    let day, sunset, night, progress, daylightFraction: Double
    let sunUp: Bool
    let phase: SolarPhase
    let moon: LunarPhase

    init(_ solar: SolarDay, _ date: Date) {
        progress = solar.progress(date)
        sunUp = solar.isDay(date)
        phase = solar.solarPhase(at: date)
        daylightFraction = solar.daylightFraction(at: date)
        moon = LunarPhase(at: date, latitude: solar.place.lat)
        let altitude = SolarDay.altitude(date, solar.place)
        func ramp(_ x: Double) -> Double {
            let t = min(1, max(0, x))
            return t * t * (3 - 2 * t)
        }
        day = ramp((altitude + 0.83) / 17)
        night = ramp((-altitude - 0.83) / 10)
        sunset = max(0, 1 - day - night)
    }

    func blend(_ noon: Int, _ edge: Int, _ midnight: Int) -> Color {
        func channel(_ shift: Int) -> Double {
            let a = Double(noon >> shift & 255) * day
            let b = Double(edge >> shift & 255) * sunset
            let c = Double(midnight >> shift & 255) * night
            return (a + b + c) / 255
        }
        return Color(.sRGB, red: channel(16), green: channel(8), blue: channel(0))
    }
}

struct TimeStrip: View {
    @ObservedObject var clock: DayClock = .shared
    let theme: AppTheme

    var body: some View {
        HStack(spacing: 10) {
            Menu {
                Button("Return to now") { clock.reset() }
                Divider()
                if theme.celestial {
                    if let rise = clock.solar.rise {
                        Button("Sunrise   " + clock.solar.stamp(rise)) { clock.jump(to: rise) }
                    }
                    if let set = clock.solar.set {
                        Button("Sunset   " + clock.solar.stamp(set)) { clock.jump(to: set) }
                    }
                    Divider()
                }
                ForEach([0, 6, 9, 12, 15, 18, 21], id: \.self) { h in
                    Button(String(format: "%02d:00", h)) { clock.jump(to: clock.solar.at(h * 60)) }
                }
            } label: {
                Label(clock.displayTime, systemImage: clock.isDay ? "sun.max.fill" : "moon.stars.fill")
                    .monospacedDigit()
            }
            .fixedSize()
            .help("Choose a time of day")

            SkyBand(clock: clock)

            Button { clock.reset() } label: {
                HStack(spacing: 5) {
                    Circle()
                        .fill(clock.previewMinute == nil ? Color.green : Color.secondary.opacity(0.55))
                        .frame(width: 6, height: 6)
                    Text("Now")
                }
            }
            .help("Resume current time in the selected time zone")
            .fixedSize()

            if theme.celestial {
                Divider().frame(height: 17)
                SkySettings(clock: clock)
            }
        }
        .controlSize(.small)
        .tint(theme == .surya || theme == .rams ? .orange : .blue)
    }
}

struct SkyBand: View {
    @ObservedObject var clock: DayClock = .shared
    @State private var cachedBand: [Color] = []
    @State private var cachedBandKey: String = ""

    private var bandKey: String {
        let p = clock.solar.place
        return "\(clock.solar.start.timeIntervalSince1970)|\(p.name)|\(p.lat)|\(p.lon)"
    }

    private static func computeBand(for sky: SolarDay) -> [Color] {
        (0...48).map { i in
            let l = DayLight(sky, sky.instant(i * sky.lastIndex / 48))
            return l.blend(0x87CFE9, 0xFFAA51, 0x332D64)
        }
    }

    private var band: [Color] {
        cachedBand.isEmpty ? Self.computeBand(for: clock.solar) : cachedBand
    }

    private func refreshBandCache() {
        let key = bandKey
        guard key != cachedBandKey || cachedBand.isEmpty else { return }
        cachedBandKey = key
        cachedBand = Self.computeBand(for: clock.solar)
    }

    private func adjust(_ amount: Int) {
        clock.previewMinute = min(clock.solar.lastIndex, max(0, clock.cursor + amount))
    }

    var body: some View {
        GeometryReader { geo in
            let width = max(1, geo.size.width - 14)
            let x = width * Double(clock.cursor) / Double(max(1, clock.solar.lastIndex))
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(LinearGradient(colors: band, startPoint: .leading, endPoint: .trailing))
                    .overlay(Capsule().strokeBorder(.primary.opacity(0.17), lineWidth: 0.65))
                    .frame(height: 9)
                ForEach(1..<4) { i in
                    Rectangle()
                        .fill(.black.opacity(0.37))
                        .frame(width: 1, height: 6)
                        .offset(x: 7 + width * CGFloat(i) / 4)
                }
                ForEach(clock.solar.today, id: \.date) { event in
                    Rectangle()
                        .fill(.white)
                        .frame(width: 1.6, height: 11)
                        .offset(x: 6 + width * Double(clock.solar.index(event.date)) / Double(max(1, clock.solar.lastIndex)))
                }
                Circle()
                    .fill(.white)
                    .overlay(Circle().strokeBorder(Color.black.opacity(0.42), lineWidth: 1))
                    .frame(width: 14, height: 14)
                    .shadow(color: .black.opacity(0.36), radius: 2, y: 1)
                    .offset(x: x)
            }
            .frame(height: 22)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0).onChanged { value in
                let t = min(1, max(0, (value.location.x - 7) / width))
                clock.previewMinute = Int((t * Double(clock.solar.lastIndex)).rounded())
            })
        }
        .frame(minWidth: 76, idealWidth: 205, maxWidth: 260, minHeight: 22, maxHeight: 22)
        .focusable()
        .onMoveCommand { d in
            if d == .left { adjust(-15) }
            else if d == .right { adjust(15) }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Time of day")
        .accessibilityValue(clock.displayTime)
        .accessibilityAdjustableAction { dir in adjust(dir == .increment ? 15 : -15) }
        .onAppear(perform: refreshBandCache)
        .onChange(of: bandKey) { _, _ in refreshBandCache() }
        .help("Drag through the day. Left and right arrows move 15 minutes.")
    }
}
