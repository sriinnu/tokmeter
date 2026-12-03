import { describe, expect, test } from "vitest";
import { unpricedOf } from "../scoped-view.js";
import {
  computeStatsFloor,
  computeTodayFloor,
  isAllowedHttpHost,
  isAllowedWsOrigin,
  isValidAuthHeader,
  type StatsFloor,
  type TodayTotals,
  todayTotalsFrom,
  waitForDaemonExit,
} from "./server.js";

describe("isAllowedWsOrigin — WS handshake origin allowlist", () => {
  test("no Origin header (native client: bar app, CLI) is allowed", () => {
    expect(isAllowedWsOrigin(undefined)).toBe(true);
  });

  test("localhost / 127.0.0.1 / [::1], with or without a port, are allowed", () => {
    expect(isAllowedWsOrigin("http://localhost")).toBe(true);
    expect(isAllowedWsOrigin("http://localhost:5173")).toBe(true);
    expect(isAllowedWsOrigin("https://127.0.0.1:9876")).toBe(true);
    expect(isAllowedWsOrigin("http://[::1]:3000")).toBe(true);
  });

  test("a foreign origin is rejected (the DNS-rebinding / malicious-page attack)", () => {
    expect(isAllowedWsOrigin("https://evil.com")).toBe(false);
    expect(isAllowedWsOrigin("http://localhost.evil.com")).toBe(false);
    expect(isAllowedWsOrigin("http://127.0.0.1.evil.com")).toBe(false);
  });
});

describe("isAllowedHttpHost — HTTP Host-header DNS-rebinding guard", () => {
  test("missing Host header is allowed (HTTP/1.0, some native clients)", () => {
    expect(isAllowedHttpHost(undefined)).toBe(true);
  });

  test("localhost / 127.0.0.1 / [::1], case-insensitive, with or without a port, are allowed", () => {
    expect(isAllowedHttpHost("localhost")).toBe(true);
    expect(isAllowedHttpHost("LOCALHOST:9877")).toBe(true);
    expect(isAllowedHttpHost("127.0.0.1:9877")).toBe(true);
    expect(isAllowedHttpHost("[::1]:9877")).toBe(true);
  });

  test("a rebound Host header is rejected even though the connection is same-origin", () => {
    // The DNS-rebinding scenario the guard exists for: evil.com's A record
    // now points at 127.0.0.1, so the TCP connection is local, but the
    // browser still sends the original Host header.
    expect(isAllowedHttpHost("evil.com")).toBe(false);
    expect(isAllowedHttpHost("evil.com:9877")).toBe(false);
  });
});

describe("isValidAuthHeader — bearer-token check", () => {
  test("no configured token fails closed during startup", () => {
    expect(isValidAuthHeader(undefined, null)).toBe(false);
    expect(isValidAuthHeader("Bearer whatever", null)).toBe(false);
  });

  test("the correct bearer token passes", () => {
    expect(isValidAuthHeader("Bearer abc123", "abc123")).toBe(true);
  });

  test("a wrong token, missing header, or wrong-length header all fail closed", () => {
    expect(isValidAuthHeader("Bearer wrong", "abc123")).toBe(false);
    expect(isValidAuthHeader(undefined, "abc123")).toBe(false);
    expect(isValidAuthHeader("Bearer abc123extra", "abc123")).toBe(false);
    expect(isValidAuthHeader("", "abc123")).toBe(false);
    expect(isValidAuthHeader("Bearer ébc123", "abc123")).toBe(false);
  });
});

