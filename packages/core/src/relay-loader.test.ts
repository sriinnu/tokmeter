// relay-loader orchestration tests — the cold-start / gap-fill decision logic.
//
// Parsers resolve their corpus from ctx.homeDir (expandHome("~/…", homeDir)),
// so a temp homeDir fully isolates these from the real ~/.claude. skipPricing
// keeps the pricing service out of the picture (stubbed). We seed the relay by
// writing day files directly, then assert refreshFromRelay's branch behavior.

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { aggregateRecordsByDay } from "./aggregates.js";
import { listDaysOnDisk, loadAggregates, writeDayFile } from "./aggregates-store.js";
import { DEFAULT_CONFIG, saveConfig } from "./config-service.js";
import { localDateKey, yesterdayDateKey } from "./date-utils.js";
import type { PricingService } from "./pricing.js";
import {
  inspectRelayGap,
  refreshFromRelay,
  STREAMING_GAP_THRESHOLD_DAYS,
  streamCatchUpGap,
} from "./relay-loader.js";
import type { ScanContext } from "./scan-pipeline.js";
import { TokmeterCore } from "./tokmeter-core.js";
import type { TokenRecord } from "./types.js";

// skipPricing:true means none of these are called — a stub satisfies the type.
const stubPricing = {
  init: async () => {},
  calculateCost: async () => 0,
  getRegistryMtime: () => 0,
} as unknown as PricingService;

const ctxFor = (homeDir: string): ScanContext => ({
  homeDir,
  pricing: stubPricing,
  skipPricing: true,
});

const r = (ts: number, cost: number): TokenRecord =>
  ({
    timestamp: ts,
    provider: "claude-code",
    model: "claude-sonnet-4-5",
    project: "demo",
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    cost,
  }) as TokenRecord;

// Local noon avoids DST/midnight edges when deriving day keys.
const REF = Date.parse("2026-06-15T12:00:00");
const DAY = 86_400_000;

function seedDay(homeDir: string, ts: number, cost: number): string {
  const [day] = aggregateRecordsByDay([r(ts, cost)]);
  writeDayFile(homeDir, day);
  return day.date;
}

describe("refreshFromRelay — cold-start / gap-fill orchestration", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tokmeter-relay-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("empty relay + no corpus → full rebuild yields nothing (historySource none)", async () => {
    const warnings: never[] = [];
    const state = await refreshFromRelay(ctxFor(home), REF, warnings, false);
    expect(state.aggregates.size).toBe(0);
    expect(state.historySource).toBe("none");
  });

  test("empty relay does not seal a partial provider scan", async () => {
    const sourceDir = join(home, ".ribhu", "sessions");
    mkdirSync(sourceDir, { recursive: true });
    const good = JSON.stringify({
      ts: REF - DAY,
      id: "before-limit",
      model: "ribhu-x",
      input_tokens: 100,
      output_tokens: 10,
    });
    writeFileSync(
      join(sourceDir, "oversized.jsonl"),
      `${good}\n${JSON.stringify({ padding: "x".repeat(8 * 1024 * 1024 + 1) })}\n`
    );
    saveConfig(
      {
        ...DEFAULT_CONFIG,
        modifiedBy: "user",
        customSources: [{ path: sourceDir, format: "tokmeter-usage-jsonl", provider: "ribhu" }],
      },
      home
    );

    const warnings: import("./types.js").ScanWarning[] = [];
    const state = await refreshFromRelay(ctxFor(home), REF, warnings, false);
    expect(state.aggregates.size).toBe(0);
    expect(listDaysOnDisk(home)).toEqual([]);
    expect(warnings.some((warning) => warning.scope === "provider")).toBe(true);
    expect(warnings.some((warning) => /not persisted/i.test(warning.message))).toBe(true);
  });

  test("relay current through yesterday → loads snapshot, no rescan/gap-fill", async () => {
    const yKey = seedDay(home, REF - DAY, 1.25); // yesterday
    expect(yKey).toBe(yesterdayDateKey(REF));

    const warnings: never[] = [];
    const state = await refreshFromRelay(ctxFor(home), REF, warnings, false);
    expect(state.historySource).toBe("snapshot");
    expect(state.aggregates.has(yKey)).toBe(true);
    expect(state.aggregates.get(yKey)?.cost).toBeCloseTo(1.25, 10);
  });

  test("relay behind yesterday with empty corpus → gap path runs, existing day preserved, no crash", async () => {
    const oldKey = seedDay(home, REF - 5 * DAY, 2.0); // 5 days before REF
    expect(oldKey < yesterdayDateKey(REF)).toBe(true);

    const warnings: never[] = [];
    const state = await refreshFromRelay(ctxFor(home), REF, warnings, false);
    // Gap scan found no records (empty corpus), so nothing new is sealed, but
    // the already-on-disk day must survive and today must never be sealed.
    expect(state.aggregates.has(oldKey)).toBe(true);
    expect(state.aggregates.has(localDateKey(REF))).toBe(false);
    expect(state.historySource).toBe("extended");
  });

  test("forceRebuild keeps sealed days the corpus no longer holds", async () => {
    // Raw ages out in weeks; the relay is the only copy of most sealed days.
    // A full rebuild over an empty corpus used to return no history at all.
    const date = seedDay(home, REF - DAY, 9.99);
    const warnings: never[] = [];
    const state = await refreshFromRelay(ctxFor(home), REF, warnings, true);
    expect(state.aggregates.get(date)?.cost).toBe(9.99);
    expect(listDaysOnDisk(home)).toContain(date);
    expect(listDaysOnDisk(home)).not.toContain(localDateKey(REF));
  });
});

