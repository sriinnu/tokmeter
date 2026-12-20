import { describe, expect, test } from "vitest";
import {
  aggregateRecordsByDay,
  longestConsecutiveDayStreak,
  mergeDailyAggregate,
  subtractDailyAggregate,
  sumAggregates,
} from "./aggregates.js";
import { DailyAccumulator } from "./aggregates-store.js";
import { createSummaryQuery } from "./summary-query.js";
import type { TokenRecord } from "./types.js";

function r(overrides: Partial<TokenRecord> & Pick<TokenRecord, "timestamp">): TokenRecord {
  return {
    project: "demo",
    provider: "claude-code",
    model: "claude-sonnet-4-5",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    cost: 0,
    ...overrides,
    timestamp: overrides.timestamp,
  };
}

// Construct timestamps in a fixed timezone-agnostic way: midday UTC on a date
// gives the same local-date-key across any sane timezone the test runs in.
function ts(date: string): number {
  return Date.parse(`${date}T12:00:00Z`);
}

describe("aggregateRecordsByDay — single pass roll-up", () => {
  test.each(["opencode", "kilo-cli"] as const)(
    "%s keeps distinct messages in the same millisecond and folds a replay once",
    (provider) => {
      const date = "2026-05-22";
      const a = r({
        timestamp: ts(date),
        provider,
        apiCallId: "a",
        inputTokens: 120,
        outputTokens: 27,
        cost: 0.1,
      });
      const b = { ...a, apiCallId: "b" };
      const replay = { ...a, sourceFile: "another-store", cost: 0.2 };
      const live = new DailyAccumulator(date);
      expect([a, b, replay].map((record) => live.fold(record))).toEqual([true, true, false]);
      const [sealed] = aggregateRecordsByDay([a, b, replay]);
      for (const day of [live.toAggregate(), sealed]) {
        expect(day).toMatchObject({ recordCount: 2, totalTokens: 294, cost: 0.2 });
      }
    }
  );

  test("retains content deduplication for legacy messages but preserves distinct Codex ids", () => {
    const timestamp = ts("2026-05-22");
    const legacy = r({ timestamp, provider: "opencode", inputTokens: 10 });
    const fork = r({ timestamp, provider: "codex", inputTokens: 10, apiCallId: "a" });
    const [day] = aggregateRecordsByDay([legacy, { ...legacy }, fork, { ...fork, apiCallId: "b" }]);
    expect(day).toMatchObject({ recordCount: 3, totalTokens: 30 });
  });

  test("reconciles one response with partial bucket updates by maxima", () => {
    const timestamp = ts("2026-05-22");
    const base = r({
      timestamp,
      provider: "claude-code",
      apiCallId: "response-1",
      inputTokens: 28,
      outputTokens: 4,
    });
    const [day] = aggregateRecordsByDay([
      base,
      { ...base, inputTokens: 20, outputTokens: 9, cacheReadTokens: 11 },
    ]);
    expect(day).toMatchObject({
      recordCount: 1,
      inputTokens: 28,
      outputTokens: 9,
      cacheReadTokens: 11,
      totalTokens: 48,
    });
  });

  test("empty input → empty output", () => {
    expect(aggregateRecordsByDay([])).toEqual([]);
  });

  test("buckets every record's fields at every level (day / model / project / provider)", () => {
    const days = aggregateRecordsByDay([
      r({
        timestamp: ts("2026-05-20"),
        project: "p1",
        provider: "claude-code",
        model: "opus",
        inputTokens: 100,
        outputTokens: 50,
        cost: 1.5,
      }),
      r({
        timestamp: ts("2026-05-20"),
        project: "p1",
        provider: "claude-code",
        model: "opus",
        inputTokens: 200,
        outputTokens: 75,
        cost: 3.0,
      }),
      r({
        timestamp: ts("2026-05-20"),
        project: "p2",
        provider: "codex",
        model: "gpt-5",
        inputTokens: 10,
        outputTokens: 5,
        cost: 0.25,
      }),
    ]);

    expect(days).toHaveLength(1);
    const d = days[0];
    expect(d.date).toBe("2026-05-20");
    // Day-level sums equal sum-of-records.
    expect(d.cost).toBe(4.75);
    expect(d.inputTokens).toBe(310);
    expect(d.outputTokens).toBe(130);
    expect(d.recordCount).toBe(3);
    expect(d.totalTokens).toBe(310 + 130);

    // Per-model: opus has 2 records, gpt-5 has 1.
    expect(d.models.opus.recordCount).toBe(2);
    expect(d.models.opus.cost).toBeCloseTo(4.5, 10);
    expect(d.models.opus.providers).toEqual(["claude-code"]);
    expect(d.models["gpt-5"].recordCount).toBe(1);
    expect(d.models["gpt-5"].cost).toBe(0.25);
    expect(d.models["gpt-5"].providers).toEqual(["codex"]);

    // Per-project: p1 has 2 records, p2 has 1.
    expect(d.projects.p1.recordCount).toBe(2);
    expect(d.projects.p1.cost).toBeCloseTo(4.5, 10);
    expect(d.projects.p1.models).toEqual(["opus"]);
    expect(d.projects.p2.recordCount).toBe(1);
    expect(d.projects.p2.models).toEqual(["gpt-5"]);

    // Per-provider: claude-code 2, codex 1.
    expect(d.providers["claude-code"].recordCount).toBe(2);
    expect(d.providers.codex.recordCount).toBe(1);
  });

  test("splits across days; sorts by date ascending", () => {
    const days = aggregateRecordsByDay([
      r({ timestamp: ts("2026-05-22"), cost: 3 }),
      r({ timestamp: ts("2026-05-20"), cost: 1 }),
      r({ timestamp: ts("2026-05-21"), cost: 2 }),
    ]);
    expect(days.map((d) => d.date)).toEqual(["2026-05-20", "2026-05-21", "2026-05-22"]);
    expect(days.map((d) => d.cost)).toEqual([1, 2, 3]);
  });

  test("firstUsed / lastUsed are the day's earliest and latest record timestamps", () => {
    const day = aggregateRecordsByDay([
      r({ timestamp: Date.parse("2026-05-20T08:00:00Z"), cost: 1 }),
      r({ timestamp: Date.parse("2026-05-20T18:00:00Z"), cost: 1 }),
      r({ timestamp: Date.parse("2026-05-20T12:00:00Z"), cost: 1 }),
    ])[0];
    expect(day.firstUsed).toBe(Date.parse("2026-05-20T08:00:00Z"));
    expect(day.lastUsed).toBe(Date.parse("2026-05-20T18:00:00Z"));
  });

  test("a single model used under two providers tracks both", () => {
    const day = aggregateRecordsByDay([
      r({ timestamp: ts("2026-05-20"), model: "gpt-5", provider: "codex" }),
      r({ timestamp: ts("2026-05-20"), model: "gpt-5", provider: "opencode" }),
    ])[0];
    expect(day.models["gpt-5"].providers.sort()).toEqual(["codex", "opencode"]);
  });
});

