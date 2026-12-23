/**
 * @sriinnu/tokmeter-core — Cost enrichment for parsed records.
 *
 * Walks an array of TokenRecords with `cost === 0` and asks the pricing
 * service to fill them in. Records whose model has no entry in kosha stay
 * at $0 — the calling code treats that as a "silent $0" signal and tracks
 * it in {@link UnpricedTracker} for the kosha wishlist + amber-pill UI.
 *
 * The opaque-models set ({@link OPAQUE_MODELS}) carves out provider-side
 * routers that intentionally hide the underlying billed model — these stay
 * at $0 without polluting the unpriced signal.
 */

import { priceWithCard } from "./day-prices.js";
import type { PriceCard, PricingService } from "./pricing.js";
import type { ScanWarning, TokenRecord } from "./types.js";

/**
 * Models whose provider intentionally hides the underlying routed model, so
 * we can't price them even with a fresh kosha. Treat these as known-opaque:
 * cost still resolves to $0 and is marked not exposed (we honestly don't
 * know, so the surfaces show "—"), but suppress the unpriced-leak signal —
 * otherwise the bar's amber pill cries wolf on every scan and the kosha
 * wishlist begs for an entry that will never exist. A user who decides what
 * the model most likely is can price it with an `{ "as": … }` override.
 *
 * Codex CLI's auto-review pipeline ("codex-auto-review") is the canonical
 * case: codex writes this literal string into rollout JSONL when OpenAI's
 * batched code-review router picks a model. The real model never surfaces
 * to the client. Add new entries here only when the same condition holds —
 * provider explicitly opaque, not just "kosha doesn't have it yet."
 */
export const OPAQUE_MODELS: ReadonlySet<string> = new Set(["codex-auto-review"]);

export function isOpaqueModel(model: string): boolean {
  return OPAQUE_MODELS.has(model);
}

export interface UnpricedTracker {
  models: Set<string>;
  records: number;
}

export function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Clear the cost of records so enrichCosts re-derives it from current prices.
 *
 * Skips tool-reported ("direct") costs: enrichCosts never re-derives those,
 * so zeroing one would silently turn a real figure (Cursor CSV, Roo, Kilo,
 * OpenClaw, Claude Code costUSD) into $0 on every reprice.
 */
export function resetCalculatedCosts(records: TokenRecord[]): void {
  for (const r of records) {
    if (r.usage?.cost !== "direct") r.cost = 0;
  }
}

/**
 * Enrich records that lack a cost with pricing data from kosha-discovery.
 *
 * Only processes records where `cost === 0`. Each record's cost is
 * calculated based on its model's per-million-token pricing for all
 * five token types: input, output, cache read, cache write, reasoning.
 *
 * Records whose model has no pricing entry will remain at cost 0.
 * Consumers should treat `cost === 0 && (inputTokens + outputTokens) > 0`
 * as a signal that pricing data was unavailable.
 */
