import { summarizeProjectModels } from "@sriinnu/tokmeter-core/project-models";
import { computeSubagentShare } from "@sriinnu/tokmeter-core/subagent-share";
import type {
  TokmeterDailyEntry,
  TokmeterData,
  TokmeterProjectSummary,
  TokmeterRecord,
} from "../../hooks/useTokmeterData.js";
import { localDateKey } from "../../lib/dates.js";
import { projectSubagentShare, sumTokenBuckets } from "../../lib/format.js";
import {
  formatDashboardCostPerMillion,
  formatDashboardNumber,
  formatDashboardPercent,
} from "./dashboardFormatters.js";

const SPARKLINE_WINDOW_DAYS = 14;
const MAX_TOP_PROJECTS = 6;
const MAX_TOP_MODELS = 8;

export interface DashboardKpi {
  label: string;
  value: string;
  helper: string;
  /** CSS colour (a theme token) for the tile's identity mark. */
  accent: string;
}

export interface DashboardProviderInsight {
  provider: string;
  cost: number;
  totalTokens: number;
  percentageOfTotal: number;
  modelCount: number;
  projectCount: number;
  costPerMillion: number | null;
}

export interface DashboardProjectInsight {
  project: string;
  totalCost: number;
  totalTokens: number;
  activeDays: number;
  lastUsed: number;
  modelCount: number;
  topModels: string[];
  providerCount: number;
  recentCost: number;
  sparkline: number[];
  subagentShare: number | null;
  subagentCost?: number;
  subagentTokens?: number;
  subagentRecords?: number;
}

export interface DashboardModelInsight {
  model: string;
  provider: string;
  cost: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  reasoningTokens: number;
  percentageOfTotal: number;
}

/** One local-hour bucket of today's activity, derived from the raw records window. */
export interface DashboardTodayHour {
  hour: number;
  cost: number;
  totalTokens: number;
  records: number;
  topModel: string | null;
}

export interface DashboardTodayInsight {
  /** Local calendar date this "today" refers to (browser timezone). */
  date: string;
  cost: number;
  totalTokens: number;
  records: number;
  hasActivity: boolean;
  subagentCost: number;
  subagentTokens: number;
  subagentRecords: number;
  subagentShare: number | null;
  /** Always 24 entries, hour 0–23; empty hours carry zeros. */
  hourly: DashboardTodayHour[];
}

export interface DashboardInsights {
  kpis: DashboardKpi[];
  providerInsights: DashboardProviderInsight[];
  topProjects: DashboardProjectInsight[];
  topModels: DashboardModelInsight[];
  todayModels: DashboardModelInsight[];
  today: DashboardTodayInsight;
}

/**
 * Build the derived dashboard view-model from Tokmeter summary data.
 */
export function buildDashboardInsights(
  data: TokmeterData,
  todayKeyArg?: string
): DashboardInsights {
  const { stats, daily, projects, models, records } = data;
  const cacheTokens = stats.cacheReadTokens + stats.cacheWriteTokens;
  const cacheShare = stats.totalTokens > 0 ? cacheTokens / stats.totalTokens : 0;
  const reasoningShare = stats.totalTokens > 0 ? stats.reasoningTokens / stats.totalTokens : 0;
  const costPerMillion =
    stats.totalTokens > 0 ? (stats.totalCost / stats.totalTokens) * 1_000_000 : null;

  // "Today" must actually BE today. A daily entry dated earlier is historical,
  // and presenting it as today misreports spend. Look up todayKey across daily
  // rather than assuming the last entry is always today.
  const todayKey = todayKeyArg ?? localDateKey(Date.now());
  const today = daily.find((d) => d.date === todayKey) ?? null;

  const providerInsights = aggregateProviderInsights(projects);
  const topProjects = [...projects]
    .sort((left, right) => right.totalCost - left.totalCost)
    .slice(0, MAX_TOP_PROJECTS)
    .map((project) => buildProjectInsight(project));

  const topModels = [...models]
    .sort((left, right) => right.cost - left.cost || right.totalTokens - left.totalTokens)
    .slice(0, MAX_TOP_MODELS)
    .map((model) => ({
      model: model.model,
      provider: model.provider,
      cost: model.cost,
      totalTokens: model.totalTokens,
      inputTokens: model.inputTokens,
      outputTokens: model.outputTokens,
      cacheTokens: model.cacheReadTokens + model.cacheWriteTokens,
      reasoningTokens: model.reasoningTokens,
      percentageOfTotal: model.percentageOfTotal,
    }));

  const todayModels = buildTodayModels(records, todayKey);
  const todayInsight = buildTodayInsight(records, todayKey, today);

  const topProject = topProjects[0] ?? null;

  const kpis: DashboardKpi[] = [
    {
      label: "Longest streak",
      value: `${stats.longestStreak}d`,
      helper: `${stats.activeDays} active days`,
      accent: "var(--series-3)",
    },
    {
      label: "Cache share",
      value: formatDashboardPercent(cacheShare),
      helper: `${formatDashboardNumber(cacheTokens)} cached tokens`,
      accent: "var(--series-5)",
    },
    {
      label: "Reasoning share",
      value: formatDashboardPercent(reasoningShare),
      helper: `${formatDashboardNumber(stats.reasoningTokens)} reasoning tokens`,
      accent: "var(--series-2)",
    },
    {
      label: "Cost / 1M tokens",
      value: formatDashboardCostPerMillion(costPerMillion),
      helper: "Useful for cross-model efficiency",
      accent: "var(--series-5)",
    },
    {
      label: "Projects",
      value: `${stats.projects}`,
      helper: topProject
        ? `${topProject.project} is currently leading`
        : "Waiting for project breakdown",
      accent: "var(--series-3)",
    },
  ];

  return {
    kpis,
    providerInsights,
    topProjects,
    topModels,
    todayModels,
    today: todayInsight,
  };
}