describe("sumAggregates — lifetime rollup", () => {
  test("sums across days and collects distinct model/project/provider sets", () => {
    const days = aggregateRecordsByDay([
      r({
        timestamp: ts("2026-05-20"),
        project: "p1",
        provider: "claude-code",
        model: "opus",
        inputTokens: 100,
        outputTokens: 50,
        cost: 1.5,
      }),
      r({
        timestamp: ts("2026-05-21"),
        project: "p2",
        provider: "codex",
        model: "gpt-5",
        inputTokens: 200,
        outputTokens: 75,
        cost: 3.0,
      }),
    ]);
    const total = sumAggregates(days);
    expect(total.cost).toBe(4.5);
    expect(total.recordCount).toBe(2);
    expect(total.totalTokens).toBe(100 + 50 + 200 + 75);
    expect(total.activeDays).toBe(2);
    expect([...total.models].sort()).toEqual(["gpt-5", "opus"]);
    expect([...total.projects].sort()).toEqual(["p1", "p2"]);
    expect([...total.providers].sort()).toEqual(["claude-code", "codex"]);
  });

  test("empty input → zeros and empty sets", () => {
    const total = sumAggregates([]);
    expect(total.cost).toBe(0);
    expect(total.activeDays).toBe(0);
    expect(total.firstUsed).toBe(0);
    expect(total.lastUsed).toBe(0);
    expect(total.models.size).toBe(0);
  });
});

