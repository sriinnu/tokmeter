import SwiftUI

extension Notification.Name { static let showSampleHub = Self("ShowSampleHub") }

@main struct PreviewApp: App {
    @StateObject private var loader = TokmeterLoader()
    @StateObject private var clock = DayClock()
    @StateObject private var updater = UpdaterController()
    var body: some Scene {
        Window("Tokmeter Sky", id: "tokmeter-hub") {
            SampleWindow(loader: loader, updater: updater, theme: clock.selection).environmentObject(clock)
        }.defaultSize(width: 1440, height: 820)
        MenuBarExtra {
            TokmeterBarView(loader: loader, updater: updater, theme: clock.selection).environmentObject(clock).id(loader.isSnapshot)
        } label: { HStack(spacing: 3) { Image(systemName: "infinity"); Text(loader.isSnapshot ? "Sky" : "Demo") } }
        .menuBarExtraStyle(.window)
    }
}
enum Face: String, CaseIterable { case hub = "Hub", bar = "Menu bar", pair = "Both" }

extension AppTheme {
    func stepping(_ step: Int) -> AppTheme {
        let options = Self.allCases
        let i = options.firstIndex(of: self) ?? 0
        return options[(i + options.count + step) % options.count]
    }
}

struct SampleWindow: View {
    @ObservedObject var loader: TokmeterLoader
    @ObservedObject var updater: UpdaterController
    @EnvironmentObject var clock: DayClock
    @Binding var theme: AppTheme
    @State private var face: Face = (NSScreen.main?.visibleFrame.width ?? 0) >= 1430 ? .pair : .hub
    @State private var section: HubSection = CommandLine.arguments.contains("--agents") ? .agents : .overview
    private var themes: [AppTheme] { AppTheme.families.flatMap(\.themes) }
    private func cycle(_ step: Int) {
        theme = theme.stepping(step)
    }
    private var sampleBadge: some View {
        Menu {
            Button("My snapshot") { loader.select(snapshot:true) }.disabled(SampleSet.snapshot == nil)
            Button("Sample data") { loader.select(snapshot:false) }
            Divider()
            Text(loader.source.caption)
            Text("Usage stays frozen. The clock changes the sky.")
        } label: {
            Label(loader.isSnapshot ? loader.source.caption : "Sample data", systemImage:loader.isSnapshot ? "lock.fill" : "shippingbox")
                .font(.system(size:12,weight:.semibold))
        }.fixedSize().accessibilityLabel("Data source, " + loader.source.caption)
         .help("Switch between a single day of local usage and the sample. Both are read-only.")
    }
    private var viewControls: some View {
        HStack(spacing:10) {
                Picker("View", selection: $face) {
                    ForEach(Face.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                }.pickerStyle(.segmented).labelsHidden().fixedSize()
                Divider().frame(height: 17)
                Button { cycle(-1) } label: { Image(systemName:"chevron.left") }
                    .keyboardShortcut("[", modifiers: .command).help("Previous theme").accessibilityLabel("Previous theme")
                Picker("Theme", selection: $theme) {
                    ForEach(AppTheme.families) { family in
                        Section(family.id) {
                            ForEach(family.themes) { item in Text(item.displayName).tag(item) }
                        }
                    }
                }.labelsHidden().frame(width: 123)
                Button { cycle(1) } label: { Image(systemName:"chevron.right") }
                    .keyboardShortcut("]", modifiers: .command).help("Next theme").accessibilityLabel("Next theme")
        }.fixedSize()
    }
    var body: some View {
        VStack(spacing: 0) {
            ViewThatFits(in:.horizontal) {
                HStack(spacing:12) {
                    sampleBadge
                    if theme.followsClock {
                        Divider().frame(height:17)
                        TimeStrip(theme:theme).frame(minWidth:575)
                    }
                    Spacer(minLength:0)
                    viewControls
                }
                VStack(spacing:8) {
                    HStack { sampleBadge; Spacer(minLength:0); viewControls }
                    if theme.followsClock { TimeStrip(theme:theme) }
                }
            }.padding(.horizontal, 18).padding(.vertical, 10).background(.bar)
            Divider()
            HStack(spacing: 0) {
                if face != .bar {
                    HubView(loader: loader, theme: $theme, initialSelection: section).id(section).id(loader.isSnapshot)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                if face != .hub {
                    if face == .pair { Divider() }
                    GeometryReader { proxy in
                        TokmeterBarView(loader: loader, updater: updater, theme: $theme, usageDetailsExpanded: true, previewLimit: max(400, proxy.size.height - 26))
                            .id(loader.isSnapshot)
                            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                            .shadow(color: .black.opacity(0.25), radius: 16, y: 8)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }.frame(width: face == .pair ? 428 : nil)
                     .background(LinearGradient(colors: [Color(white: 0.24), Color(white: 0.13)], startPoint: .topLeading, endPoint: .bottomTrailing))
                }
            }
        }
        .frame(minWidth: face == .pair ? min(1440, (NSScreen.main?.visibleFrame.width ?? 1440) - 16) : (face == .bar ? 670 : 970), minHeight: 650)
        .onReceive(NotificationCenter.default.publisher(for: .showSampleHub)) { _ in face = .hub; NSApp.activate(ignoringOtherApps: true) }
        .task {
            guard let arg = CommandLine.arguments.first(where: { $0.hasPrefix("--audit=") }) else { return }
            precondition(AppTheme.defaultTheme == .terminal && themes.count == 16)
            for item in themes {
                precondition(item.stepping(1).stepping(-1) == item)
            }
            precondition(clock.previewMinute == nil)
            precondition(clock.solar.place == .vienna && clock.override == nil)
            let saved = theme
            let original = clock.solar.place
            let testPlace = SkyPlace(69.65,18.96,"Test")!
            clock.use(testPlace)
            precondition(clock.solar.place == testPlace)
            clock.use(nil)
            precondition(original == clock.solar.place)
            let today = clock.solar.start
            clock.refresh(clock.solar.end.addingTimeInterval(60))
            precondition(clock.solar.start != today)
            clock.reset()
            precondition(clock.solar.start == today)
            clock.linked = true
            clock.use(testPlace,zone:TimeZone(identifier:"Asia/Kolkata"))
            precondition(clock.solar.calendar.timeZone.identifier == "Asia/Kolkata")
            clock.use(nil)
            precondition(clock.solar.calendar.timeZone.identifier == "Europe/Vienna")
            clock.refresh(Date())
            for m in 0...clock.solar.lastIndex {
                clock.previewMinute = m
                let l = clock.light
                precondition(l.day >= 0 && l.night >= 0 && l.sunset >= -0.00001)
                precondition(clock.current == (clock.solar.isDay(clock.instant) ? AppTheme.surya : .soma))
            }
            for edge in clock.solar.today {
                precondition(clock.solar.isDay(edge.date) == edge.rising)
                precondition(clock.solar.isDay(edge.date.addingTimeInterval(-60)) != edge.rising)
            }
            clock.reset()
            theme = saved
            precondition(!clock.linked && clock.previewMinute == nil)
            let jobs = String(arg.dropFirst(8)).split(separator: ",").map(String.init)
            let client = DaemonClient.shared
            let d = client.data.daily.last!.date
            let detail = try! await client.fetchProjectDetail("sample-web")
            let activity = try! await client.fetchHubActivity(date: d, project: "sample-web", provider: "")
            let filtered = try! await client.fetchHubActivity(date: d, project: "sample-web", provider: "cursor")
            precondition(detail.providers.count == 2 && activity.day?.totals?.totalTokens == 375000 && filtered.day?.totals?.totalTokens == 25000)
            precondition(loader.totalTokens == 593000000 && loader.todayTokens == 1000000)
            if CommandLine.arguments.contains("--check-usage") {
                loader.select(snapshot:true)
                precondition(loader.isSnapshot)
                let daily = client.data.daily.last!
                precondition(daily.totalTokens == loader.todayTokens)
                for project in client.data.projects {
                    let drill = try! await client.fetchProjectDetail(project.project)
                    let chart = try! await client.fetchHubActivity(date: daily.date, project: project.project, provider: "")
                    precondition(project.totalTokens == drill.totalTokens && chart.day?.totals?.totalTokens == project.totalTokens)
                    precondition(abs((chart.day?.totals?.cost ?? -1) - project.totalCost) < 0.0001)
                }
                if CommandLine.arguments.contains("--idle") {
                    let beforeSection = section
                    let beforeFace = face
                    theme = .soma
                    face = .pair
                    for target: HubSection in [.agents, .overview] {
                        section = target
                        try? await Task.sleep(nanoseconds:2_000_000_000)
                        let cpuStart = Double(Darwin.clock())
                        try? await Task.sleep(nanoseconds:4_000_000_000)
                        let cpu = (Double(Darwin.clock()) - cpuStart)/Double(CLOCKS_PER_SEC)
                        FileHandle.standardError.write(Data("Snapshot \(target.rawValue) CPU \(cpu) over 4s\n".utf8))
                    }
                    section = beforeSection
                    face = beforeFace
                }
                try? await Task.sleep(nanoseconds:350_000_000)
                loader.select(snapshot:false)
                precondition(!loader.isSnapshot && loader.todayTokens == 1000000)
            }
            let rates = try! await client.fetchRates()
            precondition(rates.models.count == 3)
            try? await Task.sleep(nanoseconds: 450_000_000)
            for spec in jobs {
                let parts = spec.split(separator: "-").map(String.init)
                let chosen = AppTheme(rawValue: parts[0])!
                precondition(themes.contains(chosen))
                theme = chosen
                if parts.count > 2, let m = Int(parts[2]) {
                    clock.jump(to:clock.solar.at(m))
                    precondition(clock.instant == clock.solar.at(m))
                } else { clock.reset() }
                if parts.count > 3 && parts[3] == "linked" {
                    clock.linked = true
                    precondition(chosen == clock.current)
                }
                face = parts[1] == "bar" ? .bar : (parts[1] == "pair" ? .pair : .hub)
                section = HubSection(rawValue: parts[1]) ?? .overview
                try? await Task.sleep(nanoseconds: 1_550_000_000)
                guard let window = NSApp.windows.first(where: { $0.styleMask.contains(.titled) && $0.title == "Tokmeter Sky" }),
                      let view = window.contentView else { NSApp.terminate(nil); return }
                if face == .bar {
                    window.setContentSize(NSSize(width:638,height:820))
                    try? await Task.sleep(nanoseconds:350_000_000)
                }
                if CommandLine.arguments.contains("--idle") {
                    let before = Double(Darwin.clock())
                    try? await Task.sleep(nanoseconds:4_000_000_000)
                    let cost = (Double(Darwin.clock()) - before)/Double(CLOCKS_PER_SEC)
                    FileHandle.standardError.write(Data("CPU \(spec) \(cost) seconds / 4s\n".utf8))
                }
                view.layoutSubtreeIfNeeded()
                let rect = view.bounds
                guard let rep = view.bitmapImageRepForCachingDisplay(in: rect) else { fatalError("no bitmap") }
                view.cacheDisplay(in: rect, to: rep)
                let png = rep.representation(using: .png, properties: [:])!
                FileHandle.standardOutput.write(Data("SAMPLE \(spec) \(png.count) \(theme.rawValue)\n".utf8))
                FileHandle.standardOutput.write(png)
            }
            theme = saved
            try? await Task.sleep(nanoseconds: 100_000_000)
            NSApp.terminate(nil)
        }

        .onAppear {
            if CommandLine.arguments.contains("--show-sky") { clock.linked = true; clock.refresh(Date()) }
            if CommandLine.arguments.contains("--preview-surya") {
                clock.linked = true
                clock.refresh(Date())
                if let sunrise = clock.solar.rise { clock.jump(to:sunrise.addingTimeInterval(3300)) }
            }
            NSApp.activate(ignoringOtherApps: true)
        }
    }
}
