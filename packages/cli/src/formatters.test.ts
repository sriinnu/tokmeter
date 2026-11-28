import type { ProjectSummary, TokmeterSummary } from "@sriinnu/tokmeter";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatCost,
  formatNumber,
  printSummaryTables,
  renderDailyTable,
  renderModelsTable,
  renderProjectsTable,
  renderStats,
} from "./formatters.js";

function sampleSummary(overrides?: Partial<TokmeterSummary>): TokmeterSummary {
  return {
    records: [],
    projects: [
      {
        project: "alpha",
        totalTokens: 1_500_000,
        totalCost: 12.5,
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        models: [],
        providers: [],
        dailyBreakdown: [],
        activeDays: 3,
        firstUsed: 1,
        lastUsed: 2,
      },
    ],
    models: [
      {
        model: "claude-sonnet-4-5",
        provider: "claude-code",
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1_500_000,
        cost: 12.5,
        percentageOfTotal: 100,
      },
    ],
    daily: [
      {
        date: "2026-11-24",
        totalTokens: 1_500_000,
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        cost: 12.5,
        records: 4,
      },
    ],
    stats: {
      totalTokens: 1_500_000,
      totalCost: 12.5,
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalRecords: 4,
      projects: 1,
      models: 1,
      providers: 1,
      activeDays: 3,
      longestStreak: 2,
      firstUsed: 1,
      lastUsed: 2,
    },
    meta: {
      stableThrough: null,
      historySource: "none",
      todayState: "live",
      lastScanAt: 0,
      warnings: [],
      unpricedModels: [],
      unpricedRecords: 0,
    },
    ...overrides,
  };
}

function makeProject(overrides: Partial<ProjectSummary> & { project: string }): ProjectSummary {
  return {
    totalTokens: 54_200_000,
    totalCost: 18.7,
    inputTokens: 10_000_000,
    outputTokens: 2_000_000,
    cacheReadTokens: 42_200_000,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    models: [],
    providers: [{ provider: "antigravity", totalTokens: 54_200_000, cost: 18.7 }],
    dailyBreakdown: [],
    activeDays: 4,
    firstUsed: 1,
    lastUsed: 2,
    ...overrides,
  };
}

describe("CLI formatters and table renderers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("formats compact token numbers and USD amounts", () => {
    expect(formatNumber(42)).toBe("42");
    expect(formatNumber(2_500)).toBe("2.5K");
    expect(formatNumber(3_400_000)).toBe("3.4M");
    expect(formatCost(12.5)).toBe("$12.50");
    expect(formatCost(0)).toBe("$0.00");
  });

  it("renders projects, models, daily, and stats tables", () => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      out.push(String(msg ?? ""));
    });
    const s = sampleSummary();
    renderProjectsTable(s.projects);
    renderModelsTable(s.models);
    renderDailyTable(s.daily);
    renderStats(s.stats);
    printSummaryTables("overview", s);

    const joined = out.join("\n");
    expect(joined).toContain("alpha");
    expect(joined).toContain("claude-sonnet-4-5");
    expect(joined).toContain("2026-11-24");
    expect(joined).toContain("1.5M");
    expect(joined).toContain("$12.50");
    expect(joined).toContain("Cost total");
    expect(joined).toContain("Longest Streak");
  });

  it("prints empty-state setup instructions when totalRecords is 0", () => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      out.push(String(msg ?? ""));
    });
    const empty = sampleSummary();
    empty.stats.totalRecords = 0;
    printSummaryTables("overview", empty);
    expect(out.join("\n")).toContain("No token usage data found.");
  });

  it("displays top model names inline instead of only an integer count", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    renderProjectsTable([
      makeProject({
        project: "tokmeter",
        models: [
          {
            model: "gpt-astra",
            provider: "antigravity",
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 7_100_000,
            cost: 14.2,
            percentageOfTotal: 76,
          },
          {
            model: "gpt-oss",
            provider: "antigravity",
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 12_400_000,
            cost: 3.1,
            percentageOfTotal: 17,
          },
          {
            model: "gemini-carbon",
            provider: "antigravity",
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 34_700_000,
            cost: 1.4,
            percentageOfTotal: 7,
          },
        ],
      }),
    ]);

    const printed = String(logSpy.mock.calls[0]?.[0] ?? "");
    expect(printed).toContain("Top Models");
    expect(printed).toContain("gpt-astra");
    expect(printed).toContain("antigravity");
  });

  it("filters projects by model substring and includes matched spend", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    renderProjectsTable(
      [
        makeProject({
          project: "tokmeter",
          totalCost: 18.7,
          totalTokens: 54_200_000,
          models: [
            {
              model: "gpt-astra",
              provider: "antigravity",
              inputTokens: 1,
              outputTokens: 1,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              totalTokens: 7_100_000,
              cost: 14.2,
              percentageOfTotal: 76,
            },
            {
              model: "gemini-carbon",
              provider: "antigravity",
              inputTokens: 1,
              outputTokens: 1,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              totalTokens: 47_100_000,
              cost: 4.5,
              percentageOfTotal: 24,
            },
          ],
        }),
        makeProject({
          project: "other",
          models: [
            {
              model: "claude-sonnet-4-6",
              provider: "claude-code",
              inputTokens: 1,
              outputTokens: 1,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              totalTokens: 1_000_000,
              cost: 1.2,
              percentageOfTotal: 100,
            },
          ],
        }),
      ],
      "gemini"
    );

    const printed = String(logSpy.mock.calls[0]?.[0] ?? "");
    expect(printed).toContain("tokmeter");
    expect(printed).not.toContain("other");
    expect(printed).toContain("$4.50");
  });
});
