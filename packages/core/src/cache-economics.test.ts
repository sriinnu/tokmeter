import { expect, test } from "vitest";
import { computeStatsFromState } from "./aggregate-consumers.js";
import { aggregateRecordsByDay } from "./aggregates.js";
import { cacheActivity, cacheEconomics } from "./cache-economics.js";
import type { DayPrice } from "./day-prices.js";
import type { TokenRecord } from "./types.js";
import { sumUsage } from "./usage.js";

const row: TokenRecord = {
  provider: "claude-code",
  timestamp: Date.parse("2026-06-03T11:00:00"),
  project: "p",
  model: "m",
  cost: 0,
  inputTokens: 0,
  outputTokens: 20,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
};
const price: DayPrice = {
  source: "override",
  card: {
    inputPerMillion: 4,
    outputPerMillion: 12,
    cacheReadPerMillion: 1,
    cacheWritePerMillion: 5,
    cacheWrite1hPerMillion: 8,
  },
};
test("write premiums include long TTL once and can outweigh the read discount", () => {
  const r = {
    ...row,
    cacheReadTokens: 1000000,
    cacheWriteTokens: 2000000,
    cacheWrite1hTokens: 1000000,
  };
  const result = cacheEconomics([r, { ...r, model: "unpriced" }], (r) =>
    r.model === "m" ? price : undefined
  );
  expect(result.netUsd).toBeCloseTo(-2);
  expect(result.cacheTokens).toBe(6000000);
  expect(result.pricedTokens).toBe(3000000);
  expect(cacheEconomics([r], () => ({ ...price, estimated: true })).netUsd).toBeNull();
  expect(
    cacheEconomics([r], () => ({ ...price, card: { inputPerMillion: 1, outputPerMillion: 2 } }))
      .netUsd
  ).toBeNull();
});
test("measured zero, unavailable and writes only remain distinct", () => {
  const input = { ...row, inputTokens: 50 };
  expect(sumUsage([input]).hasCacheTelemetry).toBe(false);
  const measured = sumUsage([
    { ...input, usage: { cacheReadTokens: "direct" } as TokenRecord["usage"] },
  ]);
  expect(measured.hasCacheTelemetry).toBe(true);
  expect(measured.cacheHitRate).toBe(0);
  expect(cacheActivity(0, 20, true)).toBe("Writes only");
  const mix = sumUsage([{ ...input, cacheReadTokens: 30, cacheWriteTokens: 20 }]);
  expect(mix.cacheHitRate).toBeCloseTo(0.3);
  expect(mix.cacheReadShare).toBeCloseTo(30 / 80);
});
test("legacy desktop total survives without inflating output", () => {
  const records: TokenRecord[] = [
    row,
    { ...row, provider: "codex-desktop", model: "unsplit", outputTokens: 300 },
  ];
  const day = aggregateRecordsByDay(records)[0]!;
  const stats = computeStatsFromState(new Map([[day.date, day]]), null, {});
  expect(stats.totalTokens).toBe(320);
  expect(sumUsage(records).ledgerTotalTokens).toBe(320);
  for (const view of [stats, sumUsage(records)]) {
    expect(view).toMatchObject({ outputTokens: 20, unclassifiedTokens: 300 });
  }
  expect(day.outputTokens).toBe(320);
});
