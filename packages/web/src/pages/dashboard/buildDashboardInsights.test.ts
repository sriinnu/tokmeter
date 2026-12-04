import { describe, expect, it } from "vitest";
import type { TokmeterData } from "../../hooks/useTokmeterData.js";
import { sumTokenBuckets } from "../../lib/format.js";
import { buildDashboardInsights } from "./buildDashboardInsights.js";

function createTokmeterData(): TokmeterData {
  return {
    records: [],
    stats: {
      totalTokens: 1_000,
      totalCost: 100,
      inputTokens: 500,
      outputTokens: 300,
      cacheReadTokens: 150,
      cacheWriteTokens: 50,
      reasoningTokens: 40,
      totalRecords: 12,
      projects: 2,
      models: 3,
      providers: 2,
      activeDays: 5,
      longestStreak: 3,
      firstUsed: 1_710_000_000_000,
      lastUsed: 1_710_086_400_000,
    },
    meta: {
      stableThrough: "2026-04-09",
      historySource: "snapshot",
      todayState: "live",
      lastScanAt: 1_710_086_400_000,
      warnings: [],
    },
    daily: [
      {
        date: "2026-04-06",
        totalTokens: 100,
        inputTokens: 50,
        outputTokens: 40,
        cacheReadTokens: 10,
        cacheWriteTokens: 0,
        reasoningTokens: 5,
        cost: 10,
        records: 2,
      },
      {
        date: "2026-04-07",
        totalTokens: 200,
        inputTokens: 100,
        outputTokens: 70,
        cacheReadTokens: 20,
        cacheWriteTokens: 10,
        reasoningTokens: 10,
        cost: 20,
        records: 3,
      },
      {
        date: "2026-04-08",
        totalTokens: 300,
        inputTokens: 140,
        outputTokens: 100,
        cacheReadTokens: 40,
        cacheWriteTokens: 20,
        reasoningTokens: 12,
        cost: 30,
        records: 4,
      },
      {
        date: "2026-04-09",
        totalTokens: 400,
        inputTokens: 210,
        outputTokens: 90,
        cacheReadTokens: 80,
        cacheWriteTokens: 20,
        reasoningTokens: 13,
        cost: 40,
        records: 3,
      },
    ],
    models: [
      {
        model: "gpt-4.1",
        provider: "openai",
        inputTokens: 240,
        outputTokens: 130,
        cacheReadTokens: 40,
        cacheWriteTokens: 10,
        reasoningTokens: 12,
        totalTokens: 432,
        cost: 55,
        percentageOfTotal: 55,
      },
      {
        model: "claude-sonnet",
        provider: "anthropic",
        inputTokens: 200,
        outputTokens: 120,
        cacheReadTokens: 80,
        cacheWriteTokens: 30,
        reasoningTokens: 20,
        totalTokens: 450,
        cost: 35,
        percentageOfTotal: 35,
      },
      {
        model: "claude-opus",
        provider: "anthropic",
        inputTokens: 60,
        outputTokens: 50,
        cacheReadTokens: 30,
        cacheWriteTokens: 10,
        reasoningTokens: 8,
        totalTokens: 158,
        cost: 10,
        percentageOfTotal: 10,
      },
    ],
    projects: [
      {
        project: "tokmeter",
        totalTokens: 600,
        totalCost: 60,
        inputTokens: 300,
        outputTokens: 200,
        cacheReadTokens: 70,
        cacheWriteTokens: 30,
        reasoningTokens: 20,
        models: [],
        providers: [
          {
            provider: "openai",
            totalTokens: 350,
            cost: 40,
            models: ["gpt-4.1"],
            percentageOfTotal: 66.6667,
          },
          {
            provider: "anthropic",
            totalTokens: 250,
            cost: 20,
            models: ["claude-sonnet"],
            percentageOfTotal: 33.3333,
          },
        ],
        dailyBreakdown: [
          {
            date: "2026-04-07",
            totalTokens: 100,
            inputTokens: 50,
            outputTokens: 40,
            cacheReadTokens: 10,
            cacheWriteTokens: 0,
            reasoningTokens: 5,
            cost: 10,
            records: 2,
          },
          {
            date: "2026-04-08",
            totalTokens: 200,
            inputTokens: 100,
            outputTokens: 70,
            cacheReadTokens: 20,
            cacheWriteTokens: 10,
            reasoningTokens: 10,
            cost: 20,
            records: 3,
          },
          {
            date: "2026-04-09",
            totalTokens: 300,
            inputTokens: 150,
            outputTokens: 90,
            cacheReadTokens: 40,
            cacheWriteTokens: 20,
            reasoningTokens: 5,
            cost: 30,
            records: 4,
          },
        ],
        activeDays: 3,
        firstUsed: 1_710_000_000_000,
        lastUsed: 1_710_086_400_000,
      },
      {
        project: "command-relay",
        totalTokens: 400,
        totalCost: 40,
        inputTokens: 200,
        outputTokens: 100,
        cacheReadTokens: 80,
        cacheWriteTokens: 20,
        reasoningTokens: 20,
        models: [],
        providers: [
          {
            provider: "anthropic",
            totalTokens: 300,
            cost: 30,
            models: ["claude-sonnet", "claude-opus"],
            percentageOfTotal: 75,
          },
          {
            provider: "openai",
            totalTokens: 100,
            cost: 10,
            models: ["gpt-4.1"],
            percentageOfTotal: 25,
          },
        ],
        dailyBreakdown: [
          {
            date: "2026-04-06",
            totalTokens: 100,
            inputTokens: 50,
            outputTokens: 40,
            cacheReadTokens: 10,
            cacheWriteTokens: 0,
            reasoningTokens: 5,
            cost: 10,
            records: 2,
          },
          {
            date: "2026-04-08",
            totalTokens: 100,
            inputTokens: 40,
            outputTokens: 30,
            cacheReadTokens: 20,
            cacheWriteTokens: 10,
            reasoningTokens: 5,
            cost: 10,
            records: 2,
          },
          {
            date: "2026-04-09",
            totalTokens: 200,
            inputTokens: 110,
            outputTokens: 30,
            cacheReadTokens: 50,
            cacheWriteTokens: 10,
            reasoningTokens: 10,
            cost: 20,
            records: 1,
          },
        ],
        activeDays: 3,
        firstUsed: 1_709_900_000_000,
        lastUsed: 1_710_050_000_000,
      },
    ],
  };
}

