import AppKit
import SwiftUI
import XCTest

@testable import TokmeterBar

/// Regression guards for the bar audit fixes: unit boundaries, retired-theme
/// migration, selected-chip contrast and the auto-start backoff schedule.
final class BarFixesTests: XCTestCase {
    private func usage(_ model: String, _ provider: String, cost: Double, tokens: Int = 1) -> ModelUsage {
        ModelUsage(model: model, provider: provider, cost: cost, tokens: tokens,
                   inputTokens: 1, outputTokens: 0, cacheReadTokens: 0,
                   cacheWriteTokens: 0, reasoningTokens: 0)
    }

    /// The shape of a real day: DeepSeek did most of its work cheaply and ranks
    /// below five costlier models from other providers.
    func testModelListKeepsCheapProviderBelowTheCut() {
        var models = (0..<9).map { usage("claude-\($0)", "claude-code", cost: Double(20 - $0)) }
        models.append(usage("deepseek-flash", "deepseek-harness", cost: 1))
        models.append(usage("deepseek-pro", "deepseek-harness", cost: 0.5))
        models.append(usage("gpt", "codex", cost: 0.25))

        let names = ModelsSection.rankedWithEveryProvider(models).map(\.model)

        XCTAssertEqual(names, ["claude-0", "claude-1", "claude-2", "claude-3", "claude-4",
                               "deepseek-flash", "gpt"])
    }

    func testModelListAddsNothingWhenTopFiveCoverEveryProvider() {
        let models = (0..<8).map { usage("m\($0)", $0 == 0 ? "codex" : "claude-code", cost: Double(9 - $0)) }
        XCTAssertEqual(ModelsSection.rankedWithEveryProvider(models).map(\.model),
                       ["m0", "m1", "m2", "m3", "m4"])
    }

    /// The shape of a real day: a free OpenCode model below five paid ones.
    func testModelListGivesAFreeProviderARow() {
        let models = (0..<5).map { usage("m\($0)", "codex", cost: Double(9 - $0)) }
            + [usage("beam-free", "opencode", cost: 0, tokens: 966_252)]
        XCTAssertEqual(ModelsSection.rankedWithEveryProvider(models).last?.model, "beam-free")
    }

    func testFreeModelsRankByTokensWhateverOrderTheyArriveIn() {
        let quiet = usage("quiet-free", "opencode", cost: 0, tokens: 10)
        let busy = usage("busy-free", "opencode", cost: 0, tokens: 5_000)
        XCTAssertEqual(ModelsSection.rankedWithEveryProvider([quiet, busy], limit: 1).map(\.model), ["busy-free"])
    }

    func testZeroCostSlotsTakeTheBusiestAndSkipRankedRows() {
        let ranked = [usage("beam-free", "opencode", cost: 0, tokens: 900)]
        let models = ranked + [
            usage("a", "kimi", cost: 0, tokens: 1),
            usage("b", "kimi", cost: 0, tokens: 40),
            usage("c", "kimi", cost: 0, tokens: 30),
            usage("d", "kimi", cost: 0, tokens: 20),
            usage("paid", "codex", cost: 2, tokens: 99),
        ]
        XCTAssertEqual(ModelsSection.zeroCostSlots(models, excluding: ranked).map(\.model), ["b", "c", "d"])
    }

    func testRowMoneyStaysNarrowAtAnySize() {
        XCTAssertEqual(Fmt.money(9_999.99), "$9,999.99")
        XCTAssertEqual(Fmt.money(9_999.996), "$10,000")
        XCTAssertEqual(Fmt.money(25_748.05), "$25,748")
        XCTAssertEqual(Fmt.money(999_999.4), "$999,999")
        XCTAssertEqual(Fmt.money(999_999.6), "$1.00M")
        XCTAssertEqual(Fmt.money(1_250_000), "$1.25M")
        XCTAssertEqual(Fmt.money(999_994_000), "$999.99M")
        XCTAssertEqual(Fmt.money(1_250_000_000), "$1.25B")
        for amount in stride(from: 1.0, to: 1e11, by: 7_919_333.0) {
            XCTAssertLessThanOrEqual(Fmt.money(amount).count, 9, "\(amount)")
        }
    }

    func testTotalsKeepShorteningPastAMillion() {
        XCTAssertEqual(Fmt.cost(999_400), "$999K")
        XCTAssertEqual(Fmt.cost(999_600), "$1.0M")
        XCTAssertEqual(Fmt.cost(1_500_000), "$1.5M")
        XCTAssertEqual(Fmt.cost(48_000_000), "$48M")
        XCTAssertEqual(Fmt.cost(1_200_000_000), "$1.2B")
    }

    func testTooltipKeepsEveryCent() {
        XCTAssertEqual(Fmt.moneyExact(1_250_000.42), "$1,250,000.42")
    }

