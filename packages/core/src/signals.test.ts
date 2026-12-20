import { describe, expect, test } from "vitest";
import { aggregateRecordsByDay } from "./aggregates.js";
import { activeBillingBlock, computeStatbarSignals } from "./signals.js";
import type { TokenRecord } from "./types.js";

/** Build a record with sensible defaults — keeps tests focused on the field
 *  under test instead of restating every zero. */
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

describe("computeStatbarSignals", () => {
  // Pin to a deterministic moment so date math + windows are predictable.
  // 2026-04-15 14:30 local time.
  const now = new Date(2026, 3, 15, 14, 30, 0).getTime();
  const HOUR = 3600 * 1000;
  const MIN = 60 * 1000;

  test("quick billing follows block boundaries, ignoring future and non-Claude records", () => {
    const start = now - 5 * HOUR;
    const records = [
      r({ timestamp: now + 1 }),
      r({ timestamp: now, provider: "codex" }),
      r({ timestamp: start - 5 * HOUR - 2 }),
      r({ timestamp: start }),
    ];
    const order = records.slice();
    expect(activeBillingBlock(records, now - 1000)?.elapsedPct).toBeCloseTo(99.9944);
    expect(activeBillingBlock(records, now - 999)).toBeNull();
    expect(activeBillingBlock(records, now)).toBeNull();
    expect(activeBillingBlock(records, now + 1)?.elapsedPct).toBe(0);
    expect(records).toEqual(order);
  });

  test("context uses the last regular turn on ties and the earliest three inputs for its session", () => {
    const turn = (age: number, inputTokens: number, sourceFile = "a") =>
      r({ timestamp: now - age, inputTokens, sourceFile });
    const records = [
      turn(1, 25, "b"),
      turn(2, 1),
      turn(5, 90),
      turn(3, 60),
      turn(4, 70),
      turn(1, 200),
      { ...turn(0, 1000), kind: "compaction" as const },
      turn(-1, 3),
    ];
    expect(computeStatbarSignals(records, now).contextPressure).toMatchObject({
      turnCount: 5,
      currentInputTokens: 200,
      baselineInputTokens: 60,
    });
    expect(computeStatbarSignals([records[6]], now).contextPressure).toMatchObject({
      turnCount: 1,
      currentInputTokens: 1000,
      baselineInputTokens: 1000,
    });
  });

  test("returns zeros and a hidden ribbon when no records exist", () => {
    const s = computeStatbarSignals([], now);
    expect(s.burnRate.costPerHour).toBe(0);
    expect(s.burnRate.recordsInWindow).toBe(0);
    expect(s.cacheHitToday.rate).toBe(0);
    expect(s.contextPressure.status).toBe("none");
    expect(s.contextPressure.provenance).toBe("not_exposed");
    expect(s.pace.multiple).toBeNull();
    expect(s.compactionToday.cost).toBe(0);
    expect(s.liveSession).toBeNull();
  });

  test("burn rate sums cost in the last 60 minutes", () => {
    const records = [
      r({ timestamp: now - 30 * MIN, cost: 1.5 }), // inside window
      r({ timestamp: now - 10 * MIN, cost: 0.75 }), // inside window
      r({ timestamp: now - 90 * MIN, cost: 99 }), // outside window
    ];
    const s = computeStatbarSignals(records, now);
    expect(s.burnRate.recordsInWindow).toBe(2);
    expect(s.burnRate.costPerHour).toBeCloseTo(2.25);
  });

  test("cache hit rate uses today's canonical total input, including cache writes", () => {
    const records = [
      r({
        timestamp: now - 1 * HOUR,
        inputTokens: 100,
        cacheReadTokens: 900,
        cacheWriteTokens: 100,
      }),
      r({ timestamp: now - 2 * HOUR, inputTokens: 50, cacheReadTokens: 50 }),
      // Yesterday's record should NOT count toward today's cache hit.
      r({ timestamp: now - 30 * HOUR, inputTokens: 0, cacheReadTokens: 10_000 }),
    ];
    const s = computeStatbarSignals(records, now);
    // Legacy `rate` keeps the older read/(input+read) denominator.
    expect(s.cacheHitToday.rate).toBeCloseTo(950 / 1100, 5);
    expect(s.cacheHitToday.readShare).toBeCloseTo(950 / 1100, 5);
    // input=150, cacheRead=950, cacheWrite=100 -> canonical read = 950/1200.
    expect(s.cacheHitToday.canonicalRate).toBeCloseTo(950 / 1200, 5);
    expect(s.cacheHitToday.missRate).toBeCloseTo(150 / 1200, 5);
    expect(s.cacheHitToday.freshInputShare).toBeCloseTo(250 / 1200, 5);
    expect(s.cacheHitToday.cacheWriteShare).toBeCloseTo(100 / 1200, 5);
    expect(s.cacheHitToday.cacheReadTokens).toBe(950);
    expect(s.cacheHitToday.cacheWriteTokens).toBe(100);
    expect(s.cacheHitToday.inputTokens).toBe(150);
    expect(s.cacheHitToday.freshInputTokens).toBe(250);
    expect(s.cacheHitToday.totalInputTokens).toBe(1200);
  });

  test("context growth needs the same conversation and stops at compaction", () => {
    const first = r({ timestamp: now - 5 * MIN, inputTokens: 10 });
    const last = r({ timestamp: now, inputTokens: 5000 });
    expect(computeStatbarSignals([first, last], now).contextPressure.dragTokens).toBe(0);
    const turns = [
      { ...first, threadKey: "one" },
      { ...last, threadKey: "one" },
    ];
    expect(computeStatbarSignals(turns, now).contextPressure.dragTokens).toBe(4990);
    expect(
      computeStatbarSignals(
        [...turns, { ...first, kind: "compaction", threadKey: "one", timestamp: now - MIN }],
        now
      ).contextPressure.dragTokens
    ).toBe(0);
  });
  test("project context today ranks projects by fresh input and drag pressure", () => {
    const records = [
      r({
        timestamp: now - 50 * MIN,
        project: "small",
        inputTokens: 20,
        cacheReadTokens: 80,
        sourceFile: "/tmp/small.jsonl",
      }),
      r({
        timestamp: now - 45 * MIN,
        project: "heavy",
        inputTokens: 500,
        cacheReadTokens: 500,
        sourceFile: "/tmp/heavy.jsonl",
      }),
      r({
        timestamp: now - 5 * MIN,
        project: "heavy",
        inputTokens: 5_000,
        cacheReadTokens: 20_000,
        cacheWriteTokens: 500,
        sourceFile: "/tmp/heavy.jsonl",
      }),
    ];
    const s = computeStatbarSignals(records, now);
    expect(s.projectContextToday).toHaveLength(2);
    expect(s.projectContextToday[0].project).toBe("heavy");
    expect(s.projectContextToday[0].cacheHitRate).toBeCloseTo(20_500 / 26_500, 5);
    expect(s.projectContextToday[0].missRate).toBeCloseTo(5_500 / 26_500, 5);
    expect(s.projectContextToday[0].freshInputShare).toBeCloseTo(6_000 / 26_500, 5);
    expect(s.projectContextToday[0].dragTokens).toBe(24_500);
    expect(s.projectContextToday[1].project).toBe("small");
  });

  test("context pressure estimates latest-session drag from input growth", () => {
    const records = [
      r({
        timestamp: now - 4 * HOUR,
        inputTokens: 1_000,
        cacheReadTokens: 1_000,
        sourceFile: "/tmp/session-a.jsonl",
      }),
      r({
        timestamp: now - 2 * HOUR,
        inputTokens: 3_000,
        cacheReadTokens: 7_000,
        sourceFile: "/tmp/session-a.jsonl",
      }),
      r({
        timestamp: now - 10 * MIN,
        inputTokens: 7_000,
        cacheReadTokens: 33_000,
        sourceFile: "/tmp/session-a.jsonl",
      }),
      // Older/different session should not set the active baseline.
      r({
        timestamp: now - 5 * MIN,
        inputTokens: 50,
        cacheReadTokens: 50,
        sourceFile: "/tmp/session-b.jsonl",
      }),
    ];
    const s = computeStatbarSignals(records, now);
    expect(s.contextPressure.status).toBe("low");
    expect(s.contextPressure.dragTokens).toBe(0);
    expect(s.contextPressure.currentInputTokens).toBe(100);
    expect(s.contextPressure.baselineInputTokens).toBe(100);
    expect(s.contextPressure.turnCount).toBe(1);

    const grown = computeStatbarSignals(records.slice(0, 3), now);
    expect(grown.contextPressure.currentInputTokens).toBe(40_000);
    expect(grown.contextPressure.baselineInputTokens).toBe(2_000);
    expect(grown.contextPressure.dragTokens).toBe(38_000);
    expect(grown.contextPressure.dragShare).toBeCloseTo(38_000 / 40_000, 5);
    expect(grown.contextPressure.status).toBe("critical");
    expect(grown.contextPressure.source).toBe("sourceFile");
    expect(grown.contextPressure.provenance).toBe("estimated");
  });

  test("pace multiple compares today vs typical cost-by-this-hour from relay curves", () => {
    // 3 past days each booked $4 at hour 10 (before now=14:30). Their intraday
    // curves come from the sealed relay aggregates — pace reads costByHour, NOT
    // raw records. Build them through the real aggregator so this pins the whole
    // fold→curve→pace pipeline. Today they've spent $6 by now → pace = 1.5×.
    const pastRecords: TokenRecord[] = [];
    for (let dayOffset = 1; dayOffset <= 3; dayOffset++) {
      const dayBase = new Date(2026, 3, 15 - dayOffset, 10, 0, 0).getTime();
      pastRecords.push(r({ timestamp: dayBase, cost: 4 }));
    }
    const recentAggregates = aggregateRecordsByDay(pastRecords);
    expect(recentAggregates.every((d) => d.costByHour?.[10] === 4)).toBe(true);

    // recentRecords now carries only TODAY.
    const todayRecords = [r({ timestamp: new Date(2026, 3, 15, 9, 0, 0).getTime(), cost: 6 })];

    const s = computeStatbarSignals(todayRecords, now, recentAggregates);
    expect(s.pace.typicalCostByNow).toBeCloseTo(4);
    expect(s.pace.actualCostByNow).toBeCloseTo(6);
    expect(s.pace.multiple).toBeCloseTo(1.5, 2);
    expect(s.pace.daysOfHistory).toBe(3);
  });

  test("pace prorates the CURRENT hour from the relay curve", () => {
    // now = 14:30. A past day with $2 booked during hour 14 contributes exactly
    // the prorated half ($1) to cost-by-now — the current-hour proration path
    // the earlier tests (cost strictly before now) never exercised.
    const curved = aggregateRecordsByDay([
      r({ timestamp: new Date(2026, 3, 14, 14, 0, 0).getTime(), cost: 2 }),
    ]);
    expect(curved[0].costByHour?.[14]).toBe(2);
    const todayRecords = [r({ timestamp: new Date(2026, 3, 15, 9, 0, 0).getTime(), cost: 3 })];
    const s = computeStatbarSignals(todayRecords, now, curved);
    expect(s.pace.typicalCostByNow).toBeCloseTo(1); // 2 * (30/60)
    expect(s.pace.daysOfHistory).toBe(1);
  });

  test("pace skips relay days without a costByHour curve (never a $0 baseline)", () => {
    // A pre-upgrade sealed day (no costByHour) must be ignored, not treated as a
    // $0 day that drags the median down. One curved day at $4, one legacy day
    // with no curve → baseline is $4 (the curved day only), daysOfHistory = 1.
    const curved = aggregateRecordsByDay([
      r({ timestamp: new Date(2026, 3, 14, 10, 0, 0).getTime(), cost: 4 }),
    ]);
    const legacy = aggregateRecordsByDay([
      r({ timestamp: new Date(2026, 3, 13, 10, 0, 0).getTime(), cost: 99 }),
    ]);
    for (const d of legacy) {
      d.costByHour = undefined; // simulate an old sealed file
    }
    const todayRecords = [r({ timestamp: new Date(2026, 3, 15, 9, 0, 0).getTime(), cost: 6 })];
    const s = computeStatbarSignals(todayRecords, now, [...curved, ...legacy]);
    expect(s.pace.typicalCostByNow).toBeCloseTo(4);
    expect(s.pace.daysOfHistory).toBe(1);
  });

  test("subagent share is the slice of today's spend (or tokens when unpriced) tagged isSubagent", () => {
    const records = [
      r({ timestamp: now - 1 * HOUR, inputTokens: 100, cost: 3, isSubagent: undefined }),
      r({ timestamp: now - 45 * MIN, inputTokens: 200, cost: 1, isSubagent: true }),
      r({ timestamp: now - 15 * MIN, inputTokens: 300, cost: 0.5, isSubagent: true }),
      // Yesterday — must not contribute
      r({ timestamp: now - 30 * HOUR, inputTokens: 9999, cost: 99, isSubagent: true }),
    ];
    const s = computeStatbarSignals(records, now);
    expect(s.subagentToday.cost).toBeCloseTo(1.5);
    expect(s.subagentToday.tokens).toBe(500);
    expect(s.subagentToday.records).toBe(2);
    // 1.5 / 4.5
    expect(s.subagentToday.share).toBeCloseTo(1.5 / 4.5, 5);

    // Unpriced swarm: cost == 0 across all records, falls back to subagentTokens / todayTokens
    const unpriced = [
      r({ timestamp: now - 1 * HOUR, inputTokens: 100, cost: 0 }),
      r({ timestamp: now - 15 * MIN, inputTokens: 900, cost: 0, isSubagent: true }),
    ];
    const su = computeStatbarSignals(unpriced, now);
    expect(su.subagentToday.tokens).toBe(900);
    expect(su.subagentToday.share).toBeCloseTo(0.9, 5);
  });

  test("compaction share is the slice of today's spend tagged kind:compaction", () => {
    const records = [
      r({ timestamp: now - 1 * HOUR, cost: 4, kind: "normal" }),
      r({ timestamp: now - 30 * MIN, cost: 1, kind: "compaction" }),
      r({ timestamp: now - 15 * MIN, cost: 0.5, kind: "compaction" }),
    ];
    const s = computeStatbarSignals(records, now);
    expect(s.compactionToday.cost).toBeCloseTo(1.5);
    expect(s.compactionToday.events).toBe(2);
    // 1.5 / 5.5 ≈ 0.273
    expect(s.compactionToday.share).toBeCloseTo(1.5 / 5.5, 5);
  });

  test("reasoning share is reasoning tokens over today's total output tokens", () => {
    const records = [
      // 400 visible output plus 240 reasoning
      r({ timestamp: now - 1 * HOUR, outputTokens: 400, reasoningTokens: 240 }),
      // 200 visible output plus 60 reasoning
      r({ timestamp: now - 30 * MIN, outputTokens: 200, reasoningTokens: 60 }),
      // Output-only turn, no reasoning — denominator climbs, numerator doesn't
      r({ timestamp: now - 10 * MIN, outputTokens: 100, reasoningTokens: 0 }),
      // SQLite lifetime deltas have no output breakdown and must not dilute the ratio.
      r({ timestamp: now - 5 * MIN, outputTokens: 1_000_000, costEligible: false }),
      // Yesterday — must not contribute
      r({ timestamp: now - 30 * HOUR, outputTokens: 5000, reasoningTokens: 5000 }),
    ];
    const s = computeStatbarSignals(records, now);
    expect(s.reasoningToday.tokens).toBe(300);
    expect(s.reasoningToday.outputTokens).toBe(1000);
    expect(s.reasoningToday.share).toBeCloseTo(300 / 1000, 5);
    // Only the two records with reasoningTokens > 0 count toward the record tally.
    expect(s.reasoningToday.records).toBe(2);
  });

  test("tool-call breakdown splits parallel-tool cost evenly across tools", () => {
    const records = [
      // 4 tools in one turn at $1 → $0.25 per tool
      r({
        timestamp: now - 1 * HOUR,
        cost: 1,
        toolCalls: ["Bash", "Read", "Edit", "Bash"],
      }),
      // Single Bash turn at $0.5
      r({ timestamp: now - 30 * MIN, cost: 0.5, toolCalls: ["Bash"] }),
      // Text-only turn — must not contribute
      r({ timestamp: now - 10 * MIN, cost: 2.0 }),
      // Yesterday — must not contribute
      r({ timestamp: now - 30 * HOUR, cost: 99, toolCalls: ["Edit"] }),
    ];
    const s = computeStatbarSignals(records, now);
    expect(s.toolCallsToday.totalCost).toBeCloseTo(1.5);
    expect(s.toolCallsToday.callCount).toBe(5);
    expect(s.toolCallsToday.turnsWithTools).toBe(2);
    // Bash: $0.25 + $0.25 (two in parallel turn) + $0.5 = $1.0
    // Read: $0.25; Edit: $0.25
    const byTool = Object.fromEntries(s.toolCallsToday.byTool.map((t) => [t.tool, t]));
    expect(byTool.Bash.cost).toBeCloseTo(1.0);
    expect(byTool.Bash.calls).toBe(3);
    expect(byTool.Read.cost).toBeCloseTo(0.25);
    expect(byTool.Edit.cost).toBeCloseTo(0.25);
    // Sorted descending: Bash first
    expect(s.toolCallsToday.byTool[0].tool).toBe("Bash");
  });

  test("tool-call breakdown is empty when no tools fired today", () => {
    const records = [r({ timestamp: now - 1 * HOUR, cost: 5 })];
    const s = computeStatbarSignals(records, now);
    expect(s.toolCallsToday.byTool).toHaveLength(0);
    expect(s.toolCallsToday.totalCost).toBe(0);
    expect(s.toolCallsToday.callCount).toBe(0);
    expect(s.toolCallsToday.turnsWithTools).toBe(0);
  });

  test("billing window opens on first Claude record and tracks cost across the 5h block", () => {
    const records = [
      // First Claude record starts block 1. Block runs 11:00 → 16:00.
      r({
        timestamp: new Date(2026, 3, 15, 11, 0, 0).getTime(),
        provider: "claude-code",
        cost: 0.5,
        inputTokens: 100,
      }),
      r({
        timestamp: new Date(2026, 3, 15, 13, 0, 0).getTime(),
        provider: "claude-code",
        cost: 1.2,
        outputTokens: 500,
      }),
      // Different provider — must not contribute
      r({ timestamp: new Date(2026, 3, 15, 14, 0, 0).getTime(), provider: "codex", cost: 99 }),
    ];
    const s = computeStatbarSignals(records, now);
    expect(s.billingWindow).not.toBeNull();
    expect(s.billingWindow?.blockNumber).toBe(1);
    expect(s.billingWindow?.cost).toBeCloseTo(1.7);
    expect(s.billingWindow?.records).toBe(2);
    // Block end = 16:00, now = 14:30 → 1h30m remaining = 5400s
    expect(s.billingWindow?.remainingSec).toBe(5400);
    // 3.5h of 5h elapsed = 70%
    expect(s.billingWindow?.elapsedPct).toBeCloseTo(70, 1);
  });

  test("billing window blockNumber counts today's blocks, not lifetime", () => {
    // Yesterday's block must not bump blockNumber — the field is scoped to
    // today's session count, which matches the "today's pulse" framing of
    // every other signal in the payload.
    const records = [
      // Yesterday — should NOT contribute to blockNumber.
      r({
        timestamp: new Date(2026, 3, 14, 8, 0, 0).getTime(),
        provider: "claude-code",
        cost: 99,
      }),
      // Today's first record — the only block from today's perspective.
      r({
        timestamp: new Date(2026, 3, 15, 13, 0, 0).getTime(),
        provider: "claude-code",
        cost: 2.0,
      }),
    ];
    const s = computeStatbarSignals(records, now);
    expect(s.billingWindow).not.toBeNull();
    expect(s.billingWindow?.blockNumber).toBe(1);
    expect(s.billingWindow?.cost).toBeCloseTo(2.0);
  });

  test("billing window counts multiple blocks within the same day", () => {
    // 04-15 has two blocks: 02:00 (long-finished) and 13:00 (current). Both
    // belong to today, so blockNumber=2 and the current block is the 13:00
    // one (cost only from records ≥ 13:00).
    const records = [
      // Block 1 today — 02:00, abandoned by 14:30 (now)
      r({
        timestamp: new Date(2026, 3, 15, 2, 0, 0).getTime(),
        provider: "claude-code",
        cost: 5,
      }),
      // Block 2 today — current
      r({
        timestamp: new Date(2026, 3, 15, 13, 0, 0).getTime(),
        provider: "claude-code",
        cost: 1.0,
      }),
      r({
        timestamp: new Date(2026, 3, 15, 14, 0, 0).getTime(),
        provider: "claude-code",
        cost: 1.5,
      }),
    ];
    const s = computeStatbarSignals(records, now);
    expect(s.billingWindow).not.toBeNull();
    expect(s.billingWindow?.blockNumber).toBe(2);
    // Current-block cost only — the 02:00 block is excluded
    expect(s.billingWindow?.cost).toBeCloseTo(2.5);
  });

  test("billing window is null when the last block already expired", () => {
    const records = [
      r({
        timestamp: new Date(2026, 3, 14, 8, 0, 0).getTime(),
        provider: "claude-code",
        cost: 1,
      }),
    ];
    const s = computeStatbarSignals(records, now);
    expect(s.billingWindow).toBeNull();
  });

  test("billing window does not fabricate a fresh block from an expired block's tail record", () => {
    // Regression: 5h lookback used to clip the previous block's opener, so
    // the surviving tail-end record became a phantom `blockStart` and the
    // UI claimed an active 5h block for hours after it had actually expired.
    // Fix: lookback extends 2× the billing window so the gap-walk can see
    // the original opener and identify the tail as continuation, not start.
    //
    // Scenario: block opens 9h before `now`, last record sits 5h before
    // `now` (still within block window since block ended at `now - 4h`).
    // At `now`, the block is ~1h past its 5h close — billing window must be
    // null, not "4h left".
    const blockOpen = new Date(2026, 3, 15, 5, 30, 0).getTime(); // 9h before now
    const blockTail = new Date(2026, 3, 15, 9, 30, 0).getTime(); // 5h before now
    const records = [
      r({ timestamp: blockOpen, provider: "claude-code", cost: 1 }),
      r({ timestamp: blockTail, provider: "claude-code", cost: 1 }),
    ];
    const s = computeStatbarSignals(records, now);
    expect(s.billingWindow).toBeNull();
  });

  test("billing window detects recent Claude records even when array is unsorted", () => {
    // Regression: an earlier optimization walked backward with an early-break
    // on timestamp, assuming records were chronologically appended. Records
    // are actually interleaved across multiple session files, so the recent
    // Claude turn can sit AFTER a much-older non-Claude record in the array.
    // This test pins the fix — the walk must not bail early.
    const records = [
      // A recent Claude turn (should be detected).
      r({
        timestamp: new Date(2026, 3, 15, 14, 0, 0).getTime(),
        provider: "claude-code",
        cost: 2.0,
      }),
      // An old codex turn that USED to break the early-break optimization.
      r({
        timestamp: new Date(2026, 3, 10, 8, 0, 0).getTime(),
        provider: "codex",
        cost: 99,
      }),
    ];
    const s = computeStatbarSignals(records, now);
    expect(s.billingWindow).not.toBeNull();
    expect(s.billingWindow?.cost).toBeCloseTo(2.0);
  });

  test("billing window is null when no Claude records exist", () => {
    const records = [r({ timestamp: now - 1 * HOUR, provider: "codex", cost: 5 })];
    const s = computeStatbarSignals(records, now);
    expect(s.billingWindow).toBeNull();
  });

  test("reasoning share returns zero share when no output tokens today", () => {
    const records = [r({ timestamp: now - 30 * HOUR, outputTokens: 9999, reasoningTokens: 5000 })];
    const s = computeStatbarSignals(records, now);
    expect(s.reasoningToday.share).toBe(0);
    expect(s.reasoningToday.records).toBe(0);
  });

  test("live session pill activates when the latest record is fresh", () => {
    const records = [
      r({ timestamp: now - 2 * MIN, project: "tokmeter", model: "claude-sonnet-4-5", cost: 0.04 }),
      r({ timestamp: now - 1 * HOUR, project: "old", cost: 1 }),
    ];
    const s = computeStatbarSignals(records, now);
    expect(s.liveSession).not.toBeNull();
    expect(s.liveSession?.project).toBe("tokmeter");
    expect(s.liveSession?.ageSeconds).toBeLessThanOrEqual(120);
  });

  test("live session pill goes null when the latest record is stale", () => {
    const records = [r({ timestamp: now - 30 * MIN, project: "stale", cost: 1 })];
    const s = computeStatbarSignals(records, now);
    expect(s.liveSession).toBeNull();
  });

  test("resolves project aliases and excludes hidden projects in projectContextToday", () => {
    const records = [
      r({ timestamp: now - 10 * MIN, project: "raw-a", inputTokens: 1000 }),
      r({ timestamp: now - 5 * MIN, project: "raw-b", inputTokens: 2000 }),
      r({ timestamp: now - 2 * MIN, project: "secret-proj", inputTokens: 5000 }),
    ];
    const aliases = {
      "raw-a": { display: "Unified", modifiedBy: "user" as const, modifiedAt: "2026-01-01" },
      "raw-b": { display: "Unified", modifiedBy: "user" as const, modifiedAt: "2026-01-01" },
      "secret-proj": {
        display: "secret-proj",
        hidden: true,
        modifiedBy: "user" as const,
        modifiedAt: "2026-01-01",
      },
    };
    const s = computeStatbarSignals(records, now, [], aliases);
    expect(s.projectContextToday.map((p) => p.project)).toEqual(["Unified"]);
    expect(s.projectContextToday[0]?.totalInputTokens).toBe(3000);
  });

  test("subagentToday falls back to token share when unpriced billable subagents coexist with priced main turns", () => {
    const records = [
      r({
        timestamp: now - 10 * MIN,
        provider: "claude-code",
        model: "claude-opus-5-5",
        cost: 5.0,
        inputTokens: 1_000_000,
      }),
      r({
        timestamp: now - 5 * MIN,
        provider: "antigravity",
        model: "unpriced-swarm-model",
        cost: 0,
        inputTokens: 499_000_000,
        isSubagent: true,
      }),
    ];
    const s = computeStatbarSignals(records, now);
    expect(s.subagentToday.records).toBe(1);
    expect(s.subagentToday.tokens).toBe(499_000_000);
    expect(s.subagentToday.shareBasis).toBe("tokens");
    expect(s.subagentToday.share).toBeCloseTo(499 / 500, 4);
  });
});