describe("computeTodayFloor — today's totals are monotonic upward within a day", () => {
  const base: TodayTotals = {
    cost: 2.5,
    in: 1000,
    out: 500,
    totalTokens: 1500,
    day: "2026-07-01",
    projects: { alpha: { cost: 2.5, in: 1000, out: 500 } },
  };

  test("first call (no prior floor) passes through as-is", () => {
    const floor = computeTodayFloor(base, null);
    expect(floor).toEqual(base);
  });

  test("a later LOWER reading (codex fork-dedup winner swap) is floored up to the high-water mark", () => {
    const dipped: TodayTotals = {
      cost: 2.0, // dropped from 2.5 — parser flux, not a real refund
      in: 1000,
      out: 500,
      totalTokens: 1500,
      day: "2026-07-01",
      projects: { alpha: { cost: 2.0, in: 1000, out: 500 } },
    };
    const floor = computeTodayFloor(dipped, base);
    expect(floor.cost).toBe(2.5); // held at the prior high-water, not dropped
    expect(floor.projects.alpha.cost).toBe(2.5);
  });

  test("a later HIGHER reading raises the floor", () => {
    const grown: TodayTotals = {
      cost: 3.0,
      in: 1200,
      out: 600,
      totalTokens: 1800,
      day: "2026-07-01",
      projects: { alpha: { cost: 3.0, in: 1200, out: 600 } },
    };
    const floor = computeTodayFloor(grown, base);
    expect(floor.cost).toBe(3.0);
  });

  test("a new project appearing mid-day is floored independently, not lost", () => {
    const withNewProject: TodayTotals = {
      cost: 3.5,
      in: 1400,
      out: 700,
      totalTokens: 2100,
      day: "2026-07-01",
      projects: {
        alpha: { cost: 2.5, in: 1000, out: 500 },
        beta: { cost: 1.0, in: 400, out: 200 },
      },
    };
    const floor = computeTodayFloor(withNewProject, base);
    expect(floor.projects.beta).toEqual({ cost: 1.0, in: 400, out: 200 });
  });

  test("day rollover resets the floor — a new day's smaller total is NOT held to yesterday's", () => {
    const nextDay: TodayTotals = {
      cost: 0.1,
      in: 50,
      out: 20,
      totalTokens: 70,
      day: "2026-07-02",
      projects: {},
    };
    const floor = computeTodayFloor(nextDay, base);
    expect(floor.cost).toBe(0.1); // fresh floor for the new day, not held at 2.5
    expect(floor.day).toBe("2026-07-02");
  });

  test("preserves and monotonically floors 5-bucket totalTokens", () => {
    const big = todayTotalsFrom(
      {
        date: "2026-07-01",
        cost: 4.0,
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 20_000,
        cacheWriteTokens: 1_000,
        reasoningTokens: 500,
        projects: { alpha: { cost: 4.0, inputTokens: 100, outputTokens: 50 } },
      },
      "2026-07-01"
    );
    expect(big.totalTokens).toBe(21_650);
    const first = computeTodayFloor(big, null);
    const smaller = { ...big, cost: 3.0, totalTokens: 10_000 };
    const floored = computeTodayFloor(smaller, first);
    expect(floored.totalTokens).toBe(21_650);
  });
});

describe("computeStatsFloor — lifetime totals are monotonic upward within a day", () => {
  const day = "2026-07-01";

  test("first call for a day seeds the floor and returns stats unfloored", () => {
    const stats = { totalCost: 100, totalTokens: 50_000, activeDays: 10 };
    const { result, floor } = computeStatsFloor(stats, null, day);
    expect(result).toEqual(stats);
    expect(floor).toEqual({ day, totalCost: 100, totalTokens: 50_000 });
  });

  test("a later LOWER lifetime reading is floored up (fork-dedup swap), not shown as a refund", () => {
    const prior: StatsFloor = { day, totalCost: 100, totalTokens: 50_000 };
    const dipped = { totalCost: 98, totalTokens: 49_000, activeDays: 10 };
    const { result, floor } = computeStatsFloor(dipped, prior, day);
    expect(result.totalCost).toBe(100);
    expect(result.totalTokens).toBe(50_000);
    expect(floor?.totalCost).toBe(100);
  });

  test("a later HIGHER reading passes through and raises the floor", () => {
    const prior: StatsFloor = { day, totalCost: 100, totalTokens: 50_000 };
    const grown = { totalCost: 105, totalTokens: 52_000 };
    const { result, floor } = computeStatsFloor(grown, prior, day);
    expect(result.totalCost).toBe(105);
    expect(floor?.totalCost).toBe(105);
  });

  test("day rollover resets the floor to the new day's value", () => {
    const prior: StatsFloor = { day, totalCost: 100, totalTokens: 50_000 };
    const nextDayStats = { totalCost: 3, totalTokens: 1_000 };
    const { result, floor } = computeStatsFloor(nextDayStats, prior, "2026-07-02");
    expect(result.totalCost).toBe(3); // not floored against yesterday's 100
    expect(floor).toEqual({ day: "2026-07-02", totalCost: 3, totalTokens: 1_000 });
  });

  test("a shape without numeric totalCost/totalTokens passes through untouched, floor unchanged", () => {
    const prior: StatsFloor = { day, totalCost: 100, totalTokens: 50_000 };
    const weird = { somethingElse: true } as unknown as {
      totalCost?: number;
      totalTokens?: number;
    };
    const { result, floor } = computeStatsFloor(weird, prior, day);
    expect(result).toBe(weird);
    expect(floor).toBe(prior);
  });
});

