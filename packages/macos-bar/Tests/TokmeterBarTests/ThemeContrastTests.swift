import AppKit
import SwiftUI
import XCTest
@testable import TokmeterBar

final class ThemeContrastTests: XCTestCase {
    @MainActor
    func testStatusInkContrastAndThemeAppearance() throws {
        for theme in AppTheme.allCases {
            for (name, color) in [("statusWarning", theme.statusWarning), ("statusSuccess", theme.statusSuccess), ("statusDanger", theme.statusDanger), ("costInk", theme.costInk)] {
                let lightHost = try renderedRGB(color, scheme: .light)
                let darkHost = try renderedRGB(color, scheme: .dark)
                for (a, b) in zip(lightHost, darkHost) { XCTAssertEqual(a, b, accuracy: 0.01) }
                if theme.backgroundMode.isLight {
                    for gray in [0.65, 0.8, 0.95] {
                        XCTAssertGreaterThanOrEqual(contrast(darkHost, [gray, gray, gray]), 4.5, "\(theme.rawValue).\(name) vs gray=\(gray) rgb=\(darkHost)")
                    }
                } else {
                    XCTAssertGreaterThan(contrast(lightHost, [0.06, 0.07, 0.10]), 4.5, "\(theme.rawValue).\(name)")
                }
            }

            let surfaceRGB = try renderedRGB(theme.backgroundMode.surfaceColor, scheme: theme.backgroundMode.isLight ? .light : .dark)
            let primaryRGB = try renderedRGB(theme.backgroundMode.primaryTextColor, scheme: theme.backgroundMode.isLight ? .light : .dark)
            let secondaryRGB = try renderedRGB(theme.backgroundMode.secondaryTextColor, scheme: theme.backgroundMode.isLight ? .light : .dark)
            XCTAssertGreaterThanOrEqual(contrast(primaryRGB, surfaceRGB), 4.5, "\(theme.rawValue) primaryTextColor")
            XCTAssertGreaterThanOrEqual(contrast(secondaryRGB, surfaceRGB), 4.5, "\(theme.rawValue) secondaryTextColor")
        }
        try renderContrastWidgets()
    }

    @MainActor
    func testTierColorAndModelShareBarContrastAcrossAllFlagshipThemes() throws {
        let tiers: [TokenTier] = [.output, .cacheRead, .cacheWrite, .input, .reasoning]
        for theme in AppTheme.allCases {
            let scheme: ColorScheme = theme.backgroundMode.isLight ? .light : .dark
            let surfaceRGB = try renderedRGB(theme.backgroundMode.surfaceColor, scheme: scheme)
            for tier in tiers {
                let tierRGB = try renderedRGB(tierColor(tier, theme: theme), scheme: scheme)
                let ratio = contrast(tierRGB, surfaceRGB)
                XCTAssertGreaterThanOrEqual(
                    ratio,
                    3.0,
                    "tierColor(\(tier)) on \(theme.rawValue) failed 3.0:1 graphic contrast (\(ratio))"
                )
            }

            let fill = compositionFill(
                output: 400,
                cacheRead: 350,
                cacheWrite: 150,
                input: 100,
                reasoning: 0,
                theme: theme,
                fallback: LinearGradient(colors: theme.barGradientColors, startPoint: .leading, endPoint: .trailing)
            )
            let bar = ModelShareBar(theme: theme, fraction: 0.72, fill: AnyShapeStyle(fill))
                .frame(width: 240)
                .padding(8)
                .background(theme.backgroundMode.surfaceColor)
                .environment(\.colorScheme, scheme)
            let renderer = ImageRenderer(content: bar)
            renderer.scale = 2
            let image = try XCTUnwrap(renderer.nsImage, "\(theme.rawValue) ModelShareBar did not render")
            XCTAssertGreaterThan(image.size.width, 100)
            XCTAssertGreaterThan(image.size.height, 4)
        }

        // Verify Surya warm sunlit parchment & Soma moonlit indigo card surfaces meet >= 4.5:1 text contrast.
        let suryaCardRGB = try renderedRGB(Metal.parchmentCard, scheme: .light)
        for text in [Metal.espresso, Metal.umber, Metal.saffronDeep, AppTheme.surya.costInk] {
            let rgb = try renderedRGB(text, scheme: .light)
            XCTAssertGreaterThanOrEqual(contrast(rgb, suryaCardRGB), 4.5, "Surya card text contrast")
        }
        let somaCardRGB = try renderedRGB(MoonInk.lake, scheme: .dark)
        for text in [MoonInk.ice, MoonInk.silver, MoonInk.turquoise, AppTheme.soma.costInk] {
            let rgb = try renderedRGB(text, scheme: .dark)
            XCTAssertGreaterThanOrEqual(contrast(rgb, somaCardRGB), 4.5, "Soma card text contrast")
        }
    }

