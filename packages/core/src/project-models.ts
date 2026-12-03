/**
 * @sriinnu/tokmeter-core — Browser-safe per-project model mix & orchestration helpers.
 *
 * Groups multi-model and multi-harness project summaries cleanly across Web, CLI,
 * and MCP without collapsing single-harness multi-model sessions into a provider label.
 */

export type ModelFamily = "claude" | "gpt" | "gemini" | "deepseek" | "qwen" | "kimi" | "other";

export interface ProjectModelEntryLike {
  model: string;
  provider: string;
  cost: number;
  totalTokens: number;
}

export interface ProjectModelMixItem {
  model: string;
  family: ModelFamily;
  cost: number;
  totalTokens: number;
  costShare: number;
  tokenShare: number;
  providers: string[];
  isFree: boolean;
}

export interface ProjectModelMixSummary {
  items: ProjectModelMixItem[];
  byTokens: ProjectModelMixItem[];
  hasMultipleModels: boolean;
  hasVolumeSpendDivergence: boolean;
  leverageNote: string | null;
}

const ROUTE_SUFFIX_RE = /@[a-z][a-z0-9-]*$/i;
const FREE_MODEL_RE = /[-:]free(?:@[a-z][a-z0-9-]*)?$/i;

function isEmptySynthetic(
  entry: Pick<ProjectModelEntryLike, "model"> &
    Partial<Pick<ProjectModelEntryLike, "cost" | "totalTokens">>
): boolean {
  return entry.model === "<synthetic>" && (entry.cost ?? 0) === 0 && (entry.totalTokens ?? 0) === 0;
}

/**
 * Classify a model identifier into its primary model family for color coding
 * across web, CLI, and bar surfaces.
 */
export function classifyModelFamily(modelId: string): ModelFamily {
  const bare = modelId.trim().toLowerCase().replace(ROUTE_SUFFIX_RE, "");
  if (!bare) return "other";
  if (bare.includes("claude") || /^(opus|sonnet|haiku)(-|\b)/.test(bare)) return "claude";
  if (
    bare.includes("gpt") ||
    bare.includes("codex") ||
    /^o[134](-|$)/.test(bare) ||
    bare.startsWith("openai/")
  ) {
    return "gpt";
  }
  if (bare.includes("gemini")) return "gemini";
  if (bare.includes("deepseek")) return "deepseek";
  if (bare.includes("qwen")) return "qwen";
  if (bare.includes("kimi")) return "kimi";
  return "other";
}

/**
 * Deduplicate and rank models used inside a single project across harnesses,
 * preserving harness attribution and detecting Spend-vs-Volume divergence.
 */
export function summarizeProjectModels(project: {
  models: ReadonlyArray<ProjectModelEntryLike>;
  totalCost?: number;
  totalTokens?: number;
}): ProjectModelMixSummary {
  const byModel = new Map<
    string,
    {
      model: string;
      family: ModelFamily;
      cost: number;
      totalTokens: number;
      providerCosts: Map<string, number>;
    }
  >();

  for (const m of project.models) {
    if (isEmptySynthetic(m)) continue;
    if (m.cost <= 0 && m.totalTokens <= 0) continue;

    const cost = Number.isFinite(m.cost) ? m.cost : 0;
    const tokens = Number.isFinite(m.totalTokens) ? m.totalTokens : 0;
    let acc = byModel.get(m.model);
    if (!acc) {
      acc = {
        model: m.model,
        family: classifyModelFamily(m.model),
        cost: 0,
        totalTokens: 0,
        providerCosts: new Map(),
      };
      byModel.set(m.model, acc);
    }
    acc.cost += cost;
    acc.totalTokens += tokens;
    acc.providerCosts.set(m.provider, (acc.providerCosts.get(m.provider) ?? 0) + cost);
  }

  const rawItems = [...byModel.values()];
  const sumCost = rawItems.reduce((s, item) => s + item.cost, 0);
  const sumTokens = rawItems.reduce((s, item) => s + item.totalTokens, 0);

  const items: ProjectModelMixItem[] = rawItems.map((acc) => {
    const providers = [...acc.providerCosts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([p]) => p);
    return {
      model: acc.model,
      family: acc.family,
      cost: acc.cost,
      totalTokens: acc.totalTokens,
      costShare: sumCost > 0 ? acc.cost / sumCost : 0,
      tokenShare: sumTokens > 0 ? acc.totalTokens / sumTokens : 0,
      providers,
      isFree: acc.cost === 0 && acc.totalTokens > 0 && FREE_MODEL_RE.test(acc.model),
    };
  });

  items.sort(
    (a, b) => b.cost - a.cost || b.totalTokens - a.totalTokens || a.model.localeCompare(b.model)
  );

  const byTokens = items
    .slice()
    .sort(
      (a, b) => b.totalTokens - a.totalTokens || b.cost - a.cost || a.model.localeCompare(b.model)
    );

  const hasMultipleModels = items.length > 1;
  const hasVolumeSpendDivergence =
    hasMultipleModels &&
    items.some(
      (item) =>
        (item.cost === 0 && item.totalTokens > 0) ||
        Math.abs(item.tokenShare - item.costShare) >= 0.15
    );

  let leverageNote: string | null = null;
  if (hasVolumeSpendDivergence && byTokens[0]) {
    const top = byTokens[0];
    if (top.tokenShare - top.costShare >= 0.15) {
      const tokPct = Math.round(top.tokenShare * 100);
      const costPct = Math.round(top.costShare * 100);
      leverageNote = `${top.model} handled ${tokPct}% of tokens for ${costPct}% of spend`;
    }
  }

  return {
    items,
    byTokens,
    hasMultipleModels,
    hasVolumeSpendDivergence,
    leverageNote,
  };
}

