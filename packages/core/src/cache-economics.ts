import { resolvePricing } from "@sriinnu/kosha-discovery/pricing-resolve";
import type { DayPrice } from "./day-prices.js";
import { costFromCard } from "./pricing.js";
import type { TokenRecord } from "./types.js";

export interface CacheEconomics {
  /** Net API-rate difference, including write premiums. Negative is possible. */
  netUsd: number | null;
  pricedTokens: number;
  cacheTokens: number;
}

// Compare the same request at the same time and context band. Without the
// actual cache rates (or without per-request inputs), don't invent a discount.
export function cacheEconomics(
  records: readonly TokenRecord[],
  price: (r: TokenRecord) => DayPrice | undefined
): CacheEconomics {
  let net = 0,
    pricedTokens = 0,
    cacheTokens = 0;
  for (const r of records) {
    const cached = r.cacheReadTokens + r.cacheWriteTokens;
    if (!cached) continue;
    cacheTokens += cached;
    if (r.costEligible === false) continue;
    const saved = price(r);
    if (!saved || saved.source === "implied" || saved.source === "unpriced" || saved.estimated)
      continue;
    const card = saved.card;
    const promptTokens = r.inputTokens + cached;
    const rates = resolvePricing(card, { at: r.timestamp, promptTokens });
    const long = r.cacheWrite1hTokens ?? 0;
    if (
      (r.cacheReadTokens && rates.cacheReadPerMillion == null) ||
      (long && rates.cacheWrite1hPerMillion == null) ||
      (r.cacheWriteTokens > long && rates.cacheWritePerMillion == null)
    )
      continue;
    const uncached = costFromCard(r.model, card, promptTokens, 0, 0, 0, 0, 0, r.timestamp);
    const actual = costFromCard(
      r.model,
      card,
      r.inputTokens,
      0,
      r.cacheReadTokens,
      r.cacheWriteTokens,
      0,
      long,
      r.timestamp
    );
    net += uncached - actual;
    pricedTokens += cached;
  }
  return { netUsd: pricedTokens ? net : null, pricedTokens, cacheTokens };
}
export function cacheActivity(reads: number, writes: number, measured: boolean) {
  if (!reads && !writes) return measured ? "No reads or writes" : "No cache telemetry";
  if (!reads) return "Writes only";
  if (!writes) return "Reads only";
  return writes > reads ? "More writes than reads" : "Reads at least as high as writes";
}