describe("todayTotalsFrom — a stale core's accumulator is not today", () => {
  const agg = (date: string, cost: number) => ({
    date,
    cost,
    inputTokens: 100,
    outputTokens: 50,
    projects: { alpha: { cost, inputTokens: 100, outputTokens: 50 } },
  });

  test("today's accumulator passes through", () => {
    const t = todayTotalsFrom(agg("2026-10-21", 37.5), "2026-10-21");
    expect(t).toMatchObject({ cost: 37.5, in: 100, out: 50, day: "2026-10-21" });
  });

  test("just after midnight, yesterday's accumulator counts as nothing yet", () => {
    const t = todayTotalsFrom(agg("2026-10-20", 290.85), "2026-10-21");
    expect(t).toEqual({ cost: 0, in: 0, out: 0, totalTokens: 0, projects: {}, day: "2026-10-21" });
  });

  test("so the new day's floor isn't seeded with yesterday's whole total", () => {
    const stale = computeTodayFloor(todayTotalsFrom(agg("2026-10-20", 290.85), "2026-10-21"), null);
    const fresh = computeTodayFloor(todayTotalsFrom(agg("2026-10-21", 33.24), "2026-10-21"), stale);
    expect(fresh.cost).toBe(33.24);
  });
});

describe("per-project maps keep hostile project names", () => {
  test('a project literally named "__proto__" survives todayTotalsFrom and the floor', () => {
    const projects = JSON.parse(
      '{"__proto__":{"cost":2,"inputTokens":10,"outputTokens":5},"alpha":{"cost":1,"inputTokens":1,"outputTokens":1}}'
    );
    const today = todayTotalsFrom(
      { date: "2026-10-21", cost: 3, inputTokens: 11, outputTokens: 6, projects },
      "2026-10-21"
    );
    expect(Object.keys(today.projects).sort()).toEqual(["__proto__", "alpha"]);
    expect(Object.getOwnPropertyDescriptor(today.projects, "__proto__")?.value).toEqual({
      cost: 2,
      in: 10,
      out: 5,
    });
    const floor = computeTodayFloor(today, null);
    expect(Object.keys(floor.projects)).toContain("__proto__");
    const raised = computeTodayFloor(today, floor);
    expect(Object.getOwnPropertyDescriptor(raised.projects, "__proto__")?.value?.cost).toBe(2);
  });
});

describe("waitForDaemonExit — asynchronous daemon shutdown polling", () => {
  test("stops polling as soon as isRunning() becomes false", async () => {
    let checks = 0;
    await waitForDaemonExit(
      () => {
        checks++;
        return checks < 3;
      },
      10,
      1
    );
    expect(checks).toBe(3);
  });

  test("caps polling at maxAttempts when the process stays running", async () => {
    let checks = 0;
    await waitForDaemonExit(
      () => {
        checks++;
        return true;
      },
      4,
      1
    );
    expect(checks).toBe(4);
  });
});

