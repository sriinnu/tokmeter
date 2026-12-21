import SwiftUI
import Combine

extension AppTheme {
    var followsClock: Bool { celestial || self == .deck || self == .rams }
}

@MainActor final class DayClock: ObservableObject {
    // Elapsed timeline minute, not a local clock reading.
    @Published var previewMinute: Int?
    static let viennaZone = TimeZone(identifier:"Europe/Vienna")!
    private var customZone: TimeZone?
    private var lastMacZone = TimeZone.current
    @Published var linked = UserDefaults.standard.bool(forKey:"followDaylight")
    private var auditing: Bool { CommandLine.arguments.contains(where: { $0.hasPrefix("--audit=") }) }
    func followSky() {
        linked = true
        refresh(Date())
        if !auditing { UserDefaults.standard.set(true,forKey:"followDaylight") }
    }
    @Published private var choice = (AppTheme(rawValue: UserDefaults.standard.string(forKey:"appTheme") ?? "") ?? .defaultTheme).pickerCase
    var current: AppTheme {
        get { linked ? (isDay ? .surya : .soma) : choice }
        set {
            linked = false
            choice = newValue
            refresh(Date())
            if !auditing {
                UserDefaults.standard.set(false,forKey:"followDaylight")
                UserDefaults.standard.set(newValue.rawValue,forKey:"appTheme")
            }
        }
    }
    var selection: Binding<AppTheme> {
        Binding(get: { self.current }, set: { self.current = $0 })
    }
    @Published private var now = Date()
    @Published private(set) var solar = SolarDay(on:Date(),place:.vienna,zone:DayClock.viennaZone)
    @Published private(set) var override: SkyPlace?
    @Published private(set) var locating = false
    @Published private(set) var issue: String?
    private let locator = SkyLocator()
    private var update: Timer?
    private var changes = Set<AnyCancellable>()
    var locationTitle: String { solar.place.name + (override == nil ? " (default)" : "") }
    func locate() {
        locating = true
        issue = nil
        locator.locate { [weak self] value in
            self?.locating = false
            if let value { self?.use(value) }
            else { self?.issue = "Location unavailable. Check Location Services in System Settings or enter coordinates below." }
        }
    }
    func use(_ place: SkyPlace?, zone:TimeZone? = nil) {
        customZone = zone
        previewMinute = nil
        locator.cancel()
        locating = false
        issue = nil
        override = place
        refresh(Date(), force:true)
    }
    init() {
        refresh(Date())
        schedule()
        for notice in [Notification.Name.NSSystemTimeZoneDidChange, Notification.Name.NSSystemClockDidChange] {
            NotificationCenter.default.publisher(for:notice).receive(on:RunLoop.main)
                .sink { [weak self] _ in self?.reset(); self?.schedule() }.store(in:&changes)
        }
        NSWorkspace.shared.notificationCenter.publisher(for:NSWorkspace.didWakeNotification)
            .receive(on:RunLoop.main).sink { [weak self] _ in self?.refresh(Date()); self?.schedule() }.store(in:&changes)
    }
    private func schedule() {
        update?.invalidate()
        let next = Date(timeIntervalSince1970: (floor(Date().timeIntervalSince1970 / 60) + 1) * 60)
        let timer = Timer(fire:next,interval:60,repeats:true) { [weak self] _ in
            Task { @MainActor in self?.refresh(Date()) }
        }
        timer.tolerance = 1
        RunLoop.main.add(timer,forMode:.common)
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
        let zone = linked || choice.celestial
            ? (override == nil ? Self.viennaZone : (customZone ?? mac))
            : mac
        let changed = date < solar.start || date >= solar.end || zone != solar.calendar.timeZone
        if changed || force {
            if changed { previewMinute = nil }
            solar = SolarDay(on:date,place:override ?? .vienna,zone:zone)
            now = date
        } else if previewMinute == nil && Int(date.timeIntervalSince1970/60) != Int(now.timeIntervalSince1970/60) {
            now = date
        }
    }
    func reset() { previewMinute = nil; refresh(Date(),force:true) }
    var instant: Date { previewMinute.map(solar.instant) ?? now }
    var minute: Int { solar.minute(instant) }
    var cursor: Int { solar.index(instant) }
    var zoneLabel: String {
        let zone = solar.calendar.timeZone
        return zone.abbreviation(for:instant) ?? zone.identifier
    }
    var displayTime: String { time + " " + zoneLabel }
    func jump(to date: Date) { previewMinute = solar.index(date) }
    var time: String { solar.stamp(instant) }
    var hour: Double { Double(minute)/60 }
    var moon: LunarPhase { LunarPhase(at:instant, latitude:solar.place.lat) }
    var isDay: Bool { solar.isDay(instant) }
    var light: DayLight { DayLight(solar, instant) }
    var daylight: Double { light.day }
    var title: String {
        if solar.today.isEmpty { return isDay ? "Polar day" : "Polar night" }
        let p = solar.progress(instant)
        if !isDay { return light.night < 0.85 ? (p > 0.5 ? "Dawn" : "Dusk") : "Night" }
        switch p {
        case 0..<0.09: return "Dawn"
        case 0.09..<0.40: return "Morning"
        case 0.40..<0.60: return "Midday"
        case 0.60..<0.91: return "Afternoon"
        default: return "Dusk"
        }
    }

}

