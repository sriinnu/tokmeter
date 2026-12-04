/**
 * Canonical subagent share calculation shared across Core, MCP, CLI, TUI, and Web.
 *
 * Keeps priced, unpriced, and mixed (priced main + unpriced subagent swarm)
 * rollups honest so unpriced subagent token volume never collapses to "0%" when
 * main turns happen to be priced.
 */

export type SubagentShareBasis = "cost" | "tokens";

export interface SubagentShareInput {
  totalCost: number;
  totalTokens: number;
  subagentCost?: number;
  subagentTokens?: number;
  subagentRecords?: number;
  /**
   * True when the aggregate contains billable records with unpriced ($0) models.
   * In mixed priced + unpriced sets, cost ratios severely distort or zero out
   * subagent share, so token share is used instead.
   */
  hasUnpricedBillable?: boolean;
}

export interface SubagentShareResult {
  /** Normalized ratio in [0, 1]. */
  share: number;
  basis: SubagentShareBasis;
  cost: number;
  tokens: number;
  records: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function computeSubagentShare(input: SubagentShareInput): SubagentShareResult | null {
  const cost = Math.max(0, input.subagentCost ?? 0);
  const tokens = Math.max(0, input.subagentTokens ?? 0);
  const records = Math.max(0, input.subagentRecords ?? 0);

  if (records <= 0 && tokens <= 0 && cost <= 0) return null;

  const hasCost = input.totalCost > 0.0001 && cost > 0;
  const hasTokens = input.totalTokens > 0 && tokens > 0;

  if (!input.hasUnpricedBillable && hasCost) {
    return {
      share: clamp01(cost / input.totalCost),
      basis: "cost",
      cost,
      tokens,
      records,
    };
  }
  if (hasTokens) {
    return {
      share: clamp01(tokens / input.totalTokens),
      basis: "tokens",
      cost,
      tokens,
      records,
    };
  }
  if (hasCost) {
    return {
      share: clamp01(cost / input.totalCost),
      basis: "cost",
      cost,
      tokens,
      records,
    };
  }
  return null;
}
