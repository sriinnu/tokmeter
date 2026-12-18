/**
 * @sriinnu/tokmeter-core — Cross-tool token-shape projection.
 *
 * Projects today's exact token shape against the user's top lifetime
 * models. Surfaces "if all of today's tokens had run on model X instead,
 * you'd have spent $Y" — the kind of comparison nobody else ships because
 * most trackers don't have a unified pricing oracle.
 *
 * Universal-first: no hardcoded model list; the projection uses the user's
 * actual top lineup, so the alternatives reflect what they'd realistically pick.
 *
 * Known gap: this reads `today.outputTokens` from `DailyAggregate`, which
 * sums every record's outputTokens unconditionally — including records
 * marked `costEligible: false` (e.g. codex-desktop's SQLite-sourced lump
 * total, which isn't real output tokens at all, just the only bucket that
 * total could honestly go in). A proper fix needs a separate "cost-eligible
 * tokens" sub-total threaded through DailyAggregate, with backward-
 * compatibility handling for already-sealed days that predate the field —
 * out of scope for now. Today's PRIMARY cost/token totals are unaffected
 * (costEligible already keeps this class of record out of enrichCosts
 * entirely); only this secondary "what-if" projection can be nudged by it.
 */

import type { DailyAggregate } from "./aggregates.js";
import { flatCard } from "./day-prices.js";
import { costFromCard, type PriceCard, type PricingService } from "./pricing.js";
import type { ModelSummary, ProviderId, TokenRecord } from "./types.js";

export interface CrossToolComparison {
  todayActualCost: number;
  todayTokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    /** 1h-TTL share of cacheWrite — a subset of it, not an extra bucket. */
    cacheWrite1h: number;
    reasoning: number;
  };
  projections: Array<{
    model: string;
    provider: ProviderId;
    projectedCost: number;
  }>;
}

type Alternative = Pick<ModelSummary, "model" | "provider">;

function hasTiers(card: PriceCard | null) {
  return Boolean(card?.bands?.length || card?.longContextThresholdTokens);
}

/** Project at peak rates. A sum of prompts cannot select a context tier. */
export async function projectModelCosts(
  pricing: PricingService,
  models: readonly Alternative[],
  totals: CrossToolComparison["todayTokens"],
  getRequests: () => readonly TokenRecord[] | undefined
): Promise<CrossToolComparison["projections"]> {
  const cards = await Promise.all(models.map((m) => pricing.getPricing(m.model)));
  const requests = cards.some(hasTiers) ? getRequests() : undefined;
  return models.map(({ model, provider }, i) => {
    const card = cards[i];
    if (!card) return { model, provider, projectedCost: 0 };
    let projectedCost = 0;
    if (requests && hasTiers(card)) {
      for (const r of requests) {
        projectedCost += costFromCard(
          model,
          card,
          r.inputTokens,
          r.outputTokens,
          r.cacheReadTokens,
          r.cacheWriteTokens,
          r.reasoningTokens,
          r.cacheWrite1hTokens
        );
      }
    } else {
      projectedCost = costFromCard(
        model,
        hasTiers(card) ? flatCard(card) : card,
        totals.input,
        totals.output,
        totals.cacheRead,
        totals.cacheWrite,
        totals.reasoning,
        totals.cacheWrite1h
      );
    }
    return { model, provider, projectedCost };
  });
}

export async function computeCrossToolComparison(
  pricing: PricingService,
  today: DailyAggregate | null,
  topModels: readonly Alternative[],
  recent?: readonly TokenRecord[]
): Promise<CrossToolComparison> {
  const totals = {
    input: today?.inputTokens ?? 0,
    output: today?.outputTokens ?? 0,
    cacheRead: today?.cacheReadTokens ?? 0,
    cacheWrite: today?.cacheWriteTokens ?? 0,
    cacheWrite1h: today?.cacheWrite1hTokens ?? 0,
    reasoning: today?.reasoningTokens ?? 0,
  };
  const projections = await projectModelCosts(pricing, topModels, totals, () => {
    if (!today || !recent) return;
    const records = recent.filter(
      (r) => r.timestamp >= today.firstUsed && r.timestamp <= today.lastUsed
    );
    return records.length === today.recordCount ? records : undefined;
  });
  projections.sort((a, b) => a.projectedCost - b.projectedCost);
  return {
    todayActualCost: today?.cost ?? 0,
    todayTokens: totals,
    projections,
  };
}