struct DayLight {
    let day, sunset, night, progress: Double
    let sunUp: Bool
    let moon: LunarPhase
    init(_ solar: SolarDay, _ date: Date) {
        progress = solar.progress(date)
        sunUp = solar.isDay(date)
        moon = LunarPhase(at:date, latitude:solar.place.lat)
        let altitude = SolarDay.altitude(date,solar.place)
        func ramp(_ x: Double) -> Double {
            let t = min(1,max(0,x))
            return t*t*(3-2*t)
        }
        day = ramp((altitude+0.83)/17)
        night = ramp((-altitude-0.83)/10)
        sunset = 1-day-night
    }
    func blend(_ noon: Int, _ edge: Int, _ midnight: Int) -> Color {
        func channel(_ shift: Int) -> Double {
            let a = Double(noon >> shift & 255)*day
            let b = Double(edge >> shift & 255)*sunset
            let c = Double(midnight >> shift & 255)*night
            return (a+b+c)/255
        }
        return Color(.sRGB, red: channel(16), green: channel(8), blue: channel(0))
    }
}

struct TimeStrip: View {
    @EnvironmentObject var clock: DayClock
    let theme: AppTheme
    var body: some View {
        HStack(spacing: 10) {
            Menu {
                Button("Return to now") { clock.reset() }
                Divider()
                if theme.celestial {
                    if let rise = clock.solar.rise {
                        Button("Sunrise   "+clock.solar.stamp(rise)) { clock.jump(to:rise) }
                    }
                    if let set = clock.solar.set {
                        Button("Sunset   "+clock.solar.stamp(set)) { clock.jump(to:set) }
                    }
                    Divider()
                }
                ForEach([0, 6, 9, 12, 15, 18, 21],id:\.self) { h in
                    Button(String(format:"%02d:00",h)) { clock.jump(to:clock.solar.at(h*60)) }
                }
            } label: {
                Label(clock.displayTime, systemImage: clock.isDay ? "sun.max.fill" : "moon.stars.fill")
                    .monospacedDigit()
            }.fixedSize().help("Choose a time of day")
            SkyBand()
            Button { clock.reset() } label: {
                HStack(spacing: 5) {
                    Circle().fill(clock.previewMinute == nil ? Color.green : Color.secondary.opacity(0.55)).frame(width: 6, height: 6)
                    Text("Now")
                }
            }.help("Resume current time in the selected time zone").fixedSize()
            if theme.celestial {
                Divider().frame(height:17)
                Toggle(isOn: Binding(get:{ clock.linked },set:{ enabled in
                    if enabled { clock.followSky() } else { clock.current = clock.current }
                })) {
                    Label("Day / Night", systemImage:"sun.max")
                }
                .toggleStyle(.button).fixedSize()
                .help("Follow local sunrise and sunset. Choose a theme to stop.")
                SkySettings()
            }
        }
        .controlSize(.small).tint(theme == .surya || theme == .rams ? .orange : .blue)
    }
}


struct SkyBand: View {
    @EnvironmentObject var clock: DayClock
    private var band: [Color] {
        let sky = clock.solar
        return (0...48).map { i in
            let l = DayLight(sky, sky.instant(i*sky.lastIndex/48))
            return l.blend(0x87CFE9,0xFFAA51,0x332D64)
        }
    }
    private func adjust(_ amount: Int) { clock.previewMinute = min(clock.solar.lastIndex,max(0,clock.cursor+amount)) }
    var body: some View {
        GeometryReader { geo in
            let width = max(1,geo.size.width-14)
            let x = width * Double(clock.cursor)/Double(clock.solar.lastIndex)
            ZStack(alignment:.leading) {
                Capsule()
                    .fill(LinearGradient(colors:band,startPoint:.leading,endPoint:.trailing))
                    .overlay(Capsule().strokeBorder(.primary.opacity(0.17),lineWidth:0.65))
                    .frame(height:9)
                ForEach(1..<4) { i in
                    Rectangle().fill(.black.opacity(0.37)).frame(width:1,height:6).offset(x:7+width*CGFloat(i)/4)
                }
                ForEach(clock.solar.today, id: \.date) { event in
                    Rectangle().fill(.white).frame(width:1.6,height:11)
                        .offset(x:6+width*Double(clock.solar.index(event.date))/Double(clock.solar.lastIndex))
                }
                Circle().fill(.white).overlay(Circle().strokeBorder(Color.black.opacity(0.42),lineWidth:1))
                    .frame(width:14,height:14).shadow(color:.black.opacity(0.36),radius:2,y:1).offset(x:x)
            }
            .frame(height:22)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance:0).onChanged { value in
                let t = min(1,max(0,(value.location.x-7)/width))
                clock.previewMinute = Int((t*Double(clock.solar.lastIndex)).rounded())
            })
        }
        .frame(minWidth:76,idealWidth:205,maxWidth:260,minHeight:22,maxHeight:22)
        .focusable()
        .onMoveCommand { d in if d == .left { adjust(-15) } else if d == .right { adjust(15) } }
        .accessibilityElement(children:.ignore).accessibilityLabel("Time of day").accessibilityValue(clock.displayTime)
        .accessibilityAdjustableAction { dir in adjust(dir == .increment ? 15 : -15) }
        .help("Drag through the day. Left and right arrows move 15 minutes.")
    }
}
