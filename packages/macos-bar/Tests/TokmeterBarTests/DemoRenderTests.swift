import AppKit
import SwiftUI
import XCTest
@testable import TokmeterBar

private struct DemoScene: Decodable {
    let caption: String
    let tokens: Int
    let signals: StatbarSignals
    let models: [ModelData]
    let projects: [ProjectData]
}

final class DemoRenderTests: XCTestCase {
    @MainActor
    func testRenderThemeReview() throws {
        guard let directory = ProcessInfo.processInfo.environment["TOKMETER_UI_QA_DIR"] else {
            throw XCTSkip("Set TOKMETER_UI_QA_DIR for theme inspection")
        }
        let root = URL(fileURLWithPath: directory)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)

        let loader = DemoFixture.makeLoader(activeBurn: true)
        let idleLoader = DemoFixture.makeLoader(activeBurn: false)

        // Ensure DayClock starts at daytime for consistent flagship review, restoring after.
        let originalPreviewMinute = DayClock.shared.previewMinute
        defer { DayClock.shared.previewMinute = originalPreviewMinute }
        DayClock.shared.setDemoHour(11.5)

        for theme in AppTheme.allCases {
            let tooltipPreview = VStack(spacing: 12) {
                DailyUsageTooltip(day: DailyUsage(date: "2026-09-07", tokens: 1_234_567, cost: 12.34), theme: theme)
                HubChartTooltip(date: "2026-09-07", daily: 12.34, tokens: 1_234_567, avg: 9.87, theme: theme)
            }.padding(16).background(theme.backgroundMode.surfaceColor)
                .environment(\.colorScheme, theme.backgroundMode.isLight ? .light : .dark)
            let tooltipRenderer = ImageRenderer(content: tooltipPreview)
            tooltipRenderer.scale = 2
            let tooltipImage = try XCTUnwrap(tooltipRenderer.nsImage)
            let tooltipBitmap = try XCTUnwrap(NSBitmapImageRep(data: XCTUnwrap(tooltipImage.tiffRepresentation)))
            try XCTUnwrap(tooltipBitmap.representation(using: .png, properties: [:]))
                .write(to: root.appendingPathComponent("\(theme.rawValue)-tooltips.png"))

            // ImageRenderer substitutes warning tiles for the native AppKit
            // controls. Host the entire sheet offscreen to capture them.
            let settings = SettingsPopover(theme: .constant(theme), loader: loader)
                .content
                .tint(theme == .paper ? Broadsheet.ink : theme.colors.accent)
                .foregroundStyle(theme.backgroundMode.primaryTextColor)
                .background(theme.backgroundMode.surfaceColor)
                .environment(\.colorScheme, theme.backgroundMode.isLight ? .light : .dark)
                .fixedSize()
            let host = NSHostingView(rootView: settings)
            let window = NSWindow(contentRect: NSRect(origin: .zero, size: host.fittingSize),
                                  styleMask: [.borderless], backing: .buffered, defer: false)
            window.contentView = host
            defer { window.contentView = nil }
            window.appearance = NSAppearance(named: theme.backgroundMode.isLight ? .aqua : .darkAqua)
            host.layoutSubtreeIfNeeded()
            let settingsBitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: settingsBitmap)
            try XCTUnwrap(settingsBitmap.representation(using: .png, properties: [:]))
                .write(to: root.appendingPathComponent("\(theme.rawValue)-settings.png"))

            for expanded in [false, true] {
                let view = VStack(alignment: .leading, spacing: 0) {
                    HeroHeader(loader: loader, theme: theme, breathToggle: false,
                               isVisible: false, showCachePanel: .constant(false))
                    UsageOverview(loader: loader, theme: theme, showUsageDetails: .constant(expanded), isVisible: false)
                        .padding(16)
                }
                .frame(width: 400)
                .background(LinearGradient(colors: theme.backgroundMode.gradientColors(),
                                           startPoint: .topLeading, endPoint: .bottomTrailing))
                .environment(\.colorScheme, theme.backgroundMode.isLight ? .light : .dark)
                let renderer = ImageRenderer(content: view)
                renderer.scale = 2
                let image = try XCTUnwrap(renderer.nsImage)
                let bitmap = try XCTUnwrap(NSBitmapImageRep(data: XCTUnwrap(image.tiffRepresentation)))
                let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                try png.write(to: root.appendingPathComponent("\(theme.rawValue)-\(expanded ? "expanded" : "collapsed").png"))
            }

