import { describe, expect, it } from "vitest";
import type { TokmeterProjectSummary } from "../../hooks/useTokmeterData.js";
import { findProject } from "./ProjectDetailPage.js";
import { projectHref } from "./project-href.js";

function stubProject(project: string): TokmeterProjectSummary {
  return {
    project,
    totalTokens: 100,
    totalCost: 1,
    inputTokens: 100,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    models: [],
    providers: [],
    dailyBreakdown: [],
    activeDays: 1,
    firstUsed: 1,
    lastUsed: 2,
  };
}

describe("findProject and projectHref", () => {
  it("prefers exact project name matches before fuzzy normalization", () => {
    const projects = [stubProject("foo/bar"), stubProject("foo-bar")];
    expect(findProject(projects, "foo-bar")?.project).toBe("foo-bar");
    expect(findProject(projects, "foo/bar")?.project).toBe("foo/bar");
  });

  it("handles '.' and '..' project names safely without fuzzy collision", () => {
    const projects = [stubProject("alpha"), stubProject("."), stubProject("..")];
    expect(findProject(projects, ".")?.project).toBe(".");
    expect(findProject(projects, "..")?.project).toBe("..");
    expect(findProject([stubProject("alpha")], ".")).toBeUndefined();
    expect(findProject([stubProject("alpha")], "..")).toBeUndefined();
    expect(projectHref(".")).toBe("/projects/%2E");
    expect(projectHref("..")).toBe("/projects/%2E%2E");
  });
});
