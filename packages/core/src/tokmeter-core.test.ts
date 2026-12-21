import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aggregateRecordsByDay } from "./aggregates.js";
import { writeDayFile } from "./aggregates-store.js";
import { localDateKey } from "./date-utils.js";
import { PricingService } from "./pricing.js";
import { enrichCosts } from "./pricing-enrichment.js";
import { peekTodayJournalRecords, TodayJournal } from "./today-journal.js";
import { TokmeterCore } from "./tokmeter-core.js";
import type { TokenRecord } from "./types.js";

// A provider receipt costs $1 at the first saved rate and $5 after the
// registry advances. Deliberately keep both the file and response IDs stable.
describe("daily pricing and sealed snapshots", () => {
  const model = "fixture-rate-361";
  const noon = new Date(2026, 2, 10, 12).getTime();
  const yesterday = new Date(2026, 2, 9, 12).getTime();
  const tomorrow = new Date(2026, 2, 11, 12).getTime();
  let home: string;

  function registry(multiplier: number) {
    const file = join(home, ".kosha", "registry.json");
    const pricing = { inputPerMillion: 2 * multiplier, outputPerMillion: 5 * multiplier };
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 1,
        models: [{ providerId: "anthropic", modelId: model, mode: "chat", pricing }],
      })
    );
    const stamp = new Date(Date.now() - 60_000 + multiplier * 1_000);
    utimesSync(file, stamp, stamp);
  }

  function receipt(id: string, timestamp: number, name = model) {
    const file = join(home, ".claude", "projects", "demo", `${id}.jsonl`);
    writeFileSync(
      file,
      JSON.stringify({
        type: "assistant",
        uuid: id,
        timestamp: new Date(timestamp).toISOString(),
        cwd: "/tmp/demo",
        requestId: `req-${id}`,
        message: {
          id: `msg-${id}`,
          model: name,
          content: [{ type: "text" }],
          usage: { input_tokens: 250_000, output_tokens: 100_000 },
        },
      }).concat("\n")
    );
    utimesSync(file, new Date(timestamp), new Date(timestamp));
  }

  function daily(core: TokmeterCore, timestamp: number) {
    return core.getDailyBreakdown().find((row) => row.date === localDateKey(timestamp));
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tokmeter-freeze-"));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(noon);
    // Initializing a real Kosha instance rewrites registry.json. Leave our
    // on-disk manifest in control of both the rates and the mtime signal.
    vi.doMock("@sriinnu/kosha-discovery", () => ({
      createKosha: async () => ({ model: () => undefined, models: () => [] }),
    }));
    mkdirSync(join(home, ".kosha"), { recursive: true });
    mkdirSync(join(home, ".claude", "projects", "demo"), { recursive: true });
    registry(1);
  });

  afterEach(() => {
    vi.doUnmock("@sriinnu/kosha-discovery");
    vi.useRealTimers();
    rmSync(home, { recursive: true, force: true });
  });

  it("reprices today's cached receipt when only the registry mtime and rate change", async () => {
    receipt("live", noon);
    const core = new TokmeterCore({ homeDir: home });
    await core.scan();
    expect(daily(core, noon)).toMatchObject({ totalTokens: 350_000, cost: 1 });
    registry(5);
    await core.scan();
    expect(daily(core, noon)).toMatchObject({ totalTokens: 350_000, cost: 5 });
  });

  it("keeps the previous day frozen when the same model reprices today", async () => {
    receipt("old", yesterday);
    receipt("live", noon);
    const core = new TokmeterCore({ homeDir: home });
    await core.scan();
    expect(daily(core, yesterday)?.cost).toBe(1);
    registry(5);
    await core.scan();
    expect(daily(core, noon)?.cost).toBe(5);
    expect(daily(core, yesterday)).toMatchObject({ totalTokens: 350_000, cost: 1 });
    expect(core.getStats().totalCost).toBe(6);
  });

  it("keeps missing prices at zero and reports the model as unpriced after a refresh", async () => {
    const unknown = "fixture-missing-361";
    receipt("unknown", noon, unknown);
    const core = new TokmeterCore({ homeDir: home });
    await core.scan();
    expect(core.getScanMeta().unpricedModels).toContain(unknown);
    registry(5);
    await core.scan();
    expect(daily(core, noon)).toMatchObject({ totalTokens: 350_000, cost: 0 });
    expect(core.getScanMeta()).toMatchObject({ unpricedModels: [unknown], unpricedRecords: 1 });
  });

  // The relay replaced history-snapshot.json. Its high-water mark is now
  // the latest sealed day, and a missed midnight is filled from saved rates.
  it("hydrates a complete relay without repricing or needing the original transcript", async () => {
    receipt("past", yesterday);
    await new TokmeterCore({ homeDir: home }).scan();
    rmSync(join(home, ".claude"), { recursive: true });
    registry(5);
    const restart = new TokmeterCore({ homeDir: home });
    expect(restart.hydrateFromDiskCache(noon)).toBe(true);
    expect(daily(restart, yesterday)).toMatchObject({ totalTokens: 350_000, cost: 1 });
    await restart.scan();
    expect(daily(restart, yesterday)?.cost).toBe(1);
  });

  it("fills a missed midnight from cached receipts at the outgoing day's captured rate", async () => {
    receipt("past", yesterday);
    receipt("outgoing", noon);
    const first = new TokmeterCore({ homeDir: home });
    await first.scan();
    expect(daily(first, noon)?.cost).toBe(1);
    vi.setSystemTime(tomorrow);
    registry(5);
    receipt("new", tomorrow);
    const restart = new TokmeterCore({ homeDir: home });
    await restart.scan();
    expect(daily(restart, tomorrow)?.cost).toBe(5);
    expect(daily(restart, noon)).toMatchObject({ totalTokens: 350_000, cost: 1 });
    const disk = new TokmeterCore({ homeDir: home });
    expect(disk.hydrateFromDiskCache(tomorrow)).toBe(true);
    expect(daily(disk, noon)?.cost).toBe(1);
    expect(daily(disk, yesterday)?.cost).toBe(1);
  });

  function record(cost: number): TokenRecord {
    return {
      model,
      provider: "claude-code",
      project: "demo",
      timestamp: noon,
      inputTokens: 250_000,
      outputTokens: 100_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 350_000,
      cost,
    };
  }

  it("does not consult current prices for a positive frozen cost", async () => {
    const pricing = new PricingService(undefined, home);
    const lookup = vi.spyOn(pricing, "calculateCost");
    const frozen = record(0.125);
    expect(await enrichCosts([frozen], pricing, "history", [])).toBe(0);
    expect(lookup).not.toHaveBeenCalled();
    expect(frozen.cost).toBe(0.125);
  });

  it("prices only eligible zero-cost rows and leaves a second pass unchanged", async () => {
    const pricing = new PricingService(undefined, home);
    await pricing.init();
    const lookup = vi.spyOn(pricing, "calculateCost");
    const rows = [record(7), record(0), { ...record(0), costEligible: false }];
    expect(await enrichCosts(rows, pricing, "today", [])).toBe(1);
    expect(rows.map((r) => r.cost)).toEqual([7, 1, 0]);
    expect(await enrichCosts(rows, pricing, "today", [])).toBe(0);
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});

