import { describe, expect, it } from "vitest";
import { sortRows } from "../../hooks/useSort.js";
import type { TokmeterProjectSummary } from "../../hooks/useTokmeterData.js";
import {
  ALL_FILTER,
  filterAndSliceProjects,
  getScopedModels,
  type ProjectRow,
} from "./projects-filter.js";

function makeProject(
  project: string,
  models: Array<{ model: string; provider: string; cost: number; totalTokens: number }>
): TokmeterProjectSummary {
  return {
    project,
    totalCost: models.reduce((s, m) => s + m.cost, 0),
    totalTokens: models.reduce((s, m) => s + m.totalTokens, 0),
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    models: models.map((m) => ({
      ...m,
      inputTokens: m.totalTokens,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      percentageOfTotal: 0,
    })),
    providers: [],
    dailyBreakdown: [],
    activeDays: 1,
    firstUsed: 1,
    lastUsed: 2,
  };
}

describe("ProjectsPage filtering, slicing, scoping, and sorting", () => {
  const projects = [
    makeProject("alpha", [
      { model: "gpt-5", provider: "openai", cost: 10, totalTokens: 1000 },
      { model: "claude-sonnet", provider: "anthropic", cost: 5, totalTokens: 500 },
      { model: "<synthetic>", provider: "anthropic", cost: 0, totalTokens: 0 },
    ]),
    makeProject("beta", [
      // Same model name under a different provider — tests paired filtering!
      { model: "gpt-5", provider: "openrouter", cost: 30, totalTokens: 3000 },
      { model: "claude-sonnet", provider: "anthropic", cost: 20, totalTokens: 2000 },
    ]),
    makeProject("gamma", [
      { model: "gpt-5", provider: "openai", cost: 40, totalTokens: 400 },
      { model: "gpt-5", provider: "openrouter", cost: 2, totalTokens: 100 },
    ]),
  ];

  it("pairs provider and model filters on individual non-synthetic rows", () => {
    // beta has gpt-5 on openrouter AND anthropic provider, but NOT gpt-5 on openai.
    const rows = filterAndSliceProjects(projects, {
      query: "",
      provider: "openai",
      model: "gpt-5",
    });
    expect(rows.map((r) => r.project.project)).toEqual(["alpha", "gamma"]);
    expect(rows[0]?.slice).toEqual({ cost: 10, totalTokens: 1000 });
    expect(rows[1]?.slice).toEqual({ cost: 40, totalTokens: 400 });
  });

  it("excludes empty <synthetic> entries from model options and filter matches", () => {
    expect(getScopedModels(projects, ALL_FILTER)).toEqual(["claude-sonnet", "gpt-5"]);
    expect(getScopedModels(projects, "anthropic")).toEqual(["claude-sonnet"]);
    expect(getScopedModels(projects, "openai")).toEqual(["gpt-5"]);

    const syntheticRows = filterAndSliceProjects(projects, {
      query: "",
      provider: ALL_FILTER,
      model: "<synthetic>",
    });
    expect(syntheticRows).toHaveLength(0);
  });

  it("computes deduplicated unique model counts and sorts by slice cost/tokens when filtered", () => {
    // gamma has gpt-5 on 2 providers -> 1 unique model
    const allRows = filterAndSliceProjects(projects, {
      query: "",
      provider: ALL_FILTER,
      model: ALL_FILTER,
    });
    expect(allRows.find((r) => r.project.project === "gamma")?.modelCount).toBe(1);
    expect(allRows.find((r) => r.project.project === "alpha")?.modelCount).toBe(2);

    const openaiRows = filterAndSliceProjects(projects, {
      query: "",
      provider: "openai",
      model: "gpt-5",
    });
    const bySliceCost = sortRows<ProjectRow, "cost" | "tokens">(
      openaiRows,
      {
        cost: (r) => (r.slice ? r.slice.cost : r.project.totalCost),
        tokens: (r) => (r.slice ? r.slice.totalTokens : r.project.totalTokens),
      },
      { key: "cost", direction: "desc" }
    );
    expect(bySliceCost.map((r) => r.project.project)).toEqual(["gamma", "alpha"]);

    const bySliceTokens = sortRows<ProjectRow, "cost" | "tokens">(
      openaiRows,
      {
        cost: (r) => (r.slice ? r.slice.cost : r.project.totalCost),
        tokens: (r) => (r.slice ? r.slice.totalTokens : r.project.totalTokens),
      },
      { key: "tokens", direction: "desc" }
    );
    expect(bySliceTokens.map((r) => r.project.project)).toEqual(["alpha", "gamma"]);
  });
});