describe("refreshFromRelay — bounded trailing-gap fill (no full rescan on a no-usage day)", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tokmeter-relay2-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("a no-usage day older than maxOnDisk does NOT trigger a rescan (fast snapshot path)", async () => {
    // day-5 used, day-4..day-1 no usage, day-0 (yesterday) used → onDisk has a
    // gap at day-4..day-2 that must be treated as covered, not re-scanned.
    seedDay(home, REF - 5 * DAY, 1.0);
    const yKey = seedDay(home, REF - DAY, 2.0); // yesterday is the newest
    expect(yKey).toBe(yesterdayDateKey(REF));

    const warnings: never[] = [];
    const state = await refreshFromRelay(ctxFor(home), REF, warnings, false);
    // maxOnDisk (yesterday) >= yesterday → snapshot short-circuit, no gap scan,
    // even though the middle days are absent (no-usage days, not holes).
    expect(state.historySource).toBe("snapshot");
    expect(state.aggregates.has(yKey)).toBe(true);
  });
});

// ─── Deep Rescan sealed-day guard (the 2026-07-12 history-shrink regression) ──
//
// rebuildRecentWindow re-derives the window from raw and used to overwrite
// sealed days unconditionally — a partial raw corpus (cleaned-up JSONL, a
// truncated read) permanently shrank sealed history. The guard: a sealed day
// is only replaced when the rebuild carries at least as much data, per
// provider. These tests drive the REAL codex parser against a fixture corpus
// in a temp home (codex keeps no record cache, so nothing leaks outside it).

import { type DailyAggregate, shouldKeepSealedDay } from "./aggregates.js";
import { rebuildRecentWindow } from "./relay-loader.js";
import type { ScanWarning } from "./types.js";

// Local-time ISO (no Z) so day keys are TZ-stable under both bun and vitest.
const codexEvents = (day: string, tokens: number[]): string =>
  [
    JSON.stringify({
      timestamp: `${day}T12:00:00`,
      type: "session_meta",
      payload: { cwd: "/tmp/demo" },
    }),
    JSON.stringify({
      timestamp: `${day}T12:00:01`,
      type: "turn_context",
      payload: { model: "gpt-5" },
    }),
    ...tokens.map((n, i) =>
      JSON.stringify({
        timestamp: `${day}T12:00:0${2 + i}`,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: n, output_tokens: 0 } },
        },
      })
    ),
  ].join("\n");

