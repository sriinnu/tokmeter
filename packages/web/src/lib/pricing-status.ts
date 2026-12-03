const FREE_MODEL_RE = /[-:]free(?:@[a-z][a-z0-9-]*)?$/i;

export type CostStatus = "priced" | "free" | "unpriced" | "zero";

/** Whether a model ID carries an explicit free-tier route/suffix (e.g. `:free` or `-free`). */
export function isFreeModelId(model: string): boolean {
  return FREE_MODEL_RE.test(model.trim());
}

/**
 * Classify a model's cost status uniformly across tables, cards, and mix pills:
 * - `"priced"` when cost > 0
 * - `"zero"` when cost <= 0 and totalTokens <= 0
 * - `"unpriced"` when tokens > 0, cost === 0, and either in `unpricedModelsSet` or not explicitly `:free`/`-free`
 * - `"free"` when tokens > 0, cost === 0, not in `unpricedModelsSet`, and matches free-tier suffix
 */
export function classifyCostStatus(
  model: string,
  cost: number,
  totalTokens: number,
  unpricedModelsSet?: ReadonlySet<string>
): CostStatus {
  if (cost > 0) return "priced";
  if (totalTokens <= 0) return "zero";
  if (unpricedModelsSet?.has(model)) return "unpriced";
  if (isFreeModelId(model)) return "free";
  return "unpriced";
}
