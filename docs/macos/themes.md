# Menu bar and themes

TokmeterBar shows today's tokens in the menu bar. Click it for today's cost,
models and projects. It reads everything from the local daemon, which it starts
when needed, and updates itself through Sparkle. It needs Node.js 22+ with npx for
that daemon.

## The model list

**Today** and **All** switch between today and all time.

- **Today** shows the five costliest models, then the top model of every other
  provider you used, free or not, then up to three more $0 models, busiest first.
- **All** shows the top five by cost.
- **Show all** lists everything. Hovering a row shows its full model id, tokens,
  exact cost and token mix.
- The line under a name appears when it's needed: the route for a `model@route`
  id, or the provider when two rows would otherwise look the same.

The column on the right reads:

| It shows | It means |
| --- | --- |
| `$8,698.60` | Dollars and cents, up to $9,999.99 |
| `$25,748` | From $10,000, without cents |
| `$1.25M`, `$3.46B` | From a million. Hover for every cent |
| `free` | A free model, with its tokens on the line under its name |
| `—` or `n/a` | No price known. It doesn't mean free |

These are estimates at API rates, or the tool's own figure where it reports one.
They aren't your bill. See [How the numbers work](../how-the-numbers-work.md).

Rows carry the logo of the agent that ran them. Agents without a logo get a letter
mark. Paper and the instrument themes draw no icons in this list.

## Projects

Each project shows its tokens and cost. A project used by two or more agents also
shows a bar and a line such as `Claude Code $3.1K · Codex $1.3K`. An agent with
no dollars shows its tokens instead. Click a project to see which agent used which
model. The same model under two agents stays two rows, because they can bill
differently.

## Rates

The **$/M** button in the models header opens each model's rates and where they
came from. It also warns when a price is held back, disputed by its sources, or
rests on one source. [How the numbers work](../how-the-numbers-work.md) explains
those holds and what they don't catch.

## Themes

Terminal is the default when you have no saved theme. Change it in either the
menu bar or Hub Settings. Both use the same preference.

| Group | Choices |
| --- | --- |
| Pro Dark | Terminal, Carbon |
| Editorial Light | Paper, Index |
| Instruments | Deck, Rams |
| Celestial | Surya, Soma |

Terminal uses a phosphor console aesthetic, Carbon uses matte graphite and copper,
Paper uses newspaper columns, and Index uses an archival cobalt Swiss grid. Deck
features a brushed-aluminum reel-to-reel transport whose spools spin only during
active burn, and Rams pairs a matte bone fascia with a Braun-inspired studio clock,
a 5-hour billing-window bezel arc, and local-sunset day/night dial flips. Surya
pairs a warm sunlit parchment daytime sanctuary with moonlit indigo Soma, with
optional Auto Day/Night switching driven by local sunrise and sunset (and opt-in
Core Location). Switching themes keeps the same project totals and the same agent
and provider breakdown, including concurrent sessions on one project.