describe("buildDashboardInsights", () => {
  it("aggregates provider totals across projects using real cost share", () => {
    const insights = buildDashboardInsights(createTokmeterData());
    const anthropic = insights.providerInsights.find(
      (provider) => provider.provider === "anthropic"
    );
    const openai = insights.providerInsights.find((provider) => provider.provider === "openai");

    expect(anthropic).toMatchObject({
      provider: "anthropic",
      cost: 50,
      totalTokens: 550,
      projectCount: 2,
      modelCount: 2,
    });
    expect(openai).toMatchObject({
      provider: "openai",
      cost: 50,
      totalTokens: 450,
      projectCount: 2,
      modelCount: 1,
    });
    expect(anthropic?.percentageOfTotal).toBeCloseTo(50, 5);
    expect(openai?.percentageOfTotal).toBeCloseTo(50, 5);
  });

  it("builds project sparklines and cache-focused KPI copy", () => {
    const insights = buildDashboardInsights(createTokmeterData());

    expect(insights.topProjects[0]?.project).toBe("tokmeter");
    expect(insights.topProjects[0]?.sparkline).toEqual([10, 20, 30]);
    expect(insights.topProjects[0]?.topModels).toEqual([]);
    expect(insights.kpis.find((kpi) => kpi.label === "Cache share")?.value).toBe("20%");
  });

  it("extracts deduplicated topModels ordered by cost for project insights", () => {
    const data = createTokmeterData();
    data.projects[0] = {
      ...data.projects[0]!,
      models: [
        {
          model: "gemini-carbon",
          provider: "antigravity",
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 20_000,
          cost: 1.5,
          percentageOfTotal: 10,
        },
        {
          model: "gpt-astra",
          provider: "antigravity",
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 5_000,
          cost: 12.0,
          percentageOfTotal: 80,
        },
      ],
    };

    const insights = buildDashboardInsights(data);
    expect(insights.topProjects[0]?.topModels).toEqual(["gpt-astra", "gemini-carbon"]);
    expect(insights.topProjects[0]?.modelCount).toBe(2);
  });

  it("only treats a daily entry dated today as today, and buckets today's records by hour", () => {
    const now = new Date();
    const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
      now.getDate()
    ).padStart(2, "0")}`;
    const data = createTokmeterData();

    // The last entry is an older day: there is no "today" yet.
    const stale = buildDashboardInsights(data);
    expect(stale.today.date).toBe(key);
    expect(stale.today.hasActivity).toBe(false);
    expect(stale.today.cost).toBe(0);

    const at = (hour: number) =>
      new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, 15).getTime();
    data.daily.push({
      date: key,
      totalTokens: 999,
      inputTokens: 999,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      cost: 7,
      records: 2,
    });
    data.records = [
      {
        timestamp: at(9),
        project: "alpha",
        model: "m-a",
        provider: "p",
        inputTokens: 10,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        cost: 3,
      },
      {
        timestamp: at(9),
        project: "alpha",
        model: "m-b",
        provider: "p",
        inputTokens: 50,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        cost: 1,
      },
    ];
    const live = buildDashboardInsights(data);
    // Headline prefers the ledger entry; the hourly curve comes from records.
    expect(live.today.cost).toBe(7);
    expect(live.today.totalTokens).toBe(999);
    expect(live.today.hourly[9]).toMatchObject({
      cost: 4,
      totalTokens: 60,
      records: 2,
      topModel: "m-a",
    });
    expect(live.today.hourly).toHaveLength(24);
  });

  it("handles today records with undefined cost without NaN poisoning and shares sumTokenBuckets", () => {
    const now = new Date();
    const data = createTokmeterData();
    const ts = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 0).getTime();
    data.records = [
      {
        timestamp: ts,
        project: "alpha",
        model: "m-undef",
        provider: "p",
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        cost: 2.5,
      },
      {
        timestamp: ts + 1,
        project: "alpha",
        model: "m-undef",
        provider: "p",
        inputTokens: 40,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        cost: undefined as unknown as number,
      },
    ];

    const insights = buildDashboardInsights(data);
    expect(insights.todayModels).toHaveLength(1);
    expect(insights.todayModels[0].cost).toBe(2.5);
    expect(Number.isNaN(insights.todayModels[0].cost)).toBe(false);
    expect(insights.todayModels[0].totalTokens).toBe(200);
    expect(
      sumTokenBuckets({
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 25,
        cacheWriteTokens: 10,
        reasoningTokens: 15,
      })
    ).toBe(200);
  });

  it("does not mix tokens and dollars in project sparkline when some days have $0 cost", () => {
    const data = createTokmeterData();
    data.projects[0] = {
      ...data.projects[0]!,
      dailyBreakdown: [
        {
          date: "2026-04-07",
          totalTokens: 50_000,
          inputTokens: 50_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          cost: 0,
          records: 1,
        },
        {
          date: "2026-04-08",
          totalTokens: 1_000,
          inputTokens: 1_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          cost: 12.5,
          records: 1,
        },
      ],
    };

    const insights = buildDashboardInsights(data);
    expect(insights.topProjects[0]?.sparkline).toEqual([0, 12.5]);

    // When all days are $0, sparkline falls back consistently to totalTokens.
    data.projects[0]!.dailyBreakdown[1]!.cost = 0;
    const unpricedInsights = buildDashboardInsights(data);
    expect(unpricedInsights.topProjects[0]?.sparkline).toEqual([50_000, 1_000]);
  });

  it("finds todayKey anywhere in daily rather than checking only the last element", () => {
    const data = createTokmeterData();
    data.daily.push({
      date: "2026-12-01",
      totalTokens: 777,
      inputTokens: 777,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      cost: 9.5,
      records: 3,
    });
    data.daily.push({
      date: "2026-12-02",
      totalTokens: 100,
      inputTokens: 100,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      cost: 1.0,
      records: 1,
    });

    const insights = buildDashboardInsights(data, "2026-12-01");
    expect(insights.today.date).toBe("2026-12-01");
    expect(insights.today.cost).toBe(9.5);
    expect(insights.today.totalTokens).toBe(777);
  });

  it("carries subagentShare with unpriced token fallback on topProjects", () => {
    const data = createTokmeterData();
    data.projects[0] = {
      ...data.projects[0]!,
      totalCost: 100,
      totalTokens: 1_000_000,
      subagentCost: 82,
      subagentTokens: 800_000,
      subagentRecords: 20,
    };
    data.projects[1] = {
      ...data.projects[1]!,
      totalCost: 0,
      totalTokens: 500_000,
      subagentCost: 0,
      subagentTokens: 450_000,
      subagentRecords: 10,
    };
    const insights = buildDashboardInsights(data);
    expect(insights.topProjects[0]?.subagentShare).toBeCloseTo(0.82, 4);
    expect(insights.topProjects[1]?.subagentShare).toBeCloseTo(0.9, 4);
  });

  it("computes today.subagentShare with token fallback for mixed priced and unpriced records", () => {
    const data = createTokmeterData();
    const todayDate = "2026-04-09";
    const t0 = new Date(2026, 3, 9, 12, 0, 0).getTime();
    data.records = [
      {
        timestamp: t0,
        project: "AUriva",
        provider: "claude-code",
        model: "claude-opus-5-5",
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        cost: 5.0,
      },
      {
        timestamp: t0 + 1000,
        project: "AUriva",
        provider: "antigravity",
        model: "unpriced-swarm",
        inputTokens: 49_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        cost: 0,
        isSubagent: true,
      },
    ];
    data.daily = [];
    const insights = buildDashboardInsights(data, todayDate);
    expect(insights.today.subagentRecords).toBe(1);
    expect(insights.today.subagentTokens).toBe(49_000_000);
    expect(insights.today.subagentShare).toBeCloseTo(49 / 50, 4);
  });
});