function writeCodexFixture(homeDir: string, day: string, tokens: number[]): void {
  const [y, m, d] = day.split("-");
  const dir = join(homeDir, ".codex/sessions", y, m, d);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `rollout-${day}-fixture.jsonl`), codexEvents(day, tokens));
}

const codexRecord = (ts: number, inputTokens: number): TokenRecord =>
  ({
    timestamp: ts,
    provider: "codex",
    model: "gpt-5",
    project: "demo",
    inputTokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    cost: 0,
  }) as TokenRecord;

describe("rebuildRecentWindow — sealed days never shrink without force", () => {
  let home: string;
  const DAY_KEY = "2026-06-13";
  const dayTs = Date.parse(`${DAY_KEY}T12:00:00`); // local noon
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tokmeter-rescan-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function sealDay(tokenCounts: number[]): void {
    const [day] = aggregateRecordsByDay(tokenCounts.map((n, i) => codexRecord(dayTs + i, n)));
    writeDayFile(home, day);
  }

  test("partial raw (fewer tokens than sealed) → sealed day kept, warning pushed", async () => {
    sealDay([100, 200]); // sealed: 300 tokens
    writeCodexFixture(home, DAY_KEY, [100]); // raw now holds only 100
    const warnings: ScanWarning[] = [];
    const state = await rebuildRecentWindow(ctxFor(home), REF, warnings, 7);
    expect(state.aggregates.get(DAY_KEY)?.totalTokens).toBe(300);
    expect(warnings.some((w) => w.scope === "history" && w.message.includes(DAY_KEY))).toBe(true);
  });

  test("a known-partial provider scan persists no recent-window changes", async () => {
    sealDay([50]);
    writeCodexFixture(home, DAY_KEY, [100]);
    const [y, m, d] = DAY_KEY.split("-");
    const file = join(home, ".codex/sessions", y, m, d, `rollout-${DAY_KEY}-fixture.jsonl`);
    // A complete but malformed token line: possible lost usage, so the day it
    // may belong to must not be rewritten. (An unterminated tail is a write in
    // flight, not a fault, and no longer blocks anything.)
    appendFileSync(file, '\n{"type":"event_msg","payload":{"type":"token_count"\n');

    const warnings: ScanWarning[] = [];
    const state = await rebuildRecentWindow(ctxFor(home), REF, warnings, 7);
    expect(state.aggregates.get(DAY_KEY)?.totalTokens).toBe(50);
    expect(loadAggregates(home).get(DAY_KEY)?.totalTokens).toBe(50);
    expect(warnings.some((warning) => warning.scope === "provider")).toBe(true);
    expect(warnings.some((warning) => /not persisted/i.test(warning.message))).toBe(true);
  });

  test("force=true replaces the sealed day even when the rebuild is smaller", async () => {
    sealDay([100, 200]);
    writeCodexFixture(home, DAY_KEY, [100]);
    const warnings: ScanWarning[] = [];
    const state = await rebuildRecentWindow(ctxFor(home), REF, warnings, 7, true);
    expect(state.aggregates.get(DAY_KEY)?.totalTokens).toBe(100);
  });

  test("richer raw (more tokens than sealed) → replaced without force", async () => {
    sealDay([100]); // sealed: 100 tokens
    writeCodexFixture(home, DAY_KEY, [100, 200]); // raw grew (e.g. parser fix found more)
    const warnings: ScanWarning[] = [];
    const state = await rebuildRecentWindow(ctxFor(home), REF, warnings, 7);
    expect(state.aggregates.get(DAY_KEY)?.totalTokens).toBe(300);
  });

  test("raw fully deleted → sealed day untouched (relay's core promise)", async () => {
    sealDay([100, 200]);
    const warnings: ScanWarning[] = [];
    const state = await rebuildRecentWindow(ctxFor(home), REF, warnings, 7);
    expect(state.aggregates.get(DAY_KEY)?.totalTokens).toBe(300);
  });
});