/**
 * Case-insensitive substring check testing whether any model in a project matches `modelQuery`.
 */
export function projectMatchesModelFilter(
  project: {
    models: ReadonlyArray<
      Pick<ProjectModelEntryLike, "model"> &
        Partial<Pick<ProjectModelEntryLike, "cost" | "totalTokens">>
    >;
  },
  modelQuery?: string
): boolean {
  const needle = modelQuery?.trim().toLowerCase() ?? "";
  if (!needle) return true;
  return project.models.some((m) => !isEmptySynthetic(m) && m.model.toLowerCase().includes(needle));
}

/**
 * Sum the cost and tokens inside `project.models` belonging to entries matching `modelQuery`,
 * skipping empty `<synthetic>` rows and deduplicating cross-provider entries by model id.
 */
export function computeMatchedModelTotals(
  project: {
    models: ReadonlyArray<{
      model: string;
      cost: number;
      totalTokens: number;
      provider?: string;
    }>;
  },
  modelQuery: string
): {
  cost: number;
  totalTokens: number;
  models: Array<{ model: string; cost: number; totalTokens: number; providers?: string[] }>;
} {
  const needle = modelQuery.trim().toLowerCase();
  const byModel = new Map<
    string,
    { model: string; cost: number; totalTokens: number; providerCosts: Map<string, number> }
  >();
  let cost = 0;
  let totalTokens = 0;

  for (const m of project.models) {
    if (isEmptySynthetic(m)) continue;
    if (needle && !m.model.toLowerCase().includes(needle)) continue;
    const rowCost = Number.isFinite(m.cost) ? m.cost : 0;
    const rowTokens = Number.isFinite(m.totalTokens) ? m.totalTokens : 0;
    cost += rowCost;
    totalTokens += rowTokens;

    let acc = byModel.get(m.model);
    if (!acc) {
      acc = {
        model: m.model,
        cost: 0,
        totalTokens: 0,
        providerCosts: new Map(),
      };
      byModel.set(m.model, acc);
    }
    acc.cost += rowCost;
    acc.totalTokens += rowTokens;
    if (m.provider) {
      acc.providerCosts.set(m.provider, (acc.providerCosts.get(m.provider) ?? 0) + rowCost);
    }
  }

  const models = [...byModel.values()]
    .map((acc) => {
      const providers = [...acc.providerCosts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([p]) => p);
      return {
        model: acc.model,
        cost: acc.cost,
        totalTokens: acc.totalTokens,
        ...(providers.length > 0 ? { providers } : {}),
      };
    })
    .sort((a, b) => b.cost - a.cost || b.totalTokens - a.totalTokens);

  return { cost, totalTokens, models };
}

/**
 * Render a compact comma-separated summary of the top models active in a project.
 */
export function formatTopProjectModels(
  project: { models: ReadonlyArray<ProjectModelEntryLike> },
  maxShown = 3
): string {
  const { items } = summarizeProjectModels(project);
  if (items.length === 0) return "—";
  const shown = items.slice(0, maxShown).map((i) => i.model);
  const overflow = items.length - shown.length;
  return overflow > 0 ? `${shown.join(", ")} +${overflow}` : shown.join(", ");
}