describe("daemon /api/bar-snapshot contract", () => {
  test("includes refreshing and computedAt metadata", async () => {
    const http = await import("node:http");
    const { createDaemonTestHttpServer } = await import("./server.js");
    const fakeCore = {
      getStats: () => ({
        totalCost: 1,
        totalTokens: 100,
        inputTokens: 50,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalRecords: 1,
        projects: 1,
        models: 1,
        providers: 1,
        activeDays: 1,
        longestStreak: 1,
        firstUsed: 1,
        lastUsed: 1,
      }),
      getStatbarSignals: () => ({
        burnRate: { costPerHour: 0, tokensPerHour: 0, windowMinutes: 60, recordsInWindow: 0 },
        cacheHitToday: { rate: 0, cacheReadTokens: 0, inputTokens: 0 },
        contextPressure: null,
        projectContextToday: [],
        pace: { multiple: null, typicalCostByNow: 0, actualCostByNow: 0, daysOfHistory: 0 },
        compactionToday: { cost: 0, tokens: 0, share: 0, events: 0 },
        subagentToday: { cost: 0, records: 0, share: 0 },
        reasoningToday: { tokens: 0, outputTokens: 0, share: 0, records: 0 },
        toolCallsToday: { byTool: [], totalCost: 0, callCount: 0, turnsWithTools: 0 },
        billingWindow: null,
        liveSession: null,
      }),
      getDailyBreakdown: () => [],
      getModelCosts: () => [],
      getAllProjects: () => [],
      getScanMeta: () => ({
        stableThrough: null,
        historySource: "snapshot",
        todayState: "live",
        lastScanAt: 1,
        warnings: [],
        unpricedModels: [],
        unpricedRecords: 0,
      }),
      getCrossToolComparison: async () => ({
        todayActualCost: 0,
        todayTokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        projections: [],
      }),
    } as never;

    const token = "a".repeat(64);
    const server = createDaemonTestHttpServer(fakeCore, token, { quotas: [] });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = server.address() as { port: number };
      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: addr.port,
            path: "/api/bar-snapshot",
            method: "GET",
            headers: { Authorization: `Bearer ${token}` },
          },
          (incoming) => {
            const chunks: Buffer[] = [];
            incoming.on("data", (c: Buffer) => chunks.push(c));
            incoming.on("end", () =>
              resolve({
                status: incoming.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              })
            );
          }
        );
        req.on("error", reject);
        req.end();
      });
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as { refreshing?: boolean; computedAt?: number };
      expect(body.refreshing).toBe(false);
      expect(typeof body.computedAt).toBe("number");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("forwards todayDate across today sections and records extraPartialErrors", async () => {
    const { buildBarSnapshot } = await import("./snapshots.js");
    const seenTodayModelDates: Array<string | undefined> = [];
    const seenTodayProjectDates: Array<string | undefined> = [];
    const seenCrossToolDates: Array<string | undefined> = [];
    const fakeCore = {
      getDailyBreakdown: () => [],
      getModelCosts: (opts?: { today?: boolean; todayDate?: string }) => {
        if (opts?.today) seenTodayModelDates.push(opts.todayDate);
        return [];
      },
      getAllProjects: (opts?: { today?: boolean; todayDate?: string }) => {
        if (opts?.today) seenTodayProjectDates.push(opts.todayDate);
        return [];
      },
      getScanMeta: () => ({
        stableThrough: null,
        historySource: "snapshot",
        todayState: "live",
        lastScanAt: 1,
        warnings: [],
        unpricedModels: [],
        unpricedRecords: 0,
      }),
      getStatbarSignals: () => ({
        burnRate: { costPerHour: 0, tokensPerHour: 0, windowMinutes: 60, recordsInWindow: 0 },
        cacheHitToday: { rate: 0, cacheReadTokens: 0, inputTokens: 0 },
        contextPressure: null,
        projectContextToday: [],
        pace: { multiple: null, typicalCostByNow: 0, actualCostByNow: 0, daysOfHistory: 0 },
        compactionToday: { cost: 0, tokens: 0, share: 0, events: 0 },
        subagentToday: { cost: 0, records: 0, share: 0 },
        reasoningToday: { tokens: 0, outputTokens: 0, share: 0, records: 0 },
        toolCallsToday: { byTool: [], totalCost: 0, callCount: 0, turnsWithTools: 0 },
        billingWindow: null,
        liveSession: null,
      }),
      getCrossToolComparison: async (todayDate?: string) => {
        seenCrossToolDates.push(todayDate);
        throw new Error("boom");
      },
    } as never;

    const snap = await buildBarSnapshot(fakeCore, {
      applyFloor: false,
      quotasOverride: [],
      todayDate: "2099-01-01",
      extraPartialErrors: ["refresh", "refresh"],
    });
    expect(seenTodayModelDates).toEqual(["2099-01-01"]);
    expect(seenTodayProjectDates).toEqual(["2099-01-01"]);
    expect(seenCrossToolDates).toEqual(["2099-01-01"]);
    expect(snap.crossTool).toBeNull();
    expect(snap.partialErrors).toEqual(["refresh", "crossTool"]);
  });

  test("todayTotalsFrom resolves project aliases and excludes hidden projects", () => {
    const today = todayTotalsFrom(
      {
        date: "2026-10-21",
        cost: 10,
        inputTokens: 300,
        outputTokens: 60,
        projects: {
          "raw-1": { cost: 3, inputTokens: 100, outputTokens: 20 },
          "raw-2": { cost: 2, inputTokens: 50, outputTokens: 10 },
          "hidden-one": { cost: 5, inputTokens: 150, outputTokens: 30 },
        },
      },
      "2026-10-21",
      {
        "raw-1": { display: "Unified", modifiedBy: "user", modifiedAt: "2026-01-01" },
        "raw-2": { display: "Unified", modifiedBy: "user", modifiedAt: "2026-01-01" },
        "hidden-one": {
          display: "hidden-one",
          hidden: true,
          modifiedBy: "user",
          modifiedAt: "2026-01-01",
        },
      }
    );
    expect(today.cost).toBe(10);
    expect(Object.keys(today.projects)).toEqual(["Unified"]);
    expect(today.projects.Unified).toEqual({ cost: 5, in: 150, out: 30 });
  });

  test("unpricedOf excludes non-eligible/direct/skipped/opaque records and includes all 5 token buckets", () => {
    const base = {
      timestamp: 1000,
      project: "p",
      provider: "codex" as const,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      cost: 0,
    };
    const res = unpricedOf([
      { ...base, model: "m-ineligible", inputTokens: 100, costEligible: false },
      { ...base, model: "m-direct", inputTokens: 100, usage: { cost: "direct" } as never },
      { ...base, model: "m-skipped", inputTokens: 100, usage: { cost: "skipped" } as never },
      { ...base, model: "codex-auto-review", inputTokens: 100 },
      { ...base, model: "m-cache-only", cacheReadTokens: 500 },
      { ...base, model: "m-reasoning-only", reasoningTokens: 200 },
    ]);
    expect(res.unpricedRecords).toBe(2);
    expect(res.unpricedModels.sort()).toEqual(["m-cache-only", "m-reasoning-only"]);
  });
});
