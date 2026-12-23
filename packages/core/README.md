# Core API

The engine behind tokmeter. Scans local session files, parses token records from 25 AI agents and editors, enriches them with model pricing via [`@sriinnu/kosha-discovery`](https://www.npmjs.com/package/@sriinnu/kosha-discovery), and exposes an API for aggregation.

## Install

This is a private workspace package. Install the public `@sriinnu/tokmeter` distribution.

```bash
npm install @sriinnu/tokmeter
```

## Usage

```typescript
import { TokmeterCore, sumUsage } from "@sriinnu/tokmeter";

const core = new TokmeterCore();
const records = await core.scan(); // today on a new instance; recent records on a warm instance

// Per-project breakdown
const projects = core.getAllProjects();
const myProject = core.getProjectSummary("my-app");

// Per-model costs
const models = core.getModelCosts({ project: "my-app" });

// Daily trend
const daily = core.getDailyBreakdown({ since: "2025-01-01" });

// Lifetime stats, including sealed historical days
const stats = core.getStats();
console.log(`$${stats.totalCost.toFixed(2)} across ${stats.projects} projects`);

// Cache hit rate for the returned recent records, not lifetime history.
const usage = sumUsage(records);
console.log(`Cache hit: ${(usage.cacheHitRate * 100).toFixed(1)}%`);
```

For a scoped report, call `core.getSummary({ week: true, project: "my-app", providers: ["codex"] })` after scanning. No-argument getters retain their all-time view; filters passed only to `scan()` do not scope them. Reports use inclusive local calendar dates; `week` means today plus the previous six days. See [report filters and retained history](../../docs/consuming-tokmeter.md#report-filters-and-retained-history) for record, timestamp, and provenance limits.

## Supported Providers

Claude Code, OpenCode, Codex CLI, Codex Desktop, Gemini CLI, Cursor, Amp, Droid, OpenClaw, Pi, Kimi, Qwen, Roo Code, Kilo, Kilo CLI, Mux, VS Code Copilot, Antigravity, Zed, Muse, Cline, Augment, Copilot CLI, DeepSeek Harness, Ribhu, plus custom sources registered under `customSources` in `~/.tokmeter/config.json`.

Cursor's local database gives one record per counted message, with the model named by its request's user message (`cursor-auto` for Auto mode). The record's `apiCallId` is the request's `requestId`. Cursor's input count is the context size, not billed input, so `usage.inputTokens` is `"estimated"`, and cache and reasoning are `"not_exposed"`. Requests with no count are reported through `onNotice`.

## Pricing

After the in-memory cache, pricing resolves through:
1. User overrides in `~/.tokmeter/pricing-overrides.json`.
2. Kosha direct model lookup, preferring usable origin rates over gateway rates.
3. Kosha fuzzy lookup.
4. The kosha registry manifest when runtime discovery lacks a model.
5. `null` when no rate is available.

The exact lookups (2 and 4, including the manifest's normalized-id match) take
an embedding or rerank model's input-only rate as its full price; the fuzzy
lookup never does. A $0/$0 catalog row is no price,
except on a `-free`/`:free` route. `PricingService.isPricedFree(model)` tells a
real $0 price from a missing one.

There is no bundled static pricing table. Public catalog pricing does not require provider credentials. See [how the numbers work](../../docs/how-the-numbers-work.md) for estimation rules and unavailable costs.

Covers: input, output, cache read, cache write, and reasoning tokens.

Every `TokenRecord` also carries optional `usage` provenance so consumers can
distinguish direct provider/tool telemetry from normalized, calculated,
estimated, or not-exposed buckets. Cache rates are derived from canonical
input buckets: `cacheRead / (input + cacheRead + cacheWrite)`.

## Cursor sync (opt-in)

`tokmeter cursor sync [--since YYYY-MM-DD] [--json] [--dry-run]` downloads your Cursor usage export from cursor.com. It is the only source for Cursor's billed cost, Tab completions, cloud agents and usage from other machines, none of which Cursor writes locally. It runs only when you invoke it.

It reads the Cursor app's own session read-only (`cursorAuth/accessToken` in `state.vscdb`), refuses an expired one rather than refreshing it, and sends it as a cookie only to `GET https://cursor.com/api/dashboard/export-usage-events-csv`. Exports land owner-only in `~/.cache/tokmeter/cursor-usage/usage-YYYY-MM.csv`, one per UTC calendar month. The session, cookie and email never appear in output or errors. `--dry-run` sends nothing.

In code: `syncCursorUsage()` and `cursorTokenStatus()` (both take an injectable `fetch`, paths and clock), and `parseCursorUsageCsv()` / `mergeCursorUsageCsvs()` / `readCursorUsageCsvDir()` to turn the files into deduplicated `TokenRecord`s. The Cursor parser doesn't read these files yet.

## Data freshness & immutability

History is **frozen**: anything recorded before today keeps its tokens, usage,
and cost forever. Only *today* (still in flight) re-prices when kosha pricing
changes (and, from the release after v1.14.1, when
`~/.tokmeter/pricing-overrides.json` changes). The frozen pre-today snapshot is **append-only** across calendar
rollovers — never discarded and re-derived — and a monotonic floor guard
refuses to overwrite it with a materially smaller (partial/failed) rebuild.

For hot paths that only need today, use the warm-path refresh instead of a full
scan — it stat-prunes to files modified today and leaves frozen history
untouched:

```typescript
const core = new TokmeterCore();
await core.scan();          // once: loads frozen history + today

// later (e.g. on a timer) — cheap, reads only today's active files:
await core.refreshToday();
```

A today-only `scan({ today: true })` is likewise mtime-pruned. See
[docs/architecture.md](../../docs/architecture.md) for the full data-freshness,
immutability, and daemon model.

## License

MPL-2.0 — [license text](LICENSE). See [licenses and source](../../docs/licensing.md).