describe("full rebuild (rescanHistory) — sealed days only grow", () => {
  let home: string;
  const DAY_KEY = "2026-06-13";
  const OLD_KEY = "2026-05-01"; // raw long gone
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tokmeter-full-rescan-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function sealDay(key: string, tokenCounts: number[]): void {
    const ts = Date.parse(`${key}T12:00:00`);
    const [day] = aggregateRecordsByDay(tokenCounts.map((n, i) => codexRecord(ts + i, n)));
    writeDayFile(home, day);
  }

  test("partial raw → sealed day kept on disk and in memory, with a warning", async () => {
    sealDay(DAY_KEY, [100, 200]);
    writeCodexFixture(home, DAY_KEY, [100]);
    const warnings: ScanWarning[] = [];
    const state = await refreshFromRelay(ctxFor(home), REF, warnings, true);
    expect(state.aggregates.get(DAY_KEY)?.totalTokens).toBe(300);
    expect(loadAggregates(home).get(DAY_KEY)?.totalTokens).toBe(300);
    expect(warnings.some((w) => /kept 1 sealed day\(s\) \(2026-06-13\)/.test(w.message))).toBe(
      true
    );
  });

  test("a day with no raw left survives; a grown day is replaced", async () => {
    sealDay(OLD_KEY, [500]);
    sealDay(DAY_KEY, [100]);
    writeCodexFixture(home, DAY_KEY, [100, 200]);
    const state = await refreshFromRelay(ctxFor(home), REF, [], true);
    expect(state.aggregates.get(OLD_KEY)?.totalTokens).toBe(500);
    expect(state.aggregates.get(DAY_KEY)?.totalTokens).toBe(300);
    expect(loadAggregates(home).get(DAY_KEY)?.totalTokens).toBe(300);
  });
});

describe("shouldKeepSealedDay — per-provider no-shrink contract", () => {
  const dayFrom = (records: TokenRecord[]): DailyAggregate => aggregateRecordsByDay(records)[0];
  const ts = Date.parse("2026-06-13T12:00:00");

  test("day grows overall but one provider bucket shrinks → keep sealed", () => {
    const sealed = dayFrom([codexRecord(ts, 100), r(ts + 1, 0)]); // codex 100 + claude 120
    const rebuilt = dayFrom([codexRecord(ts, 50), r(ts + 1, 0), r(ts + 2, 0)]); // codex 50, claude 240
    expect(rebuilt.totalTokens).toBeGreaterThan(sealed.totalTokens);
    expect(shouldKeepSealedDay(sealed, rebuilt, { force: false })).toBe(true);
  });

  test("identical rebuild → replace (costByHour backfill must work)", () => {
    const sealed = dayFrom([codexRecord(ts, 100)]);
    const rebuilt = dayFrom([codexRecord(ts, 100)]);
    expect(shouldKeepSealedDay(sealed, rebuilt, { force: false })).toBe(false);
  });

  test("same tokens but lower cost (kosha offline during rescan) → keep sealed", () => {
    const sealed = dayFrom([{ ...codexRecord(ts, 100), cost: 2.5 } as TokenRecord]);
    const rebuilt = dayFrom([codexRecord(ts, 100)]); // cost 0 — pricing unavailable
    expect(rebuilt.totalTokens).toBe(sealed.totalTokens);
    expect(shouldKeepSealedDay(sealed, rebuilt, { force: false })).toBe(true);
    expect(shouldKeepSealedDay(sealed, rebuilt, { force: true })).toBe(false);
  });

  test("provider missing entirely from rebuild → keep sealed", () => {
    const sealed = dayFrom([codexRecord(ts, 100), r(ts + 1, 0)]);
    const rebuilt = dayFrom([r(ts + 1, 0)]); // codex vanished
    expect(shouldKeepSealedDay(sealed, rebuilt, { force: false })).toBe(true);
  });
});

