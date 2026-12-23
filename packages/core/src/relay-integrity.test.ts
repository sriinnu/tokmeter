import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { aggregateRecordsByDay } from "./aggregates.js";
import { readDayFile, writeDayFile } from "./aggregates-store.js";
import { summarizeCoverage } from "./coverage-check.js";
import {
  addLateReceipts,
  changeDay,
  keysByDay,
  lateDates,
  markRelay,
  recoverAbsentSeals,
  relayIssues,
  rememberReceipts,
} from "./relay-integrity.js";
import { refreshFromRelay } from "./relay-loader.js";
import type { ScanContext } from "./scan-pipeline.js";
import type { TokenRecord } from "./types.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "relay-integrity-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));
const date = "2026-06-13";
const timestamp = Date.parse(date + "T12:00:00");
const rec = (id: string, tokens: number, project = "A"): TokenRecord => ({
  timestamp,
  apiCallId: id,
  provider: "claude-code",
  model: "m",
  project,
  inputTokens: tokens,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  cost: 0,
});
function aggregate(...rs: TokenRecord[]) {
  const day = aggregateRecordsByDay(rs)[0]!;
  rememberReceipts(day, keysByDay(rs).get(date)!);
  return day;
}
test("a larger day cannot displace a known project or receipt", () => {
  const a = aggregate(rec("first", 10));
  changeDay(home, date, null, a);
  const original = readDayFile(home, date)!;
  expect(() => changeDay(home, date, original, aggregate(rec("second", 50)))).toThrow(/response/);
  expect(() => changeDay(home, date, original, aggregate(rec("first", 50, "B")))).toThrow(/bucket/);
  expect(readDayFile(home, date)?.totalTokens).toBe(10);
  expect(lateDates(home, new Map([[date, original]]), [rec("second", 20)])).toEqual([date]);
  expect(lateDates(home, new Map([[date, original]]), [rec("first", 10)])).toEqual([]);
  const next = aggregate(rec("first", 10), rec("second", 50));
  changeDay(home, date, original, next);
  expect(() => changeDay(home, date, original, aggregate(rec("first", 500)))).toThrow(/Concurrent/);
  expect(readDayFile(home, date)?.totalTokens).toBe(60);
  expect(relayIssues(home).size).toBe(0);
});
test("retry only explicitly incomplete dates behind the newest day", async () => {
  const later = aggregateRecordsByDay([
    { ...rec("later", 10), timestamp: timestamp + 86400000 },
  ])[0]!;
  writeDayFile(home, later);
  const file = join(home, ".cache/tokmeter/aggregates", later.date + ".json");
  const bytes = readFileSync(file);
  markRelay(home, date, "failed");
  const root = join(home, ".claude/projects/demo");
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "example.jsonl"),
    JSON.stringify({
      type: "assistant",
      timestamp: new Date(timestamp).toISOString(),
      message: { id: "call", model: "m", usage: { input_tokens: 28 } },
    }) + "\n"
  );
  const ctx = { homeDir: home, skipPricing: true } as ScanContext;
  const state = await refreshFromRelay(ctx, Date.parse("2026-06-15T12:00:00"), [], false);
  expect(state.aggregates.get(date)?.totalTokens).toBe(28);
  expect(readFileSync(file)).toEqual(bytes);
  expect(relayIssues(home).size).toBe(0);
});
test("a timed out coverage walk with no unread files still warns", () => {
  expect(
    summarizeCoverage(
      { date, unread: [], partial: true, homes: [], checkedAt: 0, elapsedMs: 1 },
      home
    )
  ).toMatch(/incomplete/);
});

test("confirmed late calls are added once at the original rate, never by netting losses", () => {
  const a = aggregate(rec("first", 10));
  a.prices = { m: { source: "override", card: { inputPerMillion: 2, outputPerMillion: 3 } } };
  changeDay(home, date, null, a);
  const original = readDayFile(home, date)!;
  const updated = addLateReceipts(home, original, [rec("first", 10), rec("late", 1000000)], false)!;
  expect(updated.totalTokens).toBe(1000010);
  expect(updated.cost).toBeCloseTo(2);
  expect(addLateReceipts(home, updated, [rec("late", 1000000)], false)).toBeUndefined();
  expect(() =>
    changeDay(home, date, updated, aggregate(rec("first", 1), rec("late", 1100000)))
  ).toThrow(/response/);
  expect(
    addLateReceipts(home, aggregate(rec("legacy", 4)), [rec("new", 10)], true)
  ).toBeUndefined();
});
test("a confirmed seal can be recovered after file loss, explicit removal stays removed", () => {
  const day = aggregate(rec("original", 12));
  changeDay(home, date, null, day);
  rmSync(join(home, ".cache/tokmeter/aggregates", date + ".json"));
  recoverAbsentSeals(home, []);
  expect(readDayFile(home, date)).toEqual(day);
  changeDay(home, date, day, null, { allowRemoval: true });
  recoverAbsentSeals(home, []);
  expect(readDayFile(home, date)).toBeNull();
});

test("a restore with a different receipt key cannot turn a replay into an addition", () => {
  const day = aggregate(rec("original", 12));
  changeDay(home, date, null, day);
  writeFileSync(join(home, ".cache/tokmeter/relay-state/receipt-key"), Buffer.alloc(32, 1));
  expect(() => addLateReceipts(home, day, [rec("original", 12)], true)).toThrow(/original key/);
  expect(readDayFile(home, date)).toEqual(day);
});