/**
 * Bucket today's raw records into 24 local-hour slots for the hourly chart.
 * Headline totals prefer the daily entry when one exists for today (it runs
 * through the accumulator's dedup); the hourly curve itself only exists in the
 * raw records window.
 */
function buildTodayInsight(
  rawRecords: readonly TokmeterRecord[],
  todayKey: string,
  todayEntry: TokmeterDailyEntry | null
): DashboardTodayInsight {
  const hourly: DashboardTodayHour[] = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    cost: 0,
    totalTokens: 0,
    records: 0,
    topModel: null,
  }));
  const modelsByHour: Array<Map<string, { cost: number; tokens: number }>> = Array.from(
    { length: 24 },
    () => new Map()
  );

  let cost = 0;
  let totalTokens = 0;
  let records = 0;
  let subagentCost = 0;
  let subagentTokens = 0;
  let subagentRecords = 0;
  let hasUnpricedBillable = false;
  for (const r of rawRecords) {
    if (typeof r.timestamp !== "number" || !Number.isFinite(r.timestamp)) continue;
    if (localDateKey(r.timestamp) !== todayKey) continue;
    const hour = new Date(r.timestamp).getHours();
    const tokens = sumTokenBuckets(r);
    const recordCost = Number.isFinite(r.cost) ? r.cost : 0;
    if (recordCost <= 0 && tokens > 0 && r.usage?.cost !== "calculated") {
      hasUnpricedBillable = true;
    }
    if (r.isSubagent) {
      subagentCost += recordCost;
      subagentTokens += tokens;
      subagentRecords += 1;
    }
    const bucket = hourly[hour];
    bucket.cost += recordCost;
    bucket.totalTokens += tokens;
    bucket.records += 1;
    cost += recordCost;
    totalTokens += tokens;
    records += 1;
    const models = modelsByHour[hour];
    const entry = models.get(r.model) ?? { cost: 0, tokens: 0 };
    entry.cost += recordCost;
    entry.tokens += tokens;
    models.set(r.model, entry);
  }

  // Top model per hour: cost first, token volume strictly as the tie-break.
  // Never a mixed-unit sum — a cache-heavy unpriced model shouldn't outrank a
  // model that genuinely cost money that hour.
  for (const bucket of hourly) {
    let top: string | null = null;
    let topCost = 0;
    let topTokens = 0;
    for (const [model, m] of modelsByHour[bucket.hour]) {
      if (m.cost > topCost || (m.cost === topCost && m.tokens > topTokens)) {
        top = model;
        topCost = m.cost;
        topTokens = m.tokens;
      }
    }
    bucket.topModel = top;
  }

  const effectiveCost = todayEntry?.cost ?? cost;
  const effectiveTokens = todayEntry?.totalTokens ?? totalTokens;
  const subagentResult = computeSubagentShare({
    totalCost: effectiveCost,
    totalTokens: effectiveTokens,
    subagentCost,
    subagentTokens,
    subagentRecords,
    hasUnpricedBillable,
  });

  return {
    date: todayKey,
    cost: effectiveCost,
    totalTokens: effectiveTokens,
    records: todayEntry?.records ?? records,
    hasActivity: records > 0 || (todayEntry?.totalTokens ?? 0) > 0,
    subagentCost,
    subagentTokens,
    subagentRecords,
    subagentShare: subagentResult?.share ?? null,
    hourly,
  };
}

