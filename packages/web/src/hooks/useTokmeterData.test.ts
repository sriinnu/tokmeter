import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __resetTokmeterDataCacheForTest,
  fetchTokmeterData,
  normalizeTokmeterData,
  type TokmeterTimeOfDay,
} from "./useTokmeterData.js";

describe("normalizeTokmeterData", () => {
  it("keeps the summary's time-of-day profile", () => {
    // It rebuilt the payload field by field and dropped timeOfDay, so the
    // busiest-hours strip read "missing" even from a current daemon.
    const timeOfDay: TokmeterTimeOfDay = {
      status: "insufficient",
      windowDays: 30,
      minDays: 7,
      daysCounted: 2,
      daysSkipped: 0,
      totalCost: 0,
      blocks: [],
      peak: null,
    };
    expect(normalizeTokmeterData({ timeOfDay }).timeOfDay).toEqual(timeOfDay);
    expect(normalizeTokmeterData({}).timeOfDay).toBeUndefined();
  });

  it("filters empty <synthetic> entries across models, projects[].models, and records while preserving stats", () => {
    const normalized = normalizeTokmeterData({
      stats: {
        totalTokens: 1000,
        totalCost: 2.5,
        inputTokens: 800,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalRecords: 3,
        projects: 1,
        models: 1,
        providers: 1,
        activeDays: 1,
        longestStreak: 1,
        firstUsed: 1,
        lastUsed: 2,
      },
      models: [
        {
          model: "<synthetic>",
          provider: "anthropic",
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          cost: 0,
          percentageOfTotal: 0,
        },
        {
          model: "claude-opus",
          provider: "anthropic",
          inputTokens: 800,
          outputTokens: 200,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 1000,
          cost: 2.5,
          percentageOfTotal: 100,
        },
      ],
      projects: [
        {
          project: "tokmeter",
          totalTokens: 1000,
          totalCost: 2.5,
          inputTokens: 800,
          outputTokens: 200,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          models: [
            {
              model: "<synthetic>",
              provider: "anthropic",
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              totalTokens: 0,
              cost: 0,
              percentageOfTotal: 0,
            },
            {
              model: "claude-opus",
              provider: "anthropic",
              inputTokens: 800,
              outputTokens: 200,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              totalTokens: 1000,
              cost: 2.5,
              percentageOfTotal: 100,
            },
          ],
          providers: [],
          dailyBreakdown: [],
          activeDays: 1,
          firstUsed: 1,
          lastUsed: 2,
        },
      ],
      records: [
        {
          timestamp: 1000,
          project: "tokmeter",
          model: "<synthetic>",
          provider: "anthropic",
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          cost: 0,
        },
        {
          timestamp: 1001,
          project: "tokmeter",
          model: "claude-opus",
          provider: "anthropic",
          inputTokens: 800,
          outputTokens: 200,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          cost: 2.5,
        },
      ],
    });

    expect(normalized.stats.totalCost).toBe(2.5);
    expect(normalized.stats.totalTokens).toBe(1000);
    expect(normalized.models.map((m) => m.model)).toEqual(["claude-opus"]);
    expect(normalized.projects[0]?.models.map((m) => m.model)).toEqual(["claude-opus"]);
    expect(normalized.records.map((r) => r.model)).toEqual(["claude-opus"]);
  });

  it("preserves finite subagentTokens, subagentCost, and subagentRecords on projects and models", () => {
    const normalized = normalizeTokmeterData({
      projects: [
        {
          project: "AUriva",
          totalTokens: 765_000_000,
          totalCost: 165.5,
          inputTokens: 40_000_000,
          outputTokens: 3_000_000,
          cacheReadTokens: 720_000_000,
          cacheWriteTokens: 0,
          reasoningTokens: 2_000_000,
          subagentTokens: 738_000_000,
          subagentCost: 153.7,
          subagentRecords: 3534,
          models: [
            {
              model: "gemini-4-hydrogen",
              provider: "antigravity",
              inputTokens: 40_000_000,
              outputTokens: 3_000_000,
              cacheReadTokens: 720_000_000,
              cacheWriteTokens: 0,
              reasoningTokens: 2_000_000,
              totalTokens: 765_000_000,
              cost: 165.5,
              percentageOfTotal: 100,
              subagentTokens: 738_000_000,
              subagentCost: 153.7,
              subagentRecords: 3534,
            },
          ],
          providers: [],
          dailyBreakdown: [],
          activeDays: 1,
          firstUsed: 1,
          lastUsed: 2,
        },
      ],
    });
    expect(normalized.projects[0]?.subagentTokens).toBe(738_000_000);
    expect(normalized.projects[0]?.subagentCost).toBe(153.7);
    expect(normalized.projects[0]?.subagentRecords).toBe(3534);
    expect(normalized.projects[0]?.models[0]?.subagentTokens).toBe(738_000_000);
    expect(normalized.projects[0]?.models[0]?.subagentRecords).toBe(3534);
  });
});

describe("fetchTokmeterData", () => {
  afterEach(() => {
    __resetTokmeterDataCacheForTest();
    vi.unstubAllGlobals();
  });

  it("reuses identical payload text and never falls back to /data.json after /api/summary succeeds", async () => {
    const payload = JSON.stringify({
      stats: { totalTokens: 100, totalCost: 1 },
      meta: { lastScanAt: 5000, warnings: [] },
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/summary" && fetchMock.mock.calls.length <= 2) {
        return new Response(payload, {
          status: 200,
          headers: { "Content-Type": "application/json", "X-Tokmeter-Summary-Source": "live" },
        });
      }
      return new Response("unavailable", { status: 503 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = await fetchTokmeterData();
    expect(first.source).toBe("live-api");
    expect(first.unchanged).toBe(false);

    // Second call with identical payload text reuses cachedData and marks unchanged: true
    const second = await fetchTokmeterData();
    expect(second.source).toBe("live-api");
    expect(second.unchanged).toBe(true);
    expect(second.data).toBe(first.data);

    // 3rd call: /api/summary fails -> must NOT fall back to /data.json
    await expect(fetchTokmeterData()).rejects.toThrow("/api/summary returned HTTP 503");
    expect(fetchMock.mock.calls.every(([u]) => String(u) === "/api/summary")).toBe(true);
  });

  it("surfaces X-Tokmeter-Refreshing even when the summary payload text is unchanged", async () => {
    const payload = JSON.stringify({
      stats: { totalTokens: 100, totalCost: 1 },
      meta: { lastScanAt: 5000, warnings: [] },
    });
    let refreshingHeader = "true";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(payload, {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "X-Tokmeter-Summary-Source": "live",
            "X-Tokmeter-Refreshing": refreshingHeader,
          },
        });
      })
    );

    const first = await fetchTokmeterData();
    expect(first.refreshing).toBe(true);
    expect(first.unchanged).toBe(false);

    refreshingHeader = "false";
    const second = await fetchTokmeterData();
    expect(second.refreshing).toBe(false);
    expect(second.unchanged).toBe(true);
  });
});
