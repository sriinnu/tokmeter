import { describe, expect, it } from "vitest";
import { aggregateRecordsByDay } from "./aggregates.js";
import { computeHubActivity } from "./hub-activity.js";
import type { ProviderId, TokenRecord } from "./types.js";

function run(
  project: string,
  provider: ProviderId,
  model: string,
  inputTokens: number,
  cost: number
): TokenRecord {
  return {
    project,
    provider,
    model,
    inputTokens,
    outputTokens: 2,
    cacheReadTokens: 4,
    cacheWriteTokens: 8,
    cacheWrite1hTokens: 7,
    reasoningTokens: 1,
    cost,
    timestamp: new Date(2025, 2, 9, 12).getTime(),
  };
}

function fixture() {
  return aggregateRecordsByDay([
    run("repo", "codex", "gpt", 10, 1),
    run("repo-worktree", "claude-code", "sonnet", 30, 3),
    run("repo-web", "codex", "gpt", 90, 9),
  ]);
}

const date = "2025-03-09";
const aliases = {
  "repo-worktree": { display: "repo", modifiedBy: "manual" as const, modifiedAt: 1 },
};

describe("Hub activity", () => {
  it("reconciles the calendar and every day grouping to the saved counts", () => {
    const result = computeHubActivity(fixture(), aliases, { date });
    expect(result.daily).toEqual([{ date, totalTokens: 175, cost: 13 }]);
    expect(result.projects).toEqual(["repo", "repo-web"]);
    expect(result.day?.totals).toMatchObject({
      totalTokens: 175,
      inputTokens: 130,
      outputTokens: 6,
      cacheReadTokens: 12,
      cacheWriteTokens: 24,
      reasoningTokens: 3,
      cost: 13,
    });
    expect(result.day?.projects).toHaveLength(2);
    for (const rows of [result.day?.projects, result.day?.providers, result.day?.models]) {
      expect(rows?.reduce((sum, row) => sum + row.totalTokens, 0)).toBe(175);
      expect(rows?.reduce((sum, row) => sum + row.cost, 0)).toBe(13);
    }
  });

  it("filters aliased project names exactly and joins project with agent", () => {
    const days = fixture();
    const project = computeHubActivity(days, aliases, { date, project: "repo" });
    expect(project.daily).toEqual([{ date, totalTokens: 70, cost: 4 }]);
    const both = computeHubActivity(days, aliases, { date, project: "repo", providers: ["codex"] });
    expect(both.daily).toEqual([{ date, totalTokens: 25, cost: 1 }]);
    expect(both.day?.models).toEqual([{ name: "gpt", totalTokens: 25, cost: 1 }]);
    expect(both.projects).toEqual(["repo", "repo-web"]);
    expect(both.providers).toEqual(["claude-code", "codex"]);
  });

  it("retains legacy marginal totals and marks incomplete cross-filtered usage unknown", () => {
    const days = fixture();
    days[0].projects.repo.modelBuckets = {};
    const project = computeHubActivity(days, aliases, { date, project: "repo" });
    expect(project.day?.totals?.totalTokens).toBe(70);
    expect(project.day?.models).toBeNull();
    const agent = computeHubActivity(days, aliases, { date, providers: ["codex"] });
    expect(agent.day?.totals?.totalTokens).toBe(130);
    expect(agent.day?.projects).toBeNull();
    const joint = computeHubActivity(days, aliases, {
      date,
      project: "repo",
      providers: ["codex"],
    });
    expect(joint.unavailableDates).toEqual([date]);
    expect(joint.daily).toEqual([]);
    expect(joint.day?.totals).toBeNull();
    const absent = computeHubActivity(days, aliases, {
      date,
      project: "repo",
      providers: ["gemini"],
    });
    expect(absent.unavailableDates).toEqual([]);
    expect(absent.day?.totals?.totalTokens).toBe(0);
  });

  it("keeps hidden project names out of the picker and preserves their usage", () => {
    const result = computeHubActivity(
      fixture(),
      { "repo-web": { hidden: true, modifiedAt: 1, modifiedBy: "manual" } },
      { date, providers: ["codex"] }
    );
    expect(result.projects).not.toContain("repo-web");
    expect(result.day?.projects).toContainEqual({
      name: "Hidden projects",
      totalTokens: 105,
      cost: 9,
    });
    expect(result.day?.totals?.totalTokens).toBe(130);
  });

  it("sorts unavailableDates chronologically", () => {
    const d1 = new Date(2025, 2, 11, 12).getTime();
    const d2 = new Date(2025, 2, 9, 12).getTime();
    const days = aggregateRecordsByDay([
      { ...run("repo", "codex", "gpt", 10, 1), timestamp: d1 },
      { ...run("repo", "codex", "gpt", 10, 1), timestamp: d2 },
    ]);
    for (const d of days) d.projects.repo.modelBuckets = {};
    const result = computeHubActivity(days, {}, { project: "repo", providers: ["codex"] });
    expect(result.unavailableDates).toEqual(["2025-03-09", "2025-03-11"]);
  });
});
