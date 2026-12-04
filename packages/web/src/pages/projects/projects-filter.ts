import {
  computeMatchedModelTotals,
  summarizeProjectModels,
} from "@sriinnu/tokmeter-core/project-models";
import type { TokmeterModelSummary, TokmeterProjectSummary } from "../../hooks/useTokmeterData.js";

export const ALL_FILTER = "__all__";

export interface ProjectSlice {
  cost: number;
  totalTokens: number;
  subagentCost?: number;
  subagentTokens?: number;
  subagentRecords?: number;
}

export interface ProjectRow {
  project: TokmeterProjectSummary;
  slice: ProjectSlice | null;
  modelCount: number;
}

export function isEmptySyntheticModel(
  m: Pick<TokmeterModelSummary, "model" | "cost" | "totalTokens">
): boolean {
  return m.model === "<synthetic>" && m.cost === 0 && m.totalTokens === 0;
}

/**
 * Distinct non-synthetic model IDs across `projects`, optionally scoped to a
 * single `provider`.
 */
export function getScopedModels(
  projects: readonly TokmeterProjectSummary[],
  provider: string
): string[] {
  return [
    ...new Set(
      projects.flatMap((p) =>
        p.models
          .filter(
            (m) => !isEmptySyntheticModel(m) && (provider === ALL_FILTER || m.provider === provider)
          )
          .map((m) => m.model)
      )
    ),
  ].sort();
}

/**
 * Filter projects by name query and paired `(provider, model)` match on
 * individual non-synthetic `p.models` rows, precomputing the matched slice
 * totals and deduplicated unique model count for sorting and rendering.
 */
export function filterAndSliceProjects(
  projects: readonly TokmeterProjectSummary[],
  { query, provider, model }: { query: string; provider: string; model: string }
): ProjectRow[] {
  const needle = query.trim().toLowerCase();
  const isSliceFiltered = provider !== ALL_FILTER || model !== ALL_FILTER;
  const rows: ProjectRow[] = [];

  for (const project of projects) {
    if (needle && !project.project.toLowerCase().includes(needle)) continue;

    if (!isSliceFiltered) {
      rows.push({
        project,
        slice: null,
        modelCount: summarizeProjectModels(project).items.length,
      });
      continue;
    }

    const matchingModels = project.models.filter(
      (m) =>
        !isEmptySyntheticModel(m) &&
        (provider === ALL_FILTER || m.provider === provider) &&
        (model === ALL_FILTER || m.model === model)
    );
    if (matchingModels.length === 0) continue;

    const totals = computeMatchedModelTotals({ models: matchingModels }, "");
    let subagentCost = 0;
    let subagentTokens = 0;
    let subagentRecords = 0;
    for (const m of matchingModels) {
      subagentCost += m.subagentCost ?? 0;
      subagentTokens += m.subagentTokens ?? 0;
      subagentRecords += m.subagentRecords ?? 0;
    }
    rows.push({
      project,
      slice: {
        cost: totals.cost,
        totalTokens: totals.totalTokens,
        ...(subagentRecords > 0 || subagentTokens > 0
          ? { subagentCost, subagentTokens, subagentRecords }
          : {}),
      },
      modelCount: summarizeProjectModels(project).items.length,
    });
  }

  return rows;
}