            // Hub Overview across all 8 flagship themes (shows custom headers & harmonized ModelShareBar)
            let hubSuite = "DemoRenderTests-Hub-\(theme.rawValue)-\(UUID().uuidString)"
            let hubDefaults = try XCTUnwrap(UserDefaults(suiteName: hubSuite))
            hubDefaults.set(theme.rawValue, forKey: "appTheme")
            defer { hubDefaults.removePersistentDomain(forName: hubSuite) }
            try renderHostedView(
                HubView(loader: loader, initialSelection: .overview)
                    .defaultAppStorage(hubDefaults)
                    .frame(width: 1120, height: 860),
                isLight: theme.backgroundMode.isLight,
                to: root.appendingPathComponent("hub-overview-\(theme.rawValue).png")
            )
        }

        // Deck idle vs active burn (reels + VFD)
        for (label, currentLoader) in [("idle", idleLoader), ("active", loader)] {
            let deckView = VStack(alignment: .leading, spacing: 0) {
                HeroHeader(loader: currentLoader, theme: .deck, breathToggle: false,
                           isVisible: true, showCachePanel: .constant(false))
                UsageOverview(loader: currentLoader, theme: .deck, showUsageDetails: .constant(false), isVisible: true)
                    .padding(16)
            }
            .frame(width: 400)
            .background(LinearGradient(colors: AppTheme.deck.backgroundMode.gradientColors(),
                                       startPoint: .topLeading, endPoint: .bottomTrailing))
            .environment(\.colorScheme, .dark)
            try renderSwiftUIView(deckView, to: root.appendingPathComponent("deck-\(label).png"))
        }

        // Rams daytime bone-white vs sunset-night matte-charcoal dial + 5h bezel arc
        for (label, hour) in [("day", 11.5), ("night", 22.5)] {
            DayClock.shared.setDemoHour(hour)
            let ramsView = VStack(alignment: .leading, spacing: 0) {
                HeroHeader(loader: loader, theme: .rams, breathToggle: false,
                           isVisible: true, showCachePanel: .constant(false))
                UsageOverview(loader: loader, theme: .rams, showUsageDetails: .constant(false), isVisible: true)
                    .padding(16)
            }
            .frame(width: 400)
            .background(LinearGradient(colors: AppTheme.rams.backgroundMode.gradientColors(),
                                       startPoint: .topLeading, endPoint: .bottomTrailing))
            .environment(\.colorScheme, .light)
            try renderSwiftUIView(ramsView, to: root.appendingPathComponent("rams-\(label).png"))
        }

        // Surya solar phases (day, goldenHour, dusk) vs Soma (night)
        let solar = DayClock.shared.solar
        let suryaDayTarget: Date? = {
            if let rise = solar.rise, let set = solar.set {
                return rise.addingTimeInterval(set.timeIntervalSince(rise) / 2)
            }
            return nil
        }()
        let suryaGoldenTarget = solar.set?.addingTimeInterval(-35 * 60)
        let suryaDuskTarget = solar.set?.addingTimeInterval(15 * 60)
        let celestialShots: [(String, AppTheme, Date?, Double)] = [
            ("surya-day.png", .surya, suryaDayTarget, 12.0),
            ("surya-golden.png", .surya, suryaGoldenTarget, 16.0),
            ("surya-dusk.png", .surya, suryaDuskTarget, 18.0),
            ("soma-night.png", .soma, nil, 22.5),
        ]
        for (filename, theme, targetDate, fallbackHour) in celestialShots {
            if let targetDate {
                DayClock.shared.jump(to: targetDate)
            } else {
                DayClock.shared.setDemoHour(fallbackHour)
            }
            let celestialView = VStack(alignment: .leading, spacing: 14) {
                HeroHeader(loader: loader, theme: theme, breathToggle: false,
                           isVisible: true, showCachePanel: .constant(false))
                AlmanacHeader(theme: theme, subtitle: "Synthetic solar preview · \(filename)")
                    .padding(.horizontal, 16)
                    .padding(.bottom, 16)
            }
            .frame(width: 680)
            .background(LinearGradient(colors: theme.backgroundMode.gradientColors(),
                                       startPoint: .topLeading, endPoint: .bottomTrailing))
            .environment(\.colorScheme, theme.backgroundMode.isLight ? .light : .dark)
            try renderSwiftUIView(celestialView, to: root.appendingPathComponent(filename))
        }

        // AgentBoard Mission Control across key flagship themes
        DayClock.shared.setDemoHour(11.5)
        for theme in [AppTheme.terminal, .paper, .surya, .soma] {
            let suite = "DemoRenderTests-Agents-\(theme.rawValue)-\(UUID().uuidString)"
            let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
            defaults.set(theme.rawValue, forKey: "appTheme")
            defer { defaults.removePersistentDomain(forName: suite) }
            try renderHostedView(
                HubView(loader: loader, initialSelection: .agents)
                    .defaultAppStorage(defaults)
                    .frame(width: 1120, height: 820),
                isLight: theme.backgroundMode.isLight,
                to: root.appendingPathComponent("agents-\(theme.rawValue).png")
            )
        }
    }

    @MainActor
    private func renderSwiftUIView<V: View>(_ view: V, to url: URL) throws {
        let renderer = ImageRenderer(content: view)
        renderer.scale = 2
        let image = try XCTUnwrap(renderer.nsImage)
        let bitmap = try XCTUnwrap(NSBitmapImageRep(data: XCTUnwrap(image.tiffRepresentation)))
        let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
        try png.write(to: url)
    }

    @MainActor
    private func renderHostedView<V: View>(_ view: V, isLight: Bool, to url: URL) throws {
        let host = NSHostingView(rootView: view.environment(\.colorScheme, isLight ? .light : .dark))
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: host.fittingSize.width > 0 ? host.fittingSize.width : 1120,
                                height: host.fittingSize.height > 0 ? host.fittingSize.height : 820),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.appearance = NSAppearance(named: isLight ? .aqua : .darkAqua)
        window.contentView = host
        defer { window.contentView = nil }
        for _ in 0..<25 {
            host.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }
        let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: bitmap)
        try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
            .write(to: url)
    }

    /// Opt-in artifact rendering uses the production SwiftUI views and synthetic data.
    @MainActor
    func testRenderWalkthrough() throws {
        guard let directory = ProcessInfo.processInfo.environment["TOKMETER_DEMO_DIR"] else {
            throw XCTSkip("Set TOKMETER_DEMO_DIR to render the public walkthrough")
        }
        let root = URL(fileURLWithPath: directory)
        let scenes = try JSONDecoder().decode([DemoScene].self, from: Data(contentsOf: root.appendingPathComponent("snapshots.json")))
        for (index, scene) in scenes.enumerated() {
            let loader = TokmeterLoader(startPolling: false)
            loader.isWarming = false
            loader.hasFreshData = true
            loader.isDaemonAlive = true
            loader.todayTokens = scene.tokens
            loader.statbarSignals = scene.signals
            loader.todayModels = scene.models.map(TokmeterLoader.toUsage)
            loader.topModels = loader.todayModels
            loader.todayProjects = scene.projects
            let view = VStack(alignment: .leading, spacing: 0) {
                Text(scene.caption)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(.white)
                    .padding(16)
                HeroHeader(loader: loader, theme: .nocturne, breathToggle: false, isVisible: false, showCachePanel: .constant(false))
                UsageOverview(loader: loader, theme: .nocturne)
                    .padding(16)
                Spacer(minLength: 8)
                Text("DEMO DATA · API estimates are not your subscription bill")
                    .font(.system(size: 9))
                    .foregroundStyle(.secondary)
                    .padding(16)
            }
            .frame(width: 400, height: 560, alignment: .topLeading)
            .background(Color(red: 0.035, green: 0.04, blue: 0.07))
            .environment(\.colorScheme, .dark)
            let renderer = ImageRenderer(content: view)
            renderer.scale = 2
            let image = try XCTUnwrap(renderer.nsImage)
            let tiff = try XCTUnwrap(image.tiffRepresentation)
            let bitmap = try XCTUnwrap(NSBitmapImageRep(data: tiff))
            let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
            try png.write(to: root.appendingPathComponent(String(format: "scene-%02d.png", index)))
        }
    }
}