describe("longestConsecutiveDayStreak", () => {
  test("zero days → 0", () => {
    expect(longestConsecutiveDayStreak([])).toBe(0);
  });

  test("single day → 1", () => {
    const d = aggregateRecordsByDay([r({ timestamp: ts("2026-05-20"), cost: 1 })]);
    expect(longestConsecutiveDayStreak(d)).toBe(1);
  });

  test("consecutive days run end-to-end", () => {
    const d = aggregateRecordsByDay([
      r({ timestamp: ts("2026-05-20"), cost: 1 }),
      r({ timestamp: ts("2026-05-21"), cost: 1 }),
      r({ timestamp: ts("2026-05-22"), cost: 1 }),
    ]);
    expect(longestConsecutiveDayStreak(d)).toBe(3);
  });

  test("a gap resets the streak; the longest run wins", () => {
    const d = aggregateRecordsByDay([
      r({ timestamp: ts("2026-05-01"), cost: 1 }),
      r({ timestamp: ts("2026-05-02"), cost: 1 }),
      r({ timestamp: ts("2026-05-03"), cost: 1 }),
      r({ timestamp: ts("2026-05-10"), cost: 1 }), // gap
      r({ timestamp: ts("2026-05-11"), cost: 1 }),
    ]);
    expect(longestConsecutiveDayStreak(d)).toBe(3);
  });
});

describe("JSON round-trip — aggregates serialize losslessly", () => {
  test("stringify then parse yields equal aggregates (no Map/Set leak)", () => {
    const days = aggregateRecordsByDay([
      r({
        timestamp: ts("2026-05-20"),
        project: "demo",
        provider: "claude-code",
        model: "opus",
        inputTokens: 100,
        cost: 1,
      }),
    ]);
    const restored = JSON.parse(JSON.stringify(days));
    expect(restored).toEqual(days);
  });
});

describe("1h cache-write sub-bucket", () => {
  test("accumulates per day but never enters any token total", () => {
    const [day] = aggregateRecordsByDay([
      r({ timestamp: ts("2026-09-18"), cacheWriteTokens: 1000, cacheWrite1hTokens: 600, cost: 1 }),
      r({ timestamp: ts("2026-09-18"), cacheWriteTokens: 500, cacheWrite1hTokens: 500, cost: 1 }),
    ]);
    expect(day.cacheWriteTokens).toBe(1500);
    expect(day.cacheWrite1hTokens).toBe(1100);
    // The 1h share is a SUBSET of cacheWriteTokens — counting it again would
    // inflate every "total tokens" readout by the cached prefix size.
    expect(day.totalTokens).toBe(1500);
  });

  test("stays absent when no record reports a TTL split (days sealed before the field)", () => {
    const [day] = aggregateRecordsByDay([
      r({ timestamp: ts("2026-09-18"), cacheWriteTokens: 1000, cost: 1 }),
    ]);
    expect(day.cacheWrite1hTokens).toBeUndefined();
    expect(day.totalTokens).toBe(1000);
  });

  test("mergeDailyAggregate preserves undefined costByHour on pre-curve sealed days", () => {
    const [base] = aggregateRecordsByDay([
      r({ timestamp: ts("2026-09-18"), inputTokens: 100, cost: 1 }),
    ]);
    base.costByHour = undefined;
    const [addition] = aggregateRecordsByDay([
      r({ timestamp: ts("2026-09-18"), inputTokens: 50, cost: 0.5 }),
    ]);
    const merged = mergeDailyAggregate(base, addition);
    expect(merged.costByHour).toBeUndefined();
    expect(merged.totalTokens).toBe(150);
  });
});

