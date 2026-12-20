import { describe, expect, test } from "vitest";
import { computeStatsFromRecords } from "./aggregate-consumers.js";
import {
  aggregateByDate,
  aggregateByModel,
  aggregateByProject,
  aggregateByProvider,
} from "./aggregator.js";
import type { TokenRecord } from "./types.js";

function record(id: string, overrides: Partial<TokenRecord> = {}): TokenRecord {
  return {
    timestamp: Date.parse("2026-12-19T12:00:00Z"),
    project: "demo",
    provider: "claude-code",
    model: "claude-sonnet-4-5",
    apiCallId: id,
    inputTokens: 28,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    cost: 1,
    ...overrides,
  };
}

describe("record-backed scoped reducers", () => {
  test("preserve distinct ids and reconcile retries by bucket maxima", () => {
    const records = [
      record("a"),
      record("b"),
      record("a", { inputTokens: 20, outputTokens: 5, cacheReadTokens: 7, cost: 2 }),
    ];

    expect(aggregateByProject(records)[0]).toMatchObject({
      totalTokens: 68,
      totalCost: 3,
    });
    expect(aggregateByModel(records)[0]).toMatchObject({ totalTokens: 68, cost: 3 });
    expect(aggregateByProvider(records)[0]).toMatchObject({ totalTokens: 68, cost: 3 });
    expect(aggregateByDate(records)[0]).toMatchObject({
      totalTokens: 68,
      cost: 3,
      records: 2,
    });
    expect(computeStatsFromRecords(records, {})).toMatchObject({
      totalTokens: 68,
      totalCost: 3,
      totalRecords: 2,
    });
  });
});