export async function enrichCosts(
  records: TokenRecord[],
  pricing: PricingService,
  warningScope: "history" | "today",
  warnings: ScanWarning[],
  unpricedTracker?: UnpricedTracker,
  /**
   * A stored card to bill a record with instead of today's kosha rate — set
   * when rebuilding sealed days, which keep the prices they sealed at.
   */
  cardFor?: (r: TokenRecord) => PriceCard | undefined
): Promise<number> {
  const warnedModels = new Set<string>();
  let enriched = 0;
  const costPromises = records.map(async (r) => {
    // An explicit tool-reported $0 is still a fact. Do not replace it with
    // an API-rate estimate or relabel it as missing pricing.
    if (r.usage?.cost === "direct") return;
    // Cached calculated costs can belong to a newer price list than the seal.
    const card = cardFor?.(r);
    if (r.cost > 0 && !card) return;
    if (r.costEligible === false) {
      // Not a missing-pricing-data case (kosha may well have real rates for
      // this model) — an explicit per-record decision not to guess a cost
      // from token counts we don't trust the tier split of. Leave cost at 0
      // without touching the unpricedTracker, which exists for the DIFFERENT
      // problem of "kosha doesn't have this model yet."
      if (r.usage && r.usage.cost !== "not_exposed") {
        r.usage.cost = "not_exposed";
        enriched++;
      }
      return;
    }
    if (card) {
      const prevCost = r.cost;
      const prevUsageCost = r.usage?.cost;
      priceWithCard(r, card);
      if (r.cost !== prevCost || r.usage?.cost !== prevUsageCost) enriched++;
      return;
    }
    try {
      const prevCost = r.cost;
      const prevUsageCost = r.usage?.cost;
      r.cost = await pricing.calculateCost(
        r.model,
        r.inputTokens,
        r.outputTokens,
        r.cacheReadTokens,
        r.cacheWriteTokens,
        r.reasoningTokens,
        r.cacheWrite1hTokens ?? 0,
        r.timestamp
      );
      const billable = hasBillableTokens(r);
      // A free model's $0 is its price, so it is neither hidden nor unpriced.
      const pricingUnavailable =
        r.cost === 0 &&
        billable &&
        !pricing.hasUserOverride(r.model) &&
        !pricing.isPricedFree(r.model);
      // An opaque model's $0 is "price hidden", not a price: mark it so the
      // surfaces show "—" rather than a $0.00 that reads as free. It still
      // stays out of the unpriced tracker below; nothing will ever price it
      // unless the user names a model for it (`{ "as": … }` override).
      if (r.usage) {
        r.usage.cost = pricingUnavailable ? "not_exposed" : "calculated";
      }
      if (r.cost !== prevCost || r.usage?.cost !== prevUsageCost) enriched++;
      // Silent $0: pricing returned null, calculateCost returned 0, but the
      // record has real token usage. Track so the UI can surface it instead
      // of letting it disappear into the totals. Skip the track when the
      // user has an explicit override for this model — a $0 entry there
      // means "intentionally free" (internal/local/negotiated deployment),
      // not a lookup miss, and we'd otherwise flood the amber pill with
      // every internal model the user has configured.
      if (unpricedTracker && pricingUnavailable && !isOpaqueModel(r.model)) {
        unpricedTracker.models.add(r.model);
        unpricedTracker.records += 1;
      }
    } catch (error) {
      if (r.usage && r.usage.cost !== "not_exposed") {
        r.usage.cost = "not_exposed";
        enriched++;
      }
      if (!warnedModels.has(r.model)) {
        warnedModels.add(r.model);
        warnings.push({
          scope: warningScope,
          message: `Pricing lookup failed for ${r.model} — leaving cost at $0 (${toErrorMessage(error)}).`,
        });
      }
      if (unpricedTracker && !isOpaqueModel(r.model)) {
        unpricedTracker.models.add(r.model);
        unpricedTracker.records += 1;
      }
    }
  });
  await Promise.all(costPromises);
  return enriched;
}

export function hasBillableTokens(r: TokenRecord): boolean {
  return (
    r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens + r.reasoningTokens > 0
  );
}

/** True when a $0 record looks genuinely unpriced (not free, skipped, direct, or opaque). */
export function isUnpricedRecordCandidate(r: TokenRecord): boolean {
  return (
    r.cost === 0 &&
    r.costEligible !== false &&
    r.usage?.cost !== "direct" &&
    r.usage?.cost !== "skipped" &&
    hasBillableTokens(r) &&
    !isOpaqueModel(r.model)
  );
}

/** Collect unpriced today records whose missing price was not hidden/skipped/free. */
export function collectUnpricedRecords(
  records: TokenRecord[],
  pricing: PricingService
): UnpricedTracker {
  const tracker: UnpricedTracker = { models: new Set<string>(), records: 0 };
  for (const r of records) {
    if (
      isUnpricedRecordCandidate(r) &&
      !pricing.hasUserOverride(r.model) &&
      !pricing.isPricedFree(r.model)
    ) {
      tracker.models.add(r.model);
      tracker.records += 1;
    }
  }
  return tracker;
}

export function markPricingSkipped(records: TokenRecord[]): void {
  for (const record of records) {
    if (record.usage?.cost === "calculated" && record.cost === 0) {
      record.usage.cost = "skipped";
    }
  }
}