describe("per-project subagent subset rollups", () => {
  test("tracks subagentTokens, subagentCost, subagentRecords as subsets without inflating totals", () => {
    const [day] = aggregateRecordsByDay([
      r({
        timestamp: ts("2026-12-01"),
        project: "auriva",
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        inputTokens: 1000,
        cacheReadTokens: 9000,
        outputTokens: 500,
        cost: 2.0,
      }),
      r({
        timestamp: ts("2026-12-01"),
        project: "auriva",
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        inputTokens: 2000,
        cacheReadTokens: 18000,
        outputTokens: 1000,
        cost: 4.0,
        isSubagent: true,
      }),
    ]);

    const proj = day.projects.auriva!;
    expect(proj.totalTokens).toBe(10500 + 21000);
    expect(proj.cost).toBeCloseTo(6.0, 10);
    expect(proj.subagentTokens).toBe(21000);
    expect(proj.subagentCost).toBeCloseTo(4.0, 10);
    expect(proj.subagentRecords).toBe(1);

    const [addition] = aggregateRecordsByDay([
      r({
        timestamp: ts("2026-12-01"),
        project: "auriva",
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        inputTokens: 500,
        outputTokens: 500,
        cost: 1.0,
        isSubagent: true,
      }),
    ]);
    const merged = mergeDailyAggregate(day, addition);
    expect(merged.projects.auriva?.totalTokens).toBe(32500);
    expect(merged.projects.auriva?.subagentTokens).toBe(22000);
    expect(merged.projects.auriva?.subagentCost).toBeCloseTo(5.0, 10);
    expect(merged.projects.auriva?.subagentRecords).toBe(2);
    const modelBucket = merged.projects.auriva?.modelBuckets["antigravity gemini-4-hydrogen"];
    expect(modelBucket?.subagentTokens).toBe(22000);
    expect(modelBucket?.subagentCost).toBeCloseTo(5.0, 10);
    expect(modelBucket?.subagentRecords).toBe(2);
  });

  test("provider-filtered summary query does not leak cross-provider subagent totals and subtractDailyAggregate clamps", () => {
    const [day] = aggregateRecordsByDay([
      r({
        timestamp: ts("2026-12-01"),
        project: "tokmeter",
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        inputTokens: 10_000,
        cost: 10.0,
        isSubagent: true,
      }),
      r({
        timestamp: ts("2026-12-01"),
        project: "tokmeter",
        provider: "codex",
        model: "gpt-5",
        inputTokens: 1_000,
        cost: 1.0,
      }),
    ]);

    const codexDays = createSummaryQuery({ providers: ["codex"] }, {}).selectDays([day]);
    const codexProj = codexDays.get("2026-12-01")?.projects.tokmeter;
    expect(codexProj?.totalTokens).toBe(1_000);
    expect(codexProj?.cost).toBeCloseTo(1.0, 10);
    expect(codexProj?.subagentTokens).toBeUndefined();
    expect(codexProj?.subagentCost).toBeUndefined();
    expect(codexProj?.subagentRecords).toBeUndefined();

    const [antigravityDelta] = aggregateRecordsByDay([
      r({
        timestamp: ts("2026-12-01"),
        project: "tokmeter",
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        inputTokens: 10_000,
        cost: 10.0,
        isSubagent: true,
      }),
    ]);
    const afterSub = subtractDailyAggregate(day, antigravityDelta);
    const remProj = afterSub?.projects.tokmeter;
    expect(remProj?.totalTokens).toBe(1_000);
    expect(remProj?.subagentTokens).toBeUndefined();
    expect(remProj?.subagentRecords).toBeUndefined();
  });
});