function aggregateProviderInsights(projects: TokmeterProjectSummary[]): DashboardProviderInsight[] {
  const providerMap = new Map<
    string,
    {
      cost: number;
      totalTokens: number;
      projects: Set<string>;
      models: Set<string>;
    }
  >();

  for (const project of projects) {
    for (const provider of project.providers) {
      const current = providerMap.get(provider.provider) ?? {
        cost: 0,
        totalTokens: 0,
        projects: new Set<string>(),
        models: new Set<string>(),
      };

      current.cost += provider.cost;
      current.totalTokens += provider.totalTokens;
      current.projects.add(project.project);

      for (const model of provider.models) {
        current.models.add(model);
      }

      providerMap.set(provider.provider, current);
    }
  }

  const totalProviderCost = [...providerMap.values()].reduce(
    (sum, provider) => sum + provider.cost,
    0
  );

  return [...providerMap.entries()]
    .map(([provider, value]) => ({
      provider,
      cost: value.cost,
      totalTokens: value.totalTokens,
      percentageOfTotal: totalProviderCost > 0 ? (value.cost / totalProviderCost) * 100 : 0,
      modelCount: value.models.size,
      projectCount: value.projects.size,
      costPerMillion: value.totalTokens > 0 ? (value.cost / value.totalTokens) * 1_000_000 : null,
    }))
    .sort((left, right) => right.cost - left.cost);
}

function buildProjectInsight(project: TokmeterProjectSummary): DashboardProjectInsight {
  const recentBreakdown = project.dailyBreakdown.slice(-SPARKLINE_WINDOW_DAYS);
  const topModels = summarizeProjectModels(project).items.map((item) => item.model);
  const hasCost = recentBreakdown.some((entry) => entry.cost > 0);

  const subagentShare = projectSubagentShare(project);

  return {
    project: project.project,
    totalCost: project.totalCost,
    totalTokens: project.totalTokens,
    activeDays: project.activeDays,
    lastUsed: project.lastUsed,
    modelCount: topModels.length || project.models.length,
    topModels,
    providerCount: project.providers.length,
    recentCost: recentBreakdown.reduce((sum, entry) => sum + entry.cost, 0),
    sparkline: recentBreakdown.map((entry) => (hasCost ? entry.cost : entry.totalTokens)),
    subagentShare,
    ...(project.subagentCost !== undefined ? { subagentCost: project.subagentCost } : {}),
    ...(project.subagentTokens !== undefined ? { subagentTokens: project.subagentTokens } : {}),
    ...(project.subagentRecords !== undefined ? { subagentRecords: project.subagentRecords } : {}),
  };
}

function buildTodayModels(
  rawRecords: readonly TokmeterRecord[],
  todayDate: string | null
): DashboardModelInsight[] {
  if (!todayDate) return [];

  type Acc = {
    model: string;
    provider: string;
    inputTokens: number;
    outputTokens: number;
    cacheTokens: number;
    reasoningTokens: number;
    cost: number;
  };

  const byKey = new Map<string, Acc>();

  for (const r of rawRecords) {
    if (typeof r.timestamp !== "number" || !Number.isFinite(r.timestamp)) continue;
    if (localDateKey(r.timestamp) !== todayDate) continue;

    const key = `${r.provider}::${r.model}`;
    const recordCost = Number.isFinite(r.cost) ? r.cost : 0;
    const cur = byKey.get(key);
    if (cur) {
      cur.cost += recordCost;
      cur.inputTokens += r.inputTokens ?? 0;
      cur.outputTokens += r.outputTokens ?? 0;
      cur.cacheTokens += (r.cacheReadTokens ?? 0) + (r.cacheWriteTokens ?? 0);
      cur.reasoningTokens += r.reasoningTokens ?? 0;
    } else {
      byKey.set(key, {
        model: r.model,
        provider: r.provider,
        cost: recordCost,
        inputTokens: r.inputTokens ?? 0,
        outputTokens: r.outputTokens ?? 0,
        cacheTokens: (r.cacheReadTokens ?? 0) + (r.cacheWriteTokens ?? 0),
        reasoningTokens: r.reasoningTokens ?? 0,
      });
    }
  }

  const todayTotal = [...byKey.values()].reduce((s, m) => s + m.cost, 0);

  return [...byKey.values()]
    .map((m) => ({
      model: m.model,
      provider: m.provider,
      cost: m.cost,
      totalTokens: m.inputTokens + m.outputTokens + m.cacheTokens + m.reasoningTokens,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      cacheTokens: m.cacheTokens,
      reasoningTokens: m.reasoningTokens,
      percentageOfTotal: todayTotal > 0 ? (m.cost / todayTotal) * 100 : 0,
    }))
    .sort((a, b) => b.cost - a.cost || b.totalTokens - a.totalTokens);
}
