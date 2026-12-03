/**
 * tokmeter CLI numeric/currency formatters and table renderers.
 */

import {
  computeMatchedModelTotals,
  formatTopProjectModels,
  type ModelSummary,
  type ProjectSummary,
  projectMatchesModelFilter,
  type TokmeterCore,
  type TokmeterSummary,
} from "@sriinnu/tokmeter";
import Table from "cli-table3";

export function formatNumber(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toFixed(0);
}

export function formatCost(n: number): string {
  return `$${n.toFixed(2)}`;
}

export function filterModelsByQuery(models: ModelSummary[], modelFilter?: string): ModelSummary[] {
  const needle = modelFilter?.trim().toLowerCase();
  if (!needle) return models;
  const matched = models.filter((m) => m.model.toLowerCase().includes(needle));
  const totalCost = matched.reduce((s, m) => s + m.cost, 0);
  return matched.map((m) => ({
    ...m,
    percentageOfTotal: totalCost > 0 ? (m.cost / totalCost) * 100 : 0,
  }));
}

export function filterAndSortProjects(
  projects: ProjectSummary[],
  modelFilter?: string
): ProjectSummary[] {
  const needle = modelFilter?.trim() || undefined;
  if (!needle) {
    return [...projects].sort((a, b) => b.totalCost - a.totalCost);
  }
  return projects
    .filter((p) => projectMatchesModelFilter(p, needle))
    .map((p) => ({ project: p, matchedCost: computeMatchedModelTotals(p, needle).cost }))
    .sort((a, b) => b.matchedCost - a.matchedCost || b.project.totalCost - a.project.totalCost)
    .map((entry) => entry.project);
}

export function applyModelFilterToSummary(
  summary: TokmeterSummary,
  modelFilter?: string
): TokmeterSummary {
  const needle = modelFilter?.trim();
  if (!needle) return summary;

  const models = filterModelsByQuery(summary.models, needle);
  const projects = filterAndSortProjects(summary.projects, needle);
  const providers = new Set(models.map((m) => m.provider));
  let totalCost = 0;
  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  for (const m of models) {
    totalCost += m.cost;
    totalTokens += m.totalTokens;
    inputTokens += m.inputTokens;
    outputTokens += m.outputTokens;
    cacheReadTokens += m.cacheReadTokens;
    cacheWriteTokens += m.cacheWriteTokens;
    reasoningTokens += m.reasoningTokens;
  }

  return {
    ...summary,
    models,
    projects,
    stats: {
      ...summary.stats,
      totalCost,
      totalTokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      projects: projects.length,
      models: models.length,
      providers: providers.size,
    },
  };
}

export function renderProjectsTable(projects: ProjectSummary[], modelFilter?: string): void {
  const needle = modelFilter?.trim() || undefined;
  const rows = filterAndSortProjects(projects, needle);
  const table = new Table({
    head: ["Project", "Tokens", "Cost", "Top Models", "Providers", "Days"],
    colWidths: [22, 14, 16, 32, 16, 6],
  });

  for (const p of rows) {
    const providerList = p.providers.map((pr) => pr.provider).join(", ") || "—";
    if (needle) {
      const matched = computeMatchedModelTotals(p, needle);
      table.push([
        p.project,
        `${formatNumber(matched.totalTokens)} (${formatNumber(p.totalTokens)})`,
        `${formatCost(matched.cost)} (${formatCost(p.totalCost)})`,
        formatTopProjectModels(p, 3),
        providerList,
        p.activeDays.toString(),
      ]);
    } else {
      table.push([
        p.project,
        formatNumber(p.totalTokens),
        formatCost(p.totalCost),
        formatTopProjectModels(p, 3),
        providerList,
        p.activeDays.toString(),
      ]);
    }
  }
  console.log(table.toString());
}

export function renderModelsTable(models: ModelSummary[]): void {
  const table = new Table({
    head: ["Model", "Provider", "Tokens", "Input", "Output", "Cache R", "Cache W", "Cost", "%"],
    colWidths: [24, 12, 10, 10, 10, 10, 10, 10, 6],
  });

  for (const m of models) {
    table.push([
      m.model,
      m.provider,
      formatNumber(m.totalTokens),
      formatNumber(m.inputTokens),
      formatNumber(m.outputTokens),
      formatNumber(m.cacheReadTokens),
      formatNumber(m.cacheWriteTokens),
      formatCost(m.cost),
      `${m.percentageOfTotal.toFixed(1)}%`,
    ]);
  }
  console.log(table.toString());
}

export function renderDailyTable(daily: ReturnType<TokmeterCore["getDailyBreakdown"]>): void {
  const table = new Table({
    head: ["Date", "Tokens", "Input", "Output", "Cost", "Records"],
    colWidths: [12, 12, 12, 12, 10, 8],
  });

  for (const d of daily) {
    table.push([
      d.date,
      formatNumber(d.totalTokens),
      formatNumber(d.inputTokens),
      formatNumber(d.outputTokens),
      formatCost(d.cost),
      d.records.toString(),
    ]);
  }
  console.log(table.toString());
}

export function renderStats(stats: ReturnType<TokmeterCore["getStats"]>): void {
  const table = new Table({
    head: ["Metric", "Value"],
    colWidths: [20, 30],
  });

  table.push(
    ["Total Tokens", formatNumber(stats.totalTokens)],
    ["Cost total (not a bill)", formatCost(stats.totalCost)],
    ["Input Tokens", formatNumber(stats.inputTokens)],
    ["Output Tokens", formatNumber(stats.outputTokens)],
    ["Cache Read", formatNumber(stats.cacheReadTokens)],
    ["Cache Write", formatNumber(stats.cacheWriteTokens)],
    ["Reasoning", formatNumber(stats.reasoningTokens)],
    ["Projects", stats.projects.toString()],
    ["Models Used", stats.models.toString()],
    ["Providers", stats.providers.toString()],
    ["Active Days", stats.activeDays.toString()],
    ["Longest Streak", stats.longestStreak.toString()]
  );
  console.log(table.toString());
}

export function printSummaryTables(
  command: string,
  summary: TokmeterSummary,
  opts?: { model?: string }
): void {
  if (summary.stats.totalRecords === 0) {
    console.log("No token usage data found.");
    console.log("\nMake sure you have session files from supported AI coding agents:");
    console.log("  Claude Code: ~/.claude/projects/");
    console.log("  OpenCode: ~/.local/share/opencode/");
    console.log("  Codex CLI: ~/.codex/sessions/");
    console.log("  Gemini CLI: ~/.gemini/tmp/");
    console.log("  and more... Run `tokmeter --help` for all supported platforms.");
    return;
  }

  switch (command) {
    case "models":
      renderModelsTable(filterModelsByQuery(summary.models, opts?.model));
      break;
    case "daily":
      renderDailyTable(summary.daily);
      break;
    case "projects":
      renderProjectsTable(summary.projects, opts?.model);
      break;
    case "stats":
      renderStats(summary.stats);
      break;
    default: {
      const filtered = applyModelFilterToSummary(summary, opts?.model);
      const stats = filtered.stats;
      renderProjectsTable(filtered.projects, opts?.model);
      console.log(
        `\nTotal: ${formatNumber(stats.totalTokens)} tokens | ${formatCost(stats.totalCost)} | ${stats.activeDays} active days`
      );
    }
  }
}