    func testFreeModelIdsAndRoutes() {
        XCTAssertTrue(Fmt.isFreeModel("beam-free@opencode"))
        XCTAssertTrue(Fmt.isFreeModel("poolside/laguna-m.1-20260312:free"))
        XCTAssertFalse(Fmt.isFreeModel("codex-auto-review"))
        XCTAssertFalse(Fmt.isFreeModel("freestyle-1"))
        XCTAssertEqual(Fmt.rowModelName("beam-free@opencode"), "beam-free")
        XCTAssertEqual(Fmt.servedBy("beam-free@opencode"), "opencode")
        // Other screens keep the full id, where no line beneath names the route.
        XCTAssertEqual(Fmt.shortModel("beam-free@opencode"), "beam-free@opencode")
    }

    /// Vertex dates its models with the same "@". Neither is a route.
    func testVertexDateIsNotARoute() {
        XCTAssertNil(Fmt.servedBy("claude-sonnet-4@20250514"))
        XCTAssertEqual(Fmt.rowModelName("claude-sonnet-4@20250514"), "sonnet-4@20250514")
        XCTAssertFalse(Fmt.isFreeModel("claude-sonnet-4@20250514"))
    }

    /// OpenCode reports a free model's $0, so the cost basis says it's priced.
    /// It must still read as free, not $0.00.
    func testReportedZeroOnAFreeModelStillHidesThePrice() throws {
        let reported = try JSONDecoder().decode(CostBasis.self, from: Data(
            #"{"reportedRecords":3,"estimatedRecords":0,"unavailableRecords":0,"reportedCost":0,"estimatedCost":0,"unclassifiedCost":0}"#.utf8))
        XCTAssertTrue(ModelsSection.hidesPrice(usage("beam-free@opencode", "opencode", cost: 0), basis: reported))
        XCTAssertFalse(ModelsSection.hidesPrice(usage("glm-4.7", "opencode", cost: 0), basis: reported))
        XCTAssertTrue(ModelsSection.hidesPrice(usage("codex-auto-review", "codex", cost: 0), basis: nil))
        XCTAssertFalse(ModelsSection.hidesPrice(usage("beam-free", "opencode", cost: 1), basis: nil))
    }

    @MainActor
    func testEveryMappedAgentHasADrawableLogo() {
        XCTAssertFalse(ProviderLogos.logoIDs.isEmpty)
        for provider in ProviderLogos.logoIDs.keys {
            let image = ProviderLogos.image(for: provider)
            XCTAssertNotNil(image, provider)
            XCTAssertGreaterThan(image?.size.width ?? 0, 0, provider)
            XCTAssertEqual(image?.isTemplate, true, provider)
        }
        XCTAssertNotNil(ProviderLogos.image(for: "antigravity"))
        XCTAssertNotNil(ProviderLogos.image(for: "ribhu"))
        XCTAssertNil(ProviderLogos.image(for: "custom"))
        XCTAssertEqual(ProviderLogos.displayName("ribhu"), "Ribhu")
        XCTAssertEqual(ProviderLogos.displayName("brand-new-agent"), "brand-new-agent")
    }

    /// The daemon's real shape, trimmed: extra fields must not break decoding,
    /// and an older daemon without these fields must still decode.
    func testProjectDecodesAgentsAndOlderDaemons() throws {
        let json = #"""
        {"project":"tokmeter","totalCost":12.4,"totalTokens":900,"activeDays":1,"lastUsed":1,"dailyBreakdown":[],
         "providers":[{"provider":"antigravity","totalTokens":300,"cost":3.4,"models":["opus"],"percentageOfTotal":1},
                      {"provider":"claude-code","totalTokens":600,"cost":9,"models":["opus"],"percentageOfTotal":1},
                      {"provider":"cursor","totalTokens":0,"cost":0,"models":[],"percentageOfTotal":0}],
         "models":[{"provider":"claude-code","model":"opus","totalTokens":600,"cost":9,"inputTokens":1},
                   {"provider":"antigravity","model":"opus","totalTokens":300,"cost":3.4,"inputTokens":1}]}
        """#
        let project = try JSONDecoder().decode(ProjectData.self, from: Data(json.utf8))
        XCTAssertEqual(project.agents.map(\.provider), ["claude-code", "antigravity"])
        XCTAssertEqual(project.agents.shares[0], 9 / 12.4, accuracy: 0.0001)
        XCTAssertEqual(project.agentModels.map(\.id), ["claude-code::opus", "antigravity::opus"])
        let older = try JSONDecoder().decode(ProjectData.self, from: Data(
            #"{"project":"old","totalCost":1,"totalTokens":1,"activeDays":1,"lastUsed":1}"#.utf8))
        XCTAssertTrue(older.agents.isEmpty)
        XCTAssertTrue(older.uniqueModels.isEmpty)
    }

    func testProjectUniqueModelsDeduplicatesAcrossHarnessesAndHandlesFreeAndSynthetic() throws {
        let json = #"""
        {"project":"tokmeter","totalCost":18.7,"totalTokens":55400000,"activeDays":4,"lastUsed":1,
         "providers":[{"provider":"antigravity","totalTokens":54200000,"cost":18.7,"models":[],"percentageOfTotal":1}],
         "models":[
           {"provider":"claude-code","model":"<synthetic>","totalTokens":0,"cost":0},
           {"provider":"antigravity","model":"gpt-astra","totalTokens":7100000,"cost":14.2},
           {"provider":"antigravity","model":"gpt-oss","totalTokens":12400000,"cost":3.1},
           {"provider":"antigravity","model":"gemini-carbon","totalTokens":34700000,"cost":1.4},
           {"provider":"opencode","model":"deepseek-flash-free","totalTokens":1200000,"cost":0},
           {"provider":"claude-code","model":"gpt-astra@vertex","totalTokens":500000,"cost":0.8}
         ]}
        """#
        let project = try JSONDecoder().decode(ProjectData.self, from: Data(json.utf8))
        let unique = project.uniqueModels
        XCTAssertEqual(unique.map(\.model), ["gpt-astra", "gpt-oss", "gemini-carbon", "deepseek-flash-free"])
        XCTAssertEqual(unique[0].cost, 15.0, accuracy: 0.0001)
        XCTAssertEqual(unique[0].providers, ["antigravity", "claude-code"])
        XCTAssertEqual(unique[3].legendAmount, "1.2M tok")
        XCTAssertEqual(project.topModelsInlineSummary, "gpt-astra, gpt-oss, gemini-carbon +1")
        XCTAssertEqual(unique.shares.reduce(0, +), 1.0, accuracy: 0.0001)
    }

    func testRateCardExplainsItsPriceFlags() throws {
        func card(_ flags: String) throws -> ModelRateCard {
            let rate = #"{"perMillion":1,"derived":false}"#
            let json = """
            {"model":"m","provider":"p","source":{"tier":"manifest"}\(flags),"effectivePerMillion":null,
             "rates":{"input":\(rate),"output":\(rate),"cacheRead":\(rate),"cacheWrite":\(rate),"cacheWrite1h":\(rate),"reasoning":\(rate)},
             "usage":{"inputTokens":0,"outputTokens":0,"cacheReadTokens":0,"cacheWriteTokens":0,"reasoningTokens":0,"totalTokens":0,"cost":0}}
            """
            return try JSONDecoder().decode(ModelRateCard.self, from: Data(json.utf8))
        }
        XCTAssertNil(try card("").priceWarning)
        XCTAssertEqual(try card(#","priceFlags":["disputed"]"#).priceWarning, "Price disputed: its sources list different rates.")
        XCTAssertTrue(try XCTUnwrap(card(#","priceFlags":["single-source","held"]"#).priceWarning).hasPrefix("New price held back"))
        XCTAssertEqual(try card(#","priceFlags":["single-source"]"#).priceWarning, "Big price move accepted on one source's word.")
    }

    func testAgentLegendShowsTokensWhenThereAreNoDollars() {
        XCTAssertEqual(ProjectAgent(provider: "codex", totalTokens: 9, cost: 3_727.86).legendAmount, "$3.7K")
        XCTAssertEqual(ProjectAgent(provider: "opencode", totalTokens: 1_400_000, cost: 0).legendAmount, "1.4M tokens")
    }

    func testAgentSharesFallBackToTokensWhenEverythingIsFree() {
        let free = [ProjectAgent(provider: "opencode", totalTokens: 300, cost: 0),
                    ProjectAgent(provider: "kimi", totalTokens: 100, cost: 0)]
        XCTAssertEqual(free.shares, [0.75, 0.25])
        XCTAssertEqual([ProjectAgent(provider: "x", totalTokens: 0, cost: 0)].shares, [0])
    }

    func testNumberPicksUnitAfterRounding() {
        XCTAssertEqual(Fmt.number(999), "999")
        XCTAssertEqual(Fmt.number(999_949), "999.9K")
        XCTAssertEqual(Fmt.number(999_950), "1.0M")
        XCTAssertEqual(Fmt.number(999_950_000), "1.0B")
    }

    func testCostPicksUnitAfterRounding() {
        XCTAssertEqual(Fmt.cost(99.994), "$99.99")
        XCTAssertEqual(Fmt.cost(99.996), "$100")
        XCTAssertEqual(Fmt.cost(999.4), "$999")
        XCTAssertEqual(Fmt.cost(999.6), "$1.0K")
        XCTAssertEqual(Fmt.cost(9_960), "$10K")
    }

    func testIntervalLabel() {
        XCTAssertEqual(Fmt.interval(30), "30s")
        XCTAssertEqual(Fmt.interval(300), "5m")
        XCTAssertEqual(Fmt.interval(90), "1m 30s")
    }

    func testCacheSplitPercentsNeverExceedHundred() {
        let a = Fmt.cacheSplitPercents(hit: 0.865, miss: 0.105, write: 0.030)
        XCTAssertEqual(a.hit + a.miss + a.write, 100)
        XCTAssertLessThanOrEqual(a.hit + a.miss, 100)
        XCTAssertEqual(a.hit, 87)
        XCTAssertEqual(a.miss, 10)
        XCTAssertEqual(a.write, 3)

        let b = Fmt.cacheSplitPercents(hit: 0.865, miss: 0.135, write: 0.0)
        XCTAssertEqual(b.hit + b.miss + b.write, 100)
        XCTAssertLessThanOrEqual(b.hit + b.miss, 100)
        XCTAssertEqual(b.hit, 87)
        XCTAssertEqual(b.miss, 13)
        XCTAssertEqual(b.write, 0)

        let c = Fmt.cacheSplitPercents(hit: 0.87, miss: 0.10, write: 0.03)
        XCTAssertEqual(c.hit, 87)
        XCTAssertEqual(c.miss, 10)
        XCTAssertEqual(c.write, 3)

        let over = Fmt.cacheSplitPercents(hit: 0.865, miss: 0.135, write: 0.031)
        XCTAssertLessThanOrEqual(over.hit + over.miss, 100)
        XCTAssertEqual(over.write, 3)

        let nonFinite = Fmt.cacheSplitPercents(hit: .nan, miss: -0.2, write: 0)
        XCTAssertEqual(nonFinite.hit, 0)
        XCTAssertEqual(nonFinite.miss, 0)
        XCTAssertEqual(nonFinite.write, 0)
    }

    func testAspectFillRectLocksAnchorYAndCoversBounds() {
        let bounds = CGRect(x: 200, y: 0, width: 400, height: 180)
        let image = CGSize(width: 1448, height: 483) // tall overflow when scaled to 400px width? Actually 1448/483=3.0 -> 400x133 -> scaled to h=180 -> 540x180
        let centered = aspectFillRect(imageSize: image, in: bounds)
        XCTAssertLessThanOrEqual(centered.minX, bounds.minX)
        XCTAssertGreaterThanOrEqual(centered.maxX, bounds.maxX)
        XCTAssertLessThanOrEqual(centered.minY, bounds.minY)
        XCTAssertGreaterThanOrEqual(centered.maxY, bounds.maxY)

        // Wide container forces vertical overflow so anchorY=0.75 locks the 75% horizon line.
        let wideBounds = CGRect(x: 275, y: 0, width: 642, height: 180)
        let horizonLocked = aspectFillRect(imageSize: image, in: wideBounds, anchorY: 0.75)
        XCTAssertGreaterThan(horizonLocked.height, wideBounds.height)
        XCTAssertEqual(horizonLocked.minY + horizonLocked.height * 0.75, wideBounds.minY + wideBounds.height * 0.75, accuracy: 0.01)
        XCTAssertLessThanOrEqual(horizonLocked.minY, wideBounds.minY)
        XCTAssertGreaterThanOrEqual(horizonLocked.maxY, wideBounds.maxY)

        let clampedLow = aspectFillRect(imageSize: image, in: wideBounds, anchorY: -0.5)
        XCTAssertEqual(clampedLow.minY, wideBounds.minY, accuracy: 0.01)
        let clampedHigh = aspectFillRect(imageSize: image, in: wideBounds, anchorY: 1.5)
        XCTAssertEqual(clampedHigh.maxY, wideBounds.maxY, accuracy: 0.01)
    }

    func testTerminalDefaultAndVisibleThemePreferences() throws {
        let suite = "ThemeCatalogTests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        AppTheme.migrateStoredPreference(defaults)
        XCTAssertNil(defaults.string(forKey: "appTheme"))
        XCTAssertEqual(AppTheme.defaultTheme, .terminal)
        XCTAssertEqual(AppTheme.allCases.count, 8)
        XCTAssertEqual(AppTheme.allCases.first, .terminal)
        let visible = AppTheme.families.flatMap(\.themes)
        XCTAssertEqual(visible.count, 8)
        XCTAssertEqual(visible.count, Set(visible).count)
        XCTAssertEqual(Set(visible), [.terminal, .nocturne, .paper, .index,
                                      .deck, .rams, .surya, .soma])
        for theme in visible {
            defaults.set(theme.rawValue, forKey: "appTheme")
            AppTheme.migrateStoredPreference(defaults)
            XCTAssertEqual(defaults.string(forKey: "appTheme"), theme.rawValue)
            XCTAssertEqual(theme.pickerCase, theme)
        }
    }

    func testRetiredThemesMigrateToAVisibleOne() throws {
        let suite = "BarFixesTests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let retiredExpectations: [(String, AppTheme)] = [
            ("bloom", .index),
            ("orbit", .index),
            ("pump", .deck),
            ("glass", .index),
            ("aurora", .nocturne),
            ("nebula", .nocturne),
            ("meter", .rams),
            ("passbook", .index),
            ("daylight", .paper),
            ("synthwave", .soma),
            ("hud", .terminal),
            ("blueprint", .terminal),
            ("noise", .paper),
            ("mint", .paper),
        ]
        XCTAssertEqual(retiredExpectations.count, 14)

        for (stored, expected) in retiredExpectations {
            XCTAssertEqual(AppTheme.resolve(rawValue: stored), expected, "resolve(\(stored))")
            XCTAssertEqual(AppTheme.resolve(rawValue: "  \(stored.uppercased()) "), expected, "normalized resolve(\(stored))")
            XCTAssertEqual(AppTheme(rawValue: stored), expected, "init(rawValue: \(stored))")
            defaults.set(stored, forKey: "appTheme")
            AppTheme.migrateStoredPreference(defaults)
            XCTAssertEqual(defaults.string(forKey: "appTheme"), expected.rawValue, stored)
            XCTAssertTrue(AppTheme.allCases.contains(expected))
        }

        // Unknown raw strings fall back to default `.terminal`.
        XCTAssertEqual(AppTheme.resolve(rawValue: "nonexistent-theme"), .terminal)
        XCTAssertNil(AppTheme(rawValue: "nonexistent-theme"))
    }

    /// Ink on the selected fill must clear 4.5:1 against every stop, for
    /// every visible theme. White over phosphor green was ~1.3:1.
    func testSelectedChipInkContrastsWithEveryStop() {
        for theme in AppTheme.allCases {
            let ink = luminance(theme.onSelectedInk, over: .black)
            for stop in theme.selectedFill {
                let l = luminance(stop, over: .black)
                let ratio = (max(ink, l) + 0.05) / (min(ink, l) + 0.05)
                XCTAssertGreaterThanOrEqual(ratio, 4.5, "\(theme.displayName)")
            }
        }
    }

    private func luminance(_ color: Color, over backdrop: NSColor) -> Double {
        let ns = NSColor(color).usingColorSpace(.sRGB)!
        let a = Double(ns.alphaComponent)
        let base = backdrop.usingColorSpace(.sRGB)!
        func ch(_ c: CGFloat, _ b: CGFloat) -> Double {
            let v = Double(c) * a + Double(b) * (1 - a)
            return v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * ch(ns.redComponent, base.redComponent)
            + 0.7152 * ch(ns.greenComponent, base.greenComponent)
            + 0.0722 * ch(ns.blueComponent, base.blueComponent)
    }

    func testDevBuildPinsDaemonToBaseRelease() {
        XCTAssertEqual(NodeToolchain.daemonArguments(version: "1.14.1-dev"),
                       ["--yes", "@sriinnu/tokmeter-mcp@1.14.1", "daemon", "start"])
        XCTAssertEqual(NodeToolchain.daemonArguments(version: "1.14.1"),
                       ["--yes", "@sriinnu/tokmeter-mcp@1.14.1", "daemon", "start"])
    }

    @MainActor
    func testPanelVisibilityDeallocatesAfterAttachAndDetach() async {
        weak var weakVisibility: PanelVisibility?
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 400, height: 320),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        do {
            let visibility = PanelVisibility()
            weakVisibility = visibility
            visibility.attach(to: window)
            NotificationCenter.default.post(name: NSWindow.didChangeOcclusionStateNotification, object: window)
            NotificationCenter.default.post(name: NSWindow.didChangeScreenNotification, object: window)
            NotificationCenter.default.post(name: NSApplication.didChangeScreenParametersNotification, object: nil)
            await Task.yield()
            visibility.detach()
            window.contentView = nil
        }
        for _ in 0..<6 {
            try? await Task.sleep(nanoseconds: 10_000_000)
            await Task.yield()
        }
        XCTAssertNil(weakVisibility, "PanelVisibility must release all observer captures after detach")
        window.close()
    }

    @MainActor
    func testSkinFootersFitWithin400PtAndTerminalOfflineHeroOmitsReady() {
        let loader = TokmeterLoader(startPolling: false)
        loader.isLoading = true
        loader.isWarming = false
        loader.isDaemonAlive = false
        loader.lastError = nil
        XCTAssertEqual(loader.daemonPhase, .offline)

        let updater = UpdaterController(startingUpdater: false)
        for theme in [AppTheme.deck, .rams, .surya, .soma, .terminal, .paper, .index, .nocturne] {
            let host = NSHostingView(
                rootView: FooterBar(
                    loader: loader,
                    updater: updater,
                    theme: .constant(theme),
                    showSettings: .constant(false),
                    showAnomalyPanel: .constant(false),
                    isVisible: true
                )
                .frame(width: 400)
                .environment(\.colorScheme, theme.backgroundMode.isLight ? .light : .dark)
            )
            host.frame = NSRect(x: 0, y: 0, width: 400, height: 120)
            host.layoutSubtreeIfNeeded()
            XCTAssertLessThanOrEqual(host.fittingSize.width, 401, "\(theme.rawValue) footer overflowed 400pt")
            XCTAssertGreaterThan(host.fittingSize.height, 0, "\(theme.rawValue) footer had zero height")
        }

        let terminalHero = HeroHeader(
            loader: loader,
            theme: .terminal,
            breathToggle: false,
            isVisible: true,
            showCachePanel: .constant(false)
        )
        XCTAssertEqual(terminalHero.resolvedStatusKind, .offline, "Offline terminal hero must not render live/READY_ state")

        let heroHost = NSHostingView(
            rootView: terminalHero
                .frame(width: 400)
                .environment(\.colorScheme, .dark)
        )
        let heroWindow = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 400, height: 220),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        heroWindow.isReleasedWhenClosed = false
        heroWindow.contentView = heroHost
        for _ in 0..<5 {
            heroHost.layoutSubtreeIfNeeded()
            heroWindow.setContentSize(heroHost.fittingSize)
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.02))
        }
        XCTAssertLessThanOrEqual(heroHost.fittingSize.width, 401)
        XCTAssertGreaterThan(heroHost.fittingSize.height, 0)
        heroWindow.contentView = nil
        heroWindow.close()

        loader.isDaemonAlive = true
        XCTAssertEqual(terminalHero.resolvedStatusKind, .liveTerminal)
        loader.hasFreshData = true
        loader.lastError = "daemon timeout"
        XCTAssertEqual(terminalHero.resolvedStatusKind, .stale)
    }

    @MainActor
    func testOverlayViewsFitCompactPopoverDimensions() throws {
        let anomalyRow = AnomalyFieldRow(
            row: AnomalyFieldRowData(
                id: "row-1",
                field: "cacheRead",
                side: "increase",
                previous: 0.000125,
                current: 0.000250,
                deltaPct: 100
            ),
            theme: .nocturne
        )
        let rowHost = NSHostingView(rootView: anomalyRow.frame(width: 312).environment(\.colorScheme, .dark))
        rowHost.frame = NSRect(x: 0, y: 0, width: 312, height: 120)
        rowHost.layoutSubtreeIfNeeded()
        XCTAssertLessThanOrEqual(rowHost.fittingSize.width, 313)

        let anomalies = AnomaliesResponse(
            anomalies: [
                PricingAnomaly(
                    ts: 0,
                    key: "anthropic/claude-sonnet-4",
                    field: "cacheRead",
                    side: "increase",
                    previous: 0.000125,
                    current: 0.000250,
                    deltaPct: 100
                )
            ],
            total: 1,
            cappedAt: 10
        )
        let sheetHost = NSHostingView(
            rootView: AnomalyDetailSheet(
                response: anomalies,
                theme: .nocturne,
                isPresented: .constant(true)
            )
            .frame(width: 400)
            .environment(\.colorScheme, .dark)
        )
        sheetHost.frame = NSRect(x: 0, y: 0, width: 400, height: 400)
        sheetHost.layoutSubtreeIfNeeded()
        XCTAssertLessThanOrEqual(sheetHost.fittingSize.width, 401)
        XCTAssertLessThan(sheetHost.fittingSize.height, 300, "Single-anomaly sheet should not force >= 300pt minHeight")

        let rate = #"{"perMillion":3.25,"derived":false}"#
        let cardJSON = """
        {"model":"anthropic.claude-3-7-sonnet-20250219-v1:0","provider":"openrouter","source":{"tier":"kosha-fuzzy","matchedId":"anthropic/claude-3-7-sonnet-20250219-v1:0-very-long-catalog-match-identifier"},"effectivePerMillion":3.18,
         "rates":{"input":\(rate),"output":\(rate),"cacheRead":\(rate),"cacheWrite":\(rate),"cacheWrite1h":\(rate),"reasoning":\(rate)},
         "usage":{"inputTokens":120000,"outputTokens":40000,"cacheReadTokens":300000,"cacheWriteTokens":20000,"reasoningTokens":0,"totalTokens":480000,"cost":1.52}}
        """
        let card = try JSONDecoder().decode(ModelRateCard.self, from: Data(cardJSON.utf8))
        let ratesHost = NSHostingView(
            rootView: RatesCardView(card: card, theme: .nocturne, allTime: true)
                .frame(width: 360)
                .environment(\.colorScheme, .dark)
        )
        ratesHost.frame = NSRect(x: 0, y: 0, width: 360, height: 260)
        ratesHost.layoutSubtreeIfNeeded()
        XCTAssertLessThanOrEqual(ratesHost.fittingSize.width, 361)

        let signals = try JSONDecoder().decode(StatbarSignals.self, from: Data(TimeOfDayTests.fixture.utf8))
        let cacheHost = NSHostingView(
            rootView: CacheWalletDrawer(signals: signals, theme: .nocturne, isPresented: .constant(true))
                .frame(width: 400)
                .environment(\.colorScheme, .dark)
        )
        cacheHost.frame = NSRect(x: 0, y: 0, width: 400, height: 500)
        cacheHost.layoutSubtreeIfNeeded()
        XCTAssertLessThanOrEqual(cacheHost.fittingSize.width, 401)
        XCTAssertGreaterThan(cacheHost.fittingSize.height, 0)
    }

    @MainActor
    func testRefreshColorSignalsSkipsPublishingWhenUnchanged() async {
        final class BarFixesOfflineURLProtocol: URLProtocol {
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            }
            override func stopLoading() {}
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [BarFixesOfflineURLProtocol.self]
        let session = URLSession(configuration: cfg)
        defer { session.invalidateAndCancel() }
        let client = DaemonClient(pidPaths: [], tokenPaths: [], session: session)

        let loader = TokmeterLoader(client: client, startPolling: false)
        var changes = 0
        let sub = loader.objectWillChange.sink { _ in changes += 1 }
        defer { sub.cancel() }
        // Default test config has colorSource = .context or .off; calling refresh with
        // unchanged nil value (daemon offline) must emit zero objectWillChange events.
        loader.liveContextFillPct = nil
        loader.blockPct = nil
        changes = 0
        await loader.refreshColorSignals()
        await loader.refreshColorSignals()
        XCTAssertEqual(changes, 0)

        let h = try? JSONDecoder().decode(
            HealthStatus.self,
            from: Data(#"{"unpricedModels":["m1"],"unpricedRecords":3,"unpricedModelsTotal":142,"unpricedModelsTruncated":true}"#.utf8)
        )
        XCTAssertEqual(h?.unpricedModelsTotal, 142)
        XCTAssertEqual(h?.unpricedModelsTruncated, true)
    }

    @MainActor
    func testStatusBarLedgerIconPixelRepresentationsCachingAndLiveState() throws {
        let liveTemplate = StatusBarLedgerIcon.image(isLive: true, band: nil, isDarkAppearance: true)
        let offlineTemplate = StatusBarLedgerIcon.image(isLive: false, band: nil, isDarkAppearance: true)

        XCTAssertEqual(liveTemplate.size, NSSize(width: 16, height: 16))
        XCTAssertEqual(offlineTemplate.size, NSSize(width: 16, height: 16))
        XCTAssertTrue(liveTemplate.isTemplate)
        XCTAssertTrue(offlineTemplate.isTemplate)

        // Exact cache identity on repeated lookup and distinct objects for distinct keys.
        XCTAssertTrue(liveTemplate === StatusBarLedgerIcon.image(isLive: true, band: nil, isDarkAppearance: true))
        XCTAssertFalse(liveTemplate === offlineTemplate)

        let bands: [HealthBand] = [.ok, .warn, .high, .critical]
        var seen: [NSImage] = [liveTemplate, offlineTemplate]
        for band in bands {
            let liveBandDark = StatusBarLedgerIcon.image(isLive: true, band: band, isDarkAppearance: true)
            let liveBandLight = StatusBarLedgerIcon.image(isLive: true, band: band, isDarkAppearance: false)
            let offlineBandDark = StatusBarLedgerIcon.image(isLive: false, band: band, isDarkAppearance: true)
            XCTAssertFalse(liveBandDark.isTemplate, "band \(band) dark icon must keep semantic tint")
            XCTAssertFalse(liveBandLight.isTemplate, "band \(band) light icon must keep semantic tint")
            XCTAssertFalse(offlineBandDark.isTemplate, "band \(band) offline icon must keep semantic tint")
            XCTAssertTrue(liveBandDark === StatusBarLedgerIcon.image(isLive: true, band: band, isDarkAppearance: true))
            XCTAssertFalse(liveBandDark === liveBandLight, "band \(band) cache must separate light and dark appearances")
            XCTAssertFalse(liveBandDark === offlineBandDark)
            XCTAssertFalse(seen.contains(where: { $0 === liveBandDark }))
            seen.append(liveBandDark)
            seen.append(liveBandLight)
            seen.append(offlineBandDark)

            // Verify band-tinted @2x center dot actually carries non-black semantic hue.
            let bandRep2x = try XCTUnwrap(
                liveBandDark.representations.compactMap { $0 as? NSBitmapImageRep }
                    .first(where: { $0.pixelsWide == 32 && $0.pixelsHigh == 32 })
            )
            let tintedDot = try XCTUnwrap(bandRep2x.colorAt(x: 26, y: 26))
            XCTAssertGreaterThan(tintedDot.redComponent + tintedDot.greenComponent + tintedDot.blueComponent, 0.2)
        }

        // Verify both @1x (16x16) and @2x (32x32) bitmap reps exist with 16x16 point size.
        let reps = liveTemplate.representations.compactMap { $0 as? NSBitmapImageRep }
        let rep1x = try XCTUnwrap(reps.first(where: { $0.pixelsWide == 16 && $0.pixelsHigh == 16 }))
        let rep2x = try XCTUnwrap(reps.first(where: { $0.pixelsWide == 32 && $0.pixelsHigh == 32 }))
        XCTAssertEqual(rep1x.size, NSSize(width: 16, height: 16))
        XCTAssertEqual(rep2x.size, NSSize(width: 16, height: 16))

        // Verify live center dot pixel alpha differs from offline hollow frame in both @1x and @2x.
        let offlineReps = offlineTemplate.representations.compactMap { $0 as? NSBitmapImageRep }
        let offlineRep1x = try XCTUnwrap(offlineReps.first(where: { $0.pixelsWide == 16 && $0.pixelsHigh == 16 }))
        let offlineRep2x = try XCTUnwrap(offlineReps.first(where: { $0.pixelsWide == 32 && $0.pixelsHigh == 32 }))
        let liveCenter1x = try XCTUnwrap(rep1x.colorAt(x: 13, y: 13))
        let offlineCenter1x = try XCTUnwrap(offlineRep1x.colorAt(x: 13, y: 13))
        // At @1x the 2×2 cavity sits around vertex (13, 13), so a radius-0.75 dot distributes ~0.43 alpha per pixel.
        XCTAssertGreaterThan(liveCenter1x.alphaComponent, 0.35, "live @1x 9th cell interior must carry dot ink")
        XCTAssertLessThan(offlineCenter1x.alphaComponent, 0.1, "offline @1x 9th cell center must be hollow")

        let liveCenter2x = try XCTUnwrap(rep2x.colorAt(x: 26, y: 26))
        let offlineCenter2x = try XCTUnwrap(offlineRep2x.colorAt(x: 26, y: 26))
        XCTAssertGreaterThan(liveCenter2x.alphaComponent, 0.9, "live @2x 9th cell center must have solid dot")
        XCTAssertLessThan(offlineCenter2x.alphaComponent, 0.05, "offline @2x 9th cell center must be hollow")
    }

    @MainActor
    func testSealedLedgerMarkRendersAcrossThemesAndStates() throws {
        for theme in AppTheme.allCases {
            var renderedReps: [Bool: NSBitmapImageRep] = [:]
            for isLive in [true, false] {
                let renderer = ImageRenderer(content: SealedLedgerMark(theme: theme, size: 22, isLive: isLive))
                renderer.scale = 2
                let cgImage = try XCTUnwrap(renderer.cgImage, "\(theme.rawValue) isLive=\(isLive)")
                let rep = NSBitmapImageRep(cgImage: cgImage)
                var hasOpaquePixel = false
                for y in stride(from: 0, to: rep.pixelsHigh, by: 2) {
                    for x in stride(from: 0, to: rep.pixelsWide, by: 2) {
                        if let color = rep.colorAt(x: x, y: y), color.alphaComponent > 0.1 {
                            hasOpaquePixel = true
                            break
                        }
                    }
                    if hasOpaquePixel { break }
                }
                XCTAssertTrue(hasOpaquePixel, "SealedLedgerMark rendered blank for \(theme.rawValue) isLive=\(isLive)")
                renderedReps[isLive] = rep
            }

            // Confirm live and offline renders differ at the 9th cell center.
            if let liveRep = renderedReps[true], let offlineRep = renderedReps[false] {
                let cx = Int((Double(liveRep.pixelsWide) * (50.0 / 64.0)).rounded())
                let cy = Int((Double(liveRep.pixelsHigh) * (50.0 / 64.0)).rounded())
                let lc = try XCTUnwrap(liveRep.colorAt(x: cx, y: cy))
                let oc = try XCTUnwrap(offlineRep.colorAt(x: cx, y: cy))
                let diff = abs(lc.redComponent - oc.redComponent)
                    + abs(lc.greenComponent - oc.greenComponent)
                    + abs(lc.blueComponent - oc.blueComponent)
                XCTAssertGreaterThan(diff, 0.1, "\(theme.rawValue) live vs offline mark did not differ at 9th cell center")
            }
        }

        let loader = TokmeterLoader(startPolling: false)
        loader.isDaemonAlive = true
        loader.hasFreshData = true
        loader.todayTokens = 123_456
        loader.todayCost = 1.23

        let customReadoutThemes: [AppTheme] = [.terminal, .nocturne, .index, .surya, .soma]
        for theme in customReadoutThemes {
            let heroHost = NSHostingView(
                rootView: HeroHeader(
                    loader: loader,
                    theme: theme,
                    breathToggle: false,
                    isVisible: true,
                    showCachePanel: .constant(false)
                )
                .frame(width: 400)
                .environment(\.colorScheme, theme.backgroundMode.isLight ? .light : .dark)
            )
            heroHost.frame = NSRect(x: 0, y: 0, width: 400, height: 260)
            heroHost.layoutSubtreeIfNeeded()
            XCTAssertLessThanOrEqual(heroHost.fittingSize.width, 401, "\(theme.rawValue) HeroHeader overflowed 400pt")
            XCTAssertGreaterThan(heroHost.fittingSize.height, 0, "\(theme.rawValue) HeroHeader had zero height")

            let sidebarHost = NSHostingView(
                rootView: HubSidebar(
                    selection: .constant(.overview),
                    loader: loader,
                    theme: theme,
                    isVisible: true
                )
                .frame(width: 232, height: 640)
                .environment(\.colorScheme, theme.backgroundMode.isLight ? .light : .dark)
            )
            sidebarHost.frame = NSRect(x: 0, y: 0, width: 232, height: 640)
            sidebarHost.layoutSubtreeIfNeeded()
            XCTAssertLessThanOrEqual(sidebarHost.fittingSize.width, 233, "\(theme.rawValue) HubSidebar overflowed 232pt")
            XCTAssertGreaterThan(sidebarHost.fittingSize.height, 0, "\(theme.rawValue) HubSidebar had zero height")
        }
    }
}