describe("refreshFromRelay — gap fill never seals days before the gap", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tokmeter-gapfix-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("pre-gap records admitted by the mtime watermark are not sealed as partial days", async () => {
    // Relay is current through 2026-06-10; the gap starts 06-11. A fresh-mtime
    // multi-day file also carries 06-09 records (a still-active old session).
    // 06-09 is an interior hole — sealing it from this one file's slice would
    // freeze a partial day forever.
    const seeded = seedDay(home, Date.parse("2026-06-10T12:00:00"), 1.0);
    expect(seeded).toBe("2026-06-10");
    writeCodexFixture(home, "2026-06-09", [500]);
    writeCodexFixture(home, "2026-06-14", [700]);
    const warnings: ScanWarning[] = [];
    const state = await refreshFromRelay(ctxFor(home), REF, warnings, false);
    expect(state.aggregates.has("2026-06-09")).toBe(false); // interior hole stays open
    expect(state.aggregates.get("2026-06-14")?.totalTokens).toBe(700); // gap day sealed
    expect(state.aggregates.get("2026-06-10")?.cost).toBeCloseTo(1.0, 10); // untouched
  });
});

describe("streaming multi-day relay catch-up and deferred today-first cold start", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tokmeter-catchup-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("inspectRelayGap reports null when current and exact missingDaysCount when behind or retrying", () => {
    seedDay(home, REF - DAY, 1.0);
    expect(inspectRelayGap(home, REF)).toBeNull();

    const home2 = mkdtempSync(join(tmpdir(), "tokmeter-catchup-gap-"));
    try {
      seedDay(home2, Date.parse("2026-06-09T12:00:00"), 1.0);
      const gap = inspectRelayGap(home2, REF);
      expect(gap).toMatchObject({
        maxOnDisk: "2026-06-09",
        trailingStart: "2026-06-10",
        gapStart: "2026-06-10",
        yesterday: "2026-06-14",
        missingDaysCount: 5,
      });
      expect(STREAMING_GAP_THRESHOLD_DAYS).toBe(3);
    } finally {
      rmSync(home2, { recursive: true, force: true });
    }

    // Old single retry day followed by already-sealed days counts only 1 missing day.
    const home3 = mkdtempSync(join(tmpdir(), "tokmeter-catchup-retry-"));
    try {
      for (const d of [
        "2026-06-07",
        "2026-06-08",
        "2026-06-09",
        "2026-06-10",
        "2026-06-11",
        "2026-06-12",
        "2026-06-13",
        "2026-06-14",
      ]) {
        seedDay(home3, Date.parse(`${d}T12:00:00`), 1.0);
      }
      const gap = inspectRelayGap(home3, REF, {
        issues: new Map([["2026-06-06", "blocked"]]),
      });
      expect(gap).toMatchObject({
        maxOnDisk: "2026-06-14",
        gapStart: "2026-06-06",
        retry: ["2026-06-06"],
        missingDaysCount: 1,
      });
    } finally {
      rmSync(home3, { recursive: true, force: true });
    }
  });

  test("multi-day gap streams chronologically in batches and stops cleanly at a faulted day", async () => {
    seedDay(home, Date.parse("2026-06-09T12:00:00"), 1.0);
    writeCodexFixture(home, "2026-06-10", [100]);
    writeCodexFixture(home, "2026-06-11", [200]);
    writeCodexFixture(home, "2026-06-12", [300]);
    writeCodexFixture(home, "2026-06-13", [400]);

    const batches: Array<{ sealed: number; total: number; active: boolean; dates: string[] }> = [];
    const warnings: ScanWarning[] = [];
    const state = await refreshFromRelay(ctxFor(home), REF, warnings, false, {
      batchSize: 2,
      onBatchSealed: (progress, sealedDays) => {
        batches.push({
          sealed: progress.sealed,
          total: progress.total,
          active: progress.active,
          dates: sealedDays.map((d) => d.date),
        });
      },
    });
    expect(state.historySource).toBe("extended");
    // Exact multiple of batchSize still sends active: false on the final batch.
    expect(batches).toEqual([
      { sealed: 2, total: 5, active: true, dates: ["2026-06-10", "2026-06-11"] },
      { sealed: 4, total: 5, active: false, dates: ["2026-06-12", "2026-06-13"] },
    ]);
    for (const d of ["2026-06-10", "2026-06-11", "2026-06-12", "2026-06-13"]) {
      expect(state.aggregates.has(d)).toBe(true);
    }

    // Verify fault gating stops sealing at the first faulted day (no interior hole).
    const faultHome = mkdtempSync(join(tmpdir(), "tokmeter-catchup-fault-"));
    try {
      seedDay(faultHome, Date.parse("2026-06-09T12:00:00"), 1.0);
      const fakeParser = {
        providerId: "claude-code" as const,
        scan: async (_h: string, opts?: { onWarning?: (m: string, d?: object) => void }) => {
          opts?.onWarning?.("partial read on 2026-06-12", {
            file: "/tmp/bad.jsonl",
            readThroughMs: Date.parse("2026-06-12T06:00:00"),
          });
          return [
            r(Date.parse("2026-06-10T12:00:00"), 1),
            r(Date.parse("2026-06-11T12:00:00"), 1),
            r(Date.parse("2026-06-12T12:00:00"), 1),
            r(Date.parse("2026-06-13T12:00:00"), 1),
          ];
        },
      };
      const faultWarnings: ScanWarning[] = [];
      const faultState = await refreshFromRelay(
        { ...ctxFor(faultHome), parsers: [fakeParser] },
        REF,
        faultWarnings,
        false,
        { batchSize: 2 }
      );
      expect(faultState.aggregates.has("2026-06-10")).toBe(true);
      expect(faultState.aggregates.has("2026-06-11")).toBe(true);
      expect(faultState.aggregates.has("2026-06-12")).toBe(false);
      expect(faultState.aggregates.has("2026-06-13")).toBe(false);
    } finally {
      rmSync(faultHome, { recursive: true, force: true });
    }
  });

  test("TokmeterCore.scan({ deferLargeRelayGap: true }) returns today first and catchUpRelayGap seals missed days", async () => {
    const now = Date.now();
    const daysAgo = (n: number) => now - n * DAY;
    const oldDate = seedDay(home, daysAgo(6), 1.5);
    const gapDates = [5, 4, 3, 2, 1].map((n) => localDateKey(daysAgo(n)));
    for (const d of gapDates) {
      writeCodexFixture(home, d, [250]);
    }
    const core = new TokmeterCore({ homeDir: home, skipPricing: true });
    await core.scan({ deferLargeRelayGap: true });
    const pending = core.getPendingRelayGap();
    expect(pending).not.toBeNull();
    expect(pending?.maxOnDisk).toBe(oldDate);
    expect(pending?.missingDaysCount).toBe(5);
    expect(core.getScanMeta().stableThrough).toBe(oldDate);
    // Deferred days are not yet in the core's aggregates during Phase 1.
    const before = new Set(core.getDailyAggregates().map((d) => d.date));
    expect(before.has(oldDate)).toBe(true);
    expect(before.has(gapDates[0]!)).toBe(false);

    const progress = await core.catchUpRelayGap({ batchSize: 2 });
    expect(progress?.sealed).toBe(5);
    expect(progress?.active).toBe(false);
    expect(core.getPendingRelayGap()).toBeNull();
    expect(core.getScanMeta().stableThrough).toBe(gapDates[gapDates.length - 1]);
    const after = new Set(core.getDailyAggregates().map((d) => d.date));
    for (const d of gapDates) expect(after.has(d)).toBe(true);
  });

  test("abort during commitBatch stops cleanly without emitting active:false or marking yesterday empty", async () => {
    seedDay(home, Date.parse("2026-06-09T12:00:00"), 1.0);
    writeCodexFixture(home, "2026-06-10", [100]);
    writeCodexFixture(home, "2026-06-11", [200]);
    writeCodexFixture(home, "2026-06-12", [300]);

    let aborted = false;
    const onBatch = vi.fn();
    const gap = inspectRelayGap(home, REF)!;
    const warnings: ScanWarning[] = [];
    const result = await streamCatchUpGap(ctxFor(home), REF, gap, warnings, new Map(), {
      batchSize: 3,
      shouldAbort: () => aborted,
      commitBatch: async () => {
        aborted = true;
        return [];
      },
      onBatchSealed: onBatch,
    });
    expect(result.aborted).toBe(true);
    expect(onBatch).not.toHaveBeenCalled();
    expect(
      existsSync(join(home, ".cache", "tokmeter", "relay-state", "2026-06-14.state.json"))
    ).toBe(false);
  });
});
