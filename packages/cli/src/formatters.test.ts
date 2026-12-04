import type { ProjectSummary, TokmeterSummary } from "@sriinnu/tokmeter";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyModelFilterToSummary,
  filterAndSortProjects,
  filterModelsByQuery,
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
    expect(formatNumber(2_500_000_000)).toBe("2.5B");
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

  it("sorts renderProjectsTable descending by matched model cost and applies --model to overview and models", () => {
    const lowTotalHighGemini = makeProject({
      project: "gemini-heavy",
      totalCost: 10.0,
      models: [
        {
          model: "gemini-2.5-pro",
          provider: "gemini",
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 150,
          cost: 9.0,
          percentageOfTotal: 90,
        },
      ],
    });
    const highTotalLowGemini = makeProject({
      project: "claude-heavy",
      totalCost: 50.0,
      models: [
        {
          model: "claude-opus-4-6",
          provider: "claude-code",
          inputTokens: 1000,
          outputTokens: 500,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 1500,
          cost: 49.0,
          percentageOfTotal: 98,
        },
        {
          model: "gemini-2.5-flash",
          provider: "gemini",
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 150,
          cost: 1.0,
          percentageOfTotal: 2,
        },
      ],
    });

    const sorted = filterAndSortProjects([highTotalLowGemini, lowTotalHighGemini], "gemini");
    expect(sorted.map((p) => p.project)).toEqual(["gemini-heavy", "claude-heavy"]);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const summary = sampleSummary({
      projects: [highTotalLowGemini, lowTotalHighGemini],
      models: [...highTotalLowGemini.models, ...lowTotalHighGemini.models],
    });
    summary.stats.totalCost = 60.0;
    summary.stats.totalTokens = 1800;

    printSummaryTables("overview", summary, { model: "gemini" });
    const tableOut = String(logSpy.mock.calls[0]?.[0] ?? "");
    const footerOut = String(logSpy.mock.calls[1]?.[0] ?? "");
    expect(tableOut.indexOf("gemini-heavy")).toBeLessThan(tableOut.indexOf("claude-heavy"));
    expect(footerOut).toContain("$10.00");
    expect(footerOut).toContain("300 tokens");

    const filteredModels = filterModelsByQuery(summary.models, "gemini");
    expect(filteredModels).toHaveLength(2);
    expect(filteredModels.reduce((s, m) => s + m.percentageOfTotal, 0)).toBeCloseTo(100, 4);

    const filteredSummary = applyModelFilterToSummary(summary, "gemini");
    expect(filteredSummary.stats.totalCost).toBeCloseTo(10, 6);
    expect(filteredSummary.stats.models).toBe(2);
    expect(filteredSummary.stats.projects).toBe(2);
  });

  it("includes Sub% column in renderProjectsTable only when matching subagent data is present", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    renderProjectsTable([makeProject({ project: "plain-only" })]);
    const withoutSub = String(logSpy.mock.calls[0]?.[0] ?? "");
    expect(withoutSub).not.toContain("Sub%");

    logSpy.mockClear();
    renderProjectsTable([
      makeProject({
        project: "swarm-heavy",
        totalCost: 20,
        totalTokens: 100_000_000,
        subagentCost: 19.2,
        subagentTokens: 96_000_000,
        subagentRecords: 420,
      }),
      makeProject({ project: "root-only" }),
    ]);
    const withSub = String(logSpy.mock.calls[0]?.[0] ?? "");
    expect(withSub).toContain("Sub%");
    expect(withSub).toContain("96%");
    expect(withSub).toContain("—");

    // Filtering --model omits Sub% when matched model has no subagent slice
    logSpy.mockClear();
    renderProjectsTable(
      [
        makeProject({
          project: "mixed-filter",
          totalCost: 20,
          subagentCost: 18,
          subagentTokens: 90_000_000,
          subagentRecords: 300,
          models: [
            {
              model: "claude-opus-5-5",
              provider: "claude-code",
              inputTokens: 100,
              outputTokens: 50,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              totalTokens: 150,
              cost: 2,
              percentageOfTotal: 10,
            },
          ],
        }),
      ],
      "opus"
    );
    const filteredWithoutSliceSub = String(logSpy.mock.calls[0]?.[0] ?? "");
    expect(filteredWithoutSliceSub).not.toContain("Sub%");
    expect(filteredWithoutSliceSub).not.toContain("90%");
  });
});