The logos come from [lobe-icons](https://github.com/lobehub/lobe-icons) (MIT). The
**Licenses** button in the footer opens the notice, and the marks stay with their
owners.

## For contributors: native theme development

The popup and Hub share `AppTheme`, palettes, typography, and surface renderers. Themes change presentation; usage data, cost provenance, refresh, and navigation remain in their existing models and views.

## Files and ownership

Paths below are relative to `packages/macos-bar/Sources/TokmeterBar/`.

| File | Responsibility |
| --- | --- |
| `SealedLedgerMark.swift` | Unified Sealed Ledger brand mark (`logo.svg`) across the menu bar tray (`@1x`/`@2x` appearance-aware template icon), popover headers, and Hub sidebars |
| `Theme.swift` | Persisted identity, picker names/order, mode selection, typography, semantic status and monetary ink |
| `ThemeCatalog.swift` | Shared picker sections and swatches |
| `ThemeReadout.swift` | Layouts for Dark and Illustrated, with shared usage and service states |
| `ThemeArtwork.swift` | Decorative header marks and swatches for flagship themes |
| `ModelShareBar.swift` | Relative model activity or cost bars per theme |
| `CompositionFill.swift` | Harmonized per-theme token-tier color ramps |
| `ThemePalettes.swift` | Six palette roles for each theme |
| `Theme+Modes.swift` | Background, header, card, and font descriptors |
| `HeroBackground.swift` | Dispatch from a header mode to its renderer |
| `CardBackground.swift` | Popup card dispatch |
| `HubCard.swift` | Hub content spacing, uniform-height option, and shared panel dispatch |
| `Skins.swift`, `SkinFooter.swift` | Hook points and dispatch for instrument skin themes (`Deck`, `Rams`) |
| `Skin+Deck.swift`, `Skin+DeckFooter.swift` | `Deck` palette, brushed fascia, burn-gated reel-to-reel transport, and VFD bars |
| `Skin+Rams.swift`, `Skin+RamsFooter.swift` | `Rams` palette, Braun studio clock, 5-hour bezel arc, day/night dial flip, and hooks |
| `Almanac.swift`, `AlmanacHub.swift` | `Surya`/`Soma` metal & lunar inks, standalone vector `AlmanacSeal`, Hub headers, and atmospheric stock |
| `SunPrint.swift`, `MoonPrint.swift`, `DaySky.swift` | Horizon-locked aspect-fill artwork (`SuryaGhat.jpg`, `SomaLake.jpg`), solar/lunar phase rendering |
| `DayClock.swift`, `SolarDay.swift`, `Ephemeris.swift`, `SkyLocation.swift` | Local-timezone solar/lunar ephemeris, DST/polar-safe timeline, and single-shot opt-in Core Location |
| `AgentBoard.swift` | Attested parent/subagent attribution Mission Control honoring every theme's chrome |
| `DemoFixture.swift` | Offline synthetic `--demo` / `#Preview` fixtures isolated from `UserDefaults.standard` and daemon |

`AlmanacSeal` accepts explicit `solar` and `lunarPhase` inputs without requiring an environment clock. None of the surface renderers read usage data directly or run ambient animations when hidden. While visible and idle, `EcgView` (30fps popover), `LiveHeartbeat` (30fps popover), and `StationClock` (1Hz `Rams`) still tick unless Reduce Motion is enabled; `TapeMechanism` (`Deck`) spins only during active burn.

Use the existing wrappers when adding a surface. Do not copy a complete card or dashboard to introduce a theme. Keep a distinctive surface renderer in its own file when it is shared or would enlarge a dispatch view substantially.

## Saved identifiers

Carbon retains the saved identifier of the style it replaced (`nocturne`).

| Display name | Stored value |
| --- | --- |
| Terminal | `terminal` |
| Carbon | `nocturne` |
| Paper | `paper` |
| Index | `index` |
| Deck | `deck` |
| Rams | `rams` |
| Surya | `surya` |
| Soma | `soma` |

Retired theme identifiers (`nebula`/Prism, `aurora`/Lagoon, `glass`, `orbit`, `bloom`, `meter`, `pump`, `passbook`, `daylight`, `mint`, `blueprint`, `hud`, `synthwave`, `noise`) migrate cleanly via `AppTheme.legacyRawThemeMap` / `AppTheme.migrateStoredPreference` so existing `@AppStorage("appTheme")` preferences always resolve to a visible flagship theme.

The stored value is the enum raw value used by `@AppStorage("appTheme")`. Legacy mode names also remain in source. Renaming a display label does not require changing stored values. Hidden enum cases remain decodable but are omitted from the explicitly curated `AppTheme.allCases` picker list.

## Add or revise a theme

1. Choose whether this is a new persisted theme or a replacement for an existing style. For a new theme, add a unique enum case and deliberately add it to the picker list; for a replacement, retain its raw value.
2. Define its six palette roles, display label, icon, typography, and background/header/card modes. Reuse an existing mode when its rendering is sufficient.
3. Put custom drawing in a small view with explicit inputs. Connect it through the popup and Hub wrappers. Avoid theme-specific copies of data views.
4. Set text and monetary/status ink for the selected theme's surface, independently of the host macOS appearance. Use named semantic status colors for warnings, success, and danger. Check long values, unavailable values, and tooltip legibility.
5. Update the theme table and macOS README. State whether the result is source-only, locally installed, or released.

## Verify

From the repository root, render synthetic fixtures and run the focused native checks:

```sh
mkdir -p /tmp/tokmeter-theme-review
TOKMETER_UI_QA_DIR=/tmp/tokmeter-theme-review \
swift test --package-path packages/macos-bar \
  --filter 'DemoRenderTests/testRenderThemeReview|HubResponsiveLayoutTests|ThemeContrastTests|PopoverLayoutTests'
```

The demo renderer, Hub width checks, and status contrast tests use the shared picker list. Update the expected theme set in `BarFixesTests` when you add or remove a choice. Current Hub captures cover widths of 860, 1100, and 1500 points. File names use stored identifiers, so Carbon images have the `nocturne` prefix.

Inspect the generated popup, expanded details, tooltip, and Hub images. Check header and value clipping, chart contrast, panel edges, and large-window spacing. Contrast tests compare semantic ink and native widget pixels; their reference swatches use the same AppKit capture path as the widgets to avoid cross-profile comparisons.

These checks use fixtures. They do not establish live pointer/VoiceOver acceptance, sustained performance, or release readiness. Keep those results separate in the [completion tracker](../macos-completion.md).