describe("TokmeterCore.hydrateFromDiskCache", () => {
  it("returns false when no relay aggregates or today journal exist on disk", () => {
    const home = mkdtempSync(join(tmpdir(), "tokmeter-hydrate-empty-"));
    try {
      const core = new TokmeterCore({ homeDir: home, skipPricing: true });
      expect(core.hydrateFromDiskCache()).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("loads sealed relay days and persisted today journal records without running parsers", () => {
    const home = mkdtempSync(join(tmpdir(), "tokmeter-hydrate-disk-"));
    try {
      const now = Date.now();
      const todayKey = localDateKey(now);
      const yesterdayMs = now - 24 * 3_600_000;
      const pastRecord: TokenRecord = {
        timestamp: yesterdayMs,
        provider: "claude-code",
        model: "claude-sonnet-4-5",
        project: "alpha",
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 150,
        cost: 1.5,
        sourceFile: join(home, ".claude", "projects", "alpha", "old.jsonl"),
        apiCallId: "past-1",
      };
      for (const agg of aggregateRecordsByDay([pastRecord])) {
        writeDayFile(home, agg);
      }

      const journal = new TodayJournal(home);
      const todayRecord: TokenRecord = {
        timestamp: now,
        provider: "claude-code",
        model: "claude-sonnet-4-5",
        project: "beta",
        inputTokens: 200,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 300,
        cost: 2.5,
        sourceFile: join(home, ".claude", "projects", "beta", "today.jsonl"),
        apiCallId: "today-1",
      };
      // Trigger persisted `seen` snapshot across a simulated >5m tick gap.
      journal.reconcile([todayRecord], now - 6 * 60_000);
      journal.reconcile([todayRecord], now);

      const core = new TokmeterCore({ homeDir: home, skipPricing: true });
      expect(core.hydrateFromDiskCache(now)).toBe(true);
      expect(core.getDailyBreakdown().map((d) => d.date)).toContain(todayKey);
      expect(core.getStats().totalCost).toBeCloseTo(4.0, 5);
      expect(core.getScanMeta().todayState).toBe("snapshot-only");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("surfaces quarantined-day warnings from hydrateFromDiskCache and enforces todayDate guard", () => {
    const home = mkdtempSync(join(tmpdir(), "tokmeter-hydrate-warn-"));
    try {
      const now = Date.now();
      const todayKey = localDateKey(now);
      const pastRecord: TokenRecord = {
        timestamp: now - 24 * 3_600_000,
        provider: "claude-code",
        model: "claude-sonnet-4-5",
        project: "alpha",
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 150,
        cost: 1.5,
        sourceFile: join(home, ".claude", "projects", "alpha", "old.jsonl"),
        apiCallId: "past-warn",
      };
      for (const agg of aggregateRecordsByDay([pastRecord])) {
        writeDayFile(home, agg);
      }
      // Write a corrupt day file so loadAggregates emits a quarantine warning.
      mkdirSync(join(home, ".cache", "tokmeter", "aggregates"), { recursive: true });
      writeFileSync(
        join(home, ".cache", "tokmeter", "aggregates", "2025-01-01.json"),
        "{corrupt-json"
      );

      const journal = new TodayJournal(home);
      const todayRecord: TokenRecord = {
        timestamp: now,
        provider: "claude-code",
        model: "claude-sonnet-4-5",
        project: "beta",
        inputTokens: 200,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 300,
        cost: 2.5,
        sourceFile: join(home, ".claude", "projects", "beta", "today.jsonl"),
        apiCallId: "today-warn",
      };
      journal.reconcile([todayRecord], now - 6 * 60_000);
      journal.reconcile([todayRecord], now);

      const core = new TokmeterCore({ homeDir: home, skipPricing: true });
      expect(core.hydrateFromDiskCache(now)).toBe(true);
      expect(core.getScanMeta().warnings.some((w) => w.scope === "history")).toBe(true);
      // Matching todayDate returns today's projects/models; mismatched todayDate returns empty.
      expect(core.getAllProjects({ today: true, todayDate: todayKey })).toHaveLength(1);
      expect(core.getModelCosts({ today: true, todayDate: todayKey })).toHaveLength(1);
      expect(core.getAllProjects({ today: true, todayDate: "2099-01-01" })).toEqual([]);
      expect(core.getModelCosts({ today: true, todayDate: "2099-01-01" })).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("initializes pricing during getCrossToolComparison on a hydrated core", async () => {
    const home = mkdtempSync(join(tmpdir(), "tokmeter-hydrate-crosstool-"));
    try {
      mkdirSync(join(home, ".tokmeter"), { recursive: true });
      writeFileSync(
        join(home, ".tokmeter", "pricing-overrides.json"),
        JSON.stringify({
          "hydrated-override-model": { inputPerMillion: 10, outputPerMillion: 40 },
        })
      );
      const now = Date.now();
      const todayKey = localDateKey(now);
      const todayRecord: TokenRecord = {
        timestamp: now,
        provider: "claude-code",
        model: "hydrated-override-model",
        project: "beta",
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1_000_000,
        cost: 10,
        sourceFile: join(home, ".claude", "projects", "beta", "today.jsonl"),
        apiCallId: "today-override",
      };
      const journal = new TodayJournal(home);
      journal.reconcile([todayRecord], now - 6 * 60_000);
      journal.reconcile([todayRecord], now);

      const core = new TokmeterCore({ homeDir: home });
      expect(core.hydrateFromDiskCache(now)).toBe(true);
      const comparison = await core.getCrossToolComparison(todayKey);
      const alt = comparison.projections.find((a) => a.model === "hydrated-override-model");
      expect(alt).toBeDefined();
      expect(alt?.projectedCost).toBeCloseTo(10, 4);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("peekTodayJournalRecords rejects invalid dates and corrupt journal files cleanly", () => {
    const home = mkdtempSync(join(tmpdir(), "tokmeter-peek-journal-"));
    try {
      expect(peekTodayJournalRecords(home, "../evil")).toEqual([]);
      mkdirSync(join(home, ".cache", "tokmeter", "today"), { recursive: true });
      writeFileSync(join(home, ".cache", "tokmeter", "today", "2026-11-27.json"), "{bad-json");
      expect(peekTodayJournalRecords(home, "2026-11-27")).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("scan({ since: YYYY-MM-DD }) uses local midnight for mtimeFloor in UTC+ timezones and clamps invalid since", async () => {
    const prevTz = process.env.TZ;
    process.env.TZ = "Europe/Berlin"; // UTC+1/+2 so local midnight < UTC midnight
    const home = mkdtempSync(join(tmpdir(), "tokmeter-since-tz-"));
    try {
      const dir = join(home, ".claude", "projects", "-tmp-tz-app");
      mkdirSync(dir, { recursive: true });
      const sessFile = join(dir, "early.jsonl");
      // 2026-10-28 00:30 local Berlin (+01:00) = 2026-10-27T23:30:00Z (before UTC midnight 2026-10-28T00:00:00Z)
      const ts = new Date("2026-10-28T00:30:00+01:00").getTime();
      writeFileSync(
        sessFile,
        `${JSON.stringify({
          type: "assistant",
          requestId: "req_tz",
          timestamp: new Date(ts).toISOString(),
          message: {
            id: "msg_tz",
            model: "claude-sonnet-4-5",
            usage: { input_tokens: 100, output_tokens: 50 },
            content: [{ type: "text" }],
          },
        })}\n`
      );
      utimesSync(sessFile, new Date(ts), new Date(ts));

      const core = new TokmeterCore({ homeDir: home, skipPricing: true });
      const rows = await core.scan({ since: "2026-10-28", until: "2026-10-28" });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.inputTokens).toBe(100);

      // Invalid since should not produce NaN mtimeFloor that drops everything
      const invalidRows = await core.scan({ since: "not-a-date" });
      expect(invalidRows).toHaveLength(1);
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("getHubActivity validates since and until independently even when date is provided", () => {
    const home = mkdtempSync(join(tmpdir(), "tokmeter-hub-validate-"));
    try {
      const core = new TokmeterCore({ homeDir: home, skipPricing: true });
      expect(() => core.getHubActivity({ date: "2026-10-28", since: "bad-date" })).toThrow();
      expect(() => core.getHubActivity({ date: "2026-10-28", until: "2026-99-99" })).toThrow();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