    @MainActor
    private func renderContrastWidgets() throws {
        let directory = ProcessInfo.processInfo.environment["TOKMETER_UI_QA_DIR"]
        var repository = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { repository.deleteLastPathComponent() }
        let scenes = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf:
            repository.appendingPathComponent("docs/assets/demo/snapshots.json"))) as? [[String: Any]])
        var signals = try XCTUnwrap(scenes.last?["signals"] as? [String: Any])
        var burn = try XCTUnwrap(signals["burnRate"] as? [String: Any])
        burn["costPerHour"] = 145
        signals["burnRate"] = burn
        var pace = try XCTUnwrap(signals["pace"] as? [String: Any])
        pace["multiple"] = 15
        pace["daysOfHistory"] = 7
        signals["pace"] = pace
        let loader = TokmeterLoader(startPolling: false)
        loader.isWarming = false
        loader.totalTokens = 3_159_000
        loader.totalCost = 2701
        loader.recentDaily = [DailyUsage(date: "2020-01-01", tokens: 1_000_000, cost: 1000),
                              DailyUsage(date: "2020-01-02", tokens: 3_159_000, cost: 2701)]
        loader.statbarSignals = try JSONDecoder().decode(StatbarSignals.self,
            from: JSONSerialization.data(withJSONObject: signals))
        for theme in [AppTheme.surya, .paper, .terminal, .soma] {
            let host = NSHostingView(rootView: VStack(spacing: 14) {
                SignalsRibbon(loader: loader, theme: theme)
                StatsGrid(loader: loader, theme: theme)
            }
            .padding(16)
            .frame(width: 400)
            .fixedSize(horizontal: false, vertical: true)
            .background(theme.backgroundMode.surfaceColor)
            .environment(\.colorScheme, .dark))
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 220),
                                  styleMask: [.borderless], backing: .buffered, defer: false)
            window.appearance = NSAppearance(named: .darkAqua)
            window.contentView = host
            settleLayout(host, window: window, resizeWindow: true, maxPasses: 20, step: 0.03, minPasses: 20)
            let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            // Exercise production widgets inside a Dark Aqua native host even
            // when the selected theme is light. Both pace and delta text must
            // contain the selected theme's opaque ink in the captured pixels.
            // Paper sets normal readings in ink and keeps colour for readings
            // that need attention, so it has no success green to find; the
            // hot burn (danger) and hot pace / rising cost (warning) must show.
            let expectedInks = theme == .paper
                ? [theme.statusWarning, theme.statusDanger]
                : [theme.statusWarning, theme.statusSuccess]
            for color in expectedInks {
                let expected = try nativeRenderedRGB(color)
                var matches = 0
                pixelScan: for y in 0..<bitmap.pixelsHigh {
                    for x in 0..<bitmap.pixelsWide {
                        guard let pixel = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { continue }
                        let actual = [pixel.redComponent, pixel.greenComponent, pixel.blueComponent]
                        if zip(actual, expected).allSatisfy({ abs($0 - $1) < 0.025 }) {
                            matches += 1
                            if matches > 5 { break pixelScan }
                        }
                    }
                }
                XCTAssertGreaterThan(matches, 5, "Missing selected-theme status ink \(expected) in \(theme) widgets")
            }
            if let directory {
                try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                    .write(to: URL(fileURLWithPath: directory).appendingPathComponent("contrast-\(theme.rawValue).png"))
            }
            window.contentView = nil
        }
    }

    // Match the AppKit bitmap path used by the production widget capture.
    // ImageRenderer's offscreen color profile differs from a native window.
    @MainActor
    private func nativeRenderedRGB(_ color: Color) throws -> [Double] {
        let host = NSHostingView(rootView: color.frame(width: 10, height: 10)
            .environment(\.colorScheme, .dark))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 10, height: 10),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        defer { window.contentView = nil }
        host.layoutSubtreeIfNeeded()
        let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: bitmap)
        let pixel = try XCTUnwrap(bitmap.colorAt(x: bitmap.pixelsWide / 2,
                                               y: bitmap.pixelsHigh / 2)?.usingColorSpace(.sRGB))
        return [pixel.redComponent, pixel.greenComponent, pixel.blueComponent]
    }

    @MainActor
    private func renderedRGB(_ color: Color, scheme: ColorScheme) throws -> [Double] {
        let renderer = ImageRenderer(content: color.frame(width: 10, height: 10)
            .environment(\.colorScheme, scheme))
        let image = try XCTUnwrap(renderer.nsImage)
        let bitmap = try XCTUnwrap(NSBitmapImageRep(data: XCTUnwrap(image.tiffRepresentation)))
        let pixel = try XCTUnwrap(bitmap.colorAt(x: 5, y: 5)?.usingColorSpace(.sRGB))
        return [pixel.redComponent, pixel.greenComponent, pixel.blueComponent]
    }

    private func luminance(_ rgb: [Double]) -> Double {
        let linear = rgb.map { $0 <= 0.04045 ? $0 / 12.92 : pow(($0 + 0.055) / 1.055, 2.4) }
        return zip(linear, [0.2126, 0.7152, 0.0722]).map(*).reduce(0, +)
    }

    private func contrast(_ a: [Double], _ b: [Double]) -> Double {
        let x = luminance(a), y = luminance(b)
        return (max(x, y) + 0.05) / (min(x, y) + 0.05)
    }
}
