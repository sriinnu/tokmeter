# TokmeterBar — macOS menubar companion

A native SwiftUI `MenuBarExtra` and companion Hub for local token usage and cost tracking. Release builds target Apple silicon and macOS 14+.

**Zero telemetry:** no analytics, no crash reports, and no usage uploads leave your machine. Release builds check GitHub via Sparkle (no system profile sent), `npx` fetches the pinned `@sriinnu/tokmeter-mcp` version only when uncached, and optional **Use My Location** for `Surya`/`Soma` requests a single Core Location fix rounded to `0.01°` (~1.1 km) in RAM only. See [Security and privacy](../../docs/security.md).

## Start

Install Node.js 22+ with npx, then open TokmeterBar from `/Applications`.
The current source discovers paired Node/npx in common system and managed installations and starts the version-matched `@sriinnu/tokmeter-mcp` daemon when it is unavailable. The first download needs network access. Missing prerequisites and startup failures show an explanation and Retry control.

For older 1.10.0 builds, install and start the daemon explicitly (it shipped as `@sriinnu/drishti` before 1.13.0):

```sh
npm install -g @sriinnu/drishti@1.10.0
drishti daemon start
open /Applications/TokmeterBar.app
```

The app reads local HTTP usage snapshots from `http://127.0.0.1:9877`. It does not run a separate full-history CLI scan for each refresh. See [first-use validation](../../docs/macos/first-use.md).

## Use

The menubar shows today's tokens. Open it for estimated API cost, tool-reported cost when available, and today's models and projects. The full **Usage details** row expands lifetime totals, trends, and signals. The popup fits its content and scrolls when it reaches the available height. The Hub offers larger breakdowns and settings.

Terminal is the default for new preferences. Both Settings panels show [eight flagship themes](../../docs/macos/themes.md#themes) in four pairs: Pro Dark (Terminal, Carbon), Editorial Light (Paper, Index), Instruments (Deck, Rams), and Celestial (Surya, Soma). Carbon retains the stored `nocturne` identifier so existing preferences continue to decode, and previously saved retired themes (`prism`/`nebula`, `lagoon`/`aurora`, `glass`, `orbit`, `bloom`, `meter`, `pump`, `passbook`, `daylight`, `mint`, `blueprint`, `hud`, `synthwave`, `noise`) migrate cleanly via `pickerCase`. Surya pairs a warm sunlit parchment daytime palette with moonlit indigo Soma, with optional local sunrise/sunset Auto Day/Night switching. The Hub includes **Agents** Mission Control for strictly attested parent/subagent attribution trees, and `--demo` launches an isolated offline preview with synthetic fixtures. The footer separates version and licensing from pricing status.

Refresh frequency is configurable. Since 1.15.0, the **$/M** button in the models header opens a rates panel. For each model used today, or all time, it lists the list price per million tokens for input, output, cache read, and cache write (5-minute and 1-hour). It also shows where each price came from (your override, an exact or fuzzy kosha match, or unpriced) and the estimated average paid per million. Costs are not a verified subscription bill; missing cost data is shown as unavailable. See [how the numbers work](../../docs/how-the-numbers-work.md) and [popover validation](../../docs/macos/popover-usability.md).

Settings → **Open web dashboard** starts a local dashboard server when needed and opens it after readiness. **Stop web dashboard** stops that child; quitting the app also stops it. The usage daemon continues independently. From the release after v1.14.1 the dashboard prefers port 8888, configurable in Hub → Settings → Dashboard port or with `tokmeter config set bar.dashboardPort <port>` (1024–65535). If another server holds that port, it opens on the next free one and says so. See [dashboard lifecycle and development](../../docs/macos/web-dashboard.md).

## Build and test

Install Xcode, then run from the repository root:

```sh
bun run bar:build       # build an ad-hoc signed .app without installing
bun run bar             # build, install to /Applications, and launch
swift test --package-path packages/macos-bar
```

The bundle script creates `packages/macos-bar/build.noindex/TokmeterBar.app`, includes license texts and source, and signs it. The `.noindex` directory keeps dev builds out of Spotlight and Launchpad, so searching finds only the copy in `/Applications`. Local ad-hoc signing does not provide Developer ID or notarization.

For optional synthetic UI captures, create an output directory and set `TOKMETER_UI_QA_DIR` before running the native tests. These fixtures read no local usage. Live pointer, keyboard, and VoiceOver checks remain separate.

## Architecture

- `TokmeterBarView.swift` and `UsageOverview.swift`: popup layout and disclosure.
- `SealedLedgerMark.swift`: official Sealed Ledger mark (`logo.svg`) unifying the menu bar tray (`@1x`/`@2x` cached `NSImage`), popover header, and Hub sidebar.
- `TokmeterLoader.swift`: observable usage data, refresh, and connection state.
- `NodeToolchain.swift` and `SubprocessRunner.swift`: Node discovery and bounded startup commands.
- `DaemonClient.swift`: version-checked REST client.
- `Theme.swift`, `ThemePalettes.swift`, and `Theme+Modes.swift`: identity, colors, and visual modes.
- `Broadsheet.swift`, `HubBroadsheet.swift`: Paper's newspaper primitives.
- `Skins.swift`, `SkinFooter.swift`, `HubSkin.swift`, and `Skin+<Name>.swift`: the instrument themes, each in its own file behind fixed hook points.
- `PanelStack.swift`: the popover's single-pass height cap.
- `RatesPanel.swift`, `RatesModels.swift`, `DaemonClient+Rates.swift`: the $/M rates panel.
- `Almanac.swift`, `AlmanacHub.swift`, `SunPrint.swift`, `MoonPrint.swift`, `DaySky.swift`, `DayClock.swift`, `SolarDay.swift`, `Ephemeris.swift`, `SkyLocation.swift`: Celestial `Surya`/`Soma` palettes, bespoke `AlmanacSeal`, aspect-fill artwork, solar/lunar ephemeris, and opt-in Core Location support.
- `AgentBoard.swift`: Hub **Agents** Mission Control with attested parent/subagent attribution trees, sorting, and theme chrome.
- `DemoFixture.swift`: isolated offline `--demo` / `#Preview` fixtures with zero daemon or `UserDefaults.standard` access.
- `HubView.swift`: full-window companion.

See [native theme development](../../docs/macos/themes.md) for module ownership, adding styles, stored identifiers, and render checks.

GET endpoints cover quick/readiness state, stats, daily usage, models, sessions/projects, signals, agents, bar-snapshot, pricing, and health. All routes except `/api/ready` require the daemon's local bearer token (`~/.tokmeter/daemon/daemon.token`), including GET reads and user-triggered POST routes (pricing updates, deep rescans, live Antigravity fetches). See `DaemonClient.swift` for the exact routes.

## Distribution

The existing scripts support Developer ID signing, notarization, stapling, Sparkle update metadata, and ZIP packaging:

```sh
bun run bar:signed      # Developer ID signed bundle
bun run bar:release     # signed, notarized, stapled ZIP and appcast entry
```

These commands require the configured Apple distribution credentials and Sparkle signing key. See [the release pipeline](RELEASE.md). Publishing is a separate step. The [six-area completion tracker](../../docs/macos-completion.md) records acceptance work still open; a successful build does not close it.

## License

AGPL-3.0-only — [license text](../../LICENSE). Core source retains MPL-2.0. The footer's **Licenses** button opens `Contents/Resources/Licenses/`, containing both texts, Sparkle notices, and the build source snapshot. See [licenses and source](../../docs/licensing.md).
