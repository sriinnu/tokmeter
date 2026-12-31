/**
 * Pure pricing normalization, flag/tier types, and user-override parsing helpers
 * extracted from `pricing.ts`.
 */

import type { ModelPricing } from "@sriinnu/kosha-discovery";
import { pricingForSchedule } from "@sriinnu/kosha-discovery/pricing-resolve";

/**
 * The rates a card charges at a moment. A card's own rates are the peak ones;
 * outside its peak windows its off-peak rates replace them. A cost with no
 * moment (a projection, a what-if) stays at the card's own rates.
 */
export function ratesAt(card: ModelPricing, timestampMs?: number): ModelPricing {
  return timestampMs === undefined ? card : pricingForSchedule(card, timestampMs);
}

/**
 * Which resolution tier produced a model's price. Reported alongside the
 * price (never used to compute cost) so the rates panel can say where a
 * number came from.
 */
export type PricingSourceTier =
  | "override"
  | "kosha-exact"
  | "kosha-fuzzy"
  /** The serving provider's own kosha entry (a model id ending "@provider"). */
  | "kosha-provider"
  | "manifest"
  | "seeded"
  | "unpriced";

/** Doubts kosha recorded about a price. */
export type PriceFlag = "held" | "disputed" | "single-source";

export const PRICE_FLAG_TAGS: ReadonlyArray<readonly [string, PriceFlag]> = [
  ["pricing_quarantined", "held"],
  ["pricing_sources_disagree", "disputed"],
  ["pricing_single_source", "single-source"],
];

export interface PricingSource {
  tier: PricingSourceTier;
  /** The registry id the price was taken from, when it differs from the
   *  requested id (fuzzy or normalized-manifest matches). */
  matchedId?: string;
}

/**
 * A model id can name who served it: "deepseek-v4.1-flash@ollama-cloud".
 * Tools that route one model through many providers (OpenCode and its forks)
 * record the provider beside the model, and the same model costs several
 * times more on one route than another. The suffix must look like a provider
 * id (a letter first), so a Vertex-style "claude-x@20250514" date isn't one.
 */
export function splitServedBy(modelId: string): { model: string; servedBy?: string } {
  const m = /^(.+)@([a-z][a-z0-9-]*)$/i.exec(modelId);
  return m ? { model: m[1]!, servedBy: m[2]!.toLowerCase() } : { model: modelId };
}

/** `model` as served by `servedBy`, in the form splitServedBy reads back. */
export function withServedBy(model: string, servedBy: string | undefined | null): string {
  return servedBy ? `${model}@${servedBy.toLowerCase()}` : model;
}

// Date suffixes used by various providers for versioned model IDs.
// Covers -20260402, -2026-04-02, -26-04-02, and -04-02. Providers are
// inconsistent (Claude uses -YYYYMMDD, Qwen proxies use -MM-DD, etc).
export const DATE_SUFFIX_RE = /-(?:\d{8}|\d{4}-\d{2}-\d{2}|\d{2}-\d{2}-\d{2}|\d{2}-\d{2})$/;
export const PREVIEW_SUFFIX_RE = /-(?:eap|preview|exp)(?:-\d{2,4})*$/;
const EFFORT_SUFFIXES = [
  "-tiered-minimal",
  "-tiered-low",
  "-tiered-medium",
  "-tiered-high",
  "-tiered-xhigh",
  "-minimal",
  "-low",
  "-medium",
  "-high",
  "-xhigh",
  "-thinking",
] as const;

/**
 * Strip one or more trailing reasoning/effort suffixes in strict O(n) time
 * (avoids polynomial regex backtracking on repeated "-low" runs).
 * Never strips distinct pricing tiers (-fast, -lite, -mini, -nano, -pro, -flash).
 */
export function stripEffortSuffix(id: string): string {
  let end = id.length;
  const lower = id.toLowerCase();
  let changed = true;
  while (changed && end > 0) {
    changed = false;
    for (const suffix of EFFORT_SUFFIXES) {
      if (end > suffix.length && lower.endsWith(suffix, end)) {
        end -= suffix.length;
        changed = true;
        break;
      }
    }
  }
  return end === id.length ? id : id.slice(0, end);
}

/** An id that names a free route: "beam-free", "kimi-k2-6:free". */
export const FREE_TAG_RE = /[-:]free$/i;

/**
 * Modes that produce no output tokens, so a row with an input rate and a $0
 * output rate is a whole price, not half of one (an embedding model has no
 * output to bill). Accepted on the exact id and the manifest's normalized-id
 * match, never by the fuzzy search: a loose match must never price a chat
 * model as an embedding model.
 */
export const INPUT_ONLY_MODES = new Set(["embedding", "rerank"]);

/**
 * Pick the usable pricing side from a kosha entry.
 *
 * `originPricing` is the direct-provider rate (truth from the canonical
 * source); `pricing` is the proxy/gateway's billed rate. We prefer origin
 * when it's actually populated, but **independently** fall through to
 * `pricing` when origin is a zero stub.
 */
export function pickUsablePricing(
  entry: {
    pricing?: ModelPricing | null;
    originPricing?: ModelPricing | null;
    mode?: string | null;
  },
  opts: { inputOnly?: boolean } = {}
): ModelPricing | null {
  const inputOnly = opts.inputOnly === true && INPUT_ONLY_MODES.has(entry.mode ?? "");
  const isUsable = (p: ModelPricing | null | undefined): p is ModelPricing =>
    !!p &&
    (p.inputPerMillion ?? 0) > 0 &&
    ((p.outputPerMillion ?? 0) > 0 || (inputOnly && (p.outputPerMillion ?? 0) === 0));
  if (isUsable(entry.originPricing)) return entry.originPricing;
  if (isUsable(entry.pricing)) return entry.pricing;
  return null;
}

/** Parsed user-config pricing overrides (`~/.tokmeter/pricing-overrides.json`). */
export interface UserOverrides {
  prices: Map<string, ModelPricing>;
  /** model id → the model id it is priced as */
  priceAs: Map<string, string>;
}

/** The pricing-overrides.json schema, validated; bad entries are skipped. */
export function parseUserOverrides(parsed: unknown): UserOverrides {
  const overrides = new Map<string, ModelPricing>();
  const priceAs = new Map<string, string>();
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { prices: overrides, priceAs };
  }
  for (const [id, pricing] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof id !== "string" || id.length === 0 || id.length > 256) continue;
    if (!pricing || typeof pricing !== "object") continue;
    const p = pricing as Record<string, unknown>;
    if (typeof p.as === "string") {
      const target = p.as.trim();
      if (target.length > 0 && target.length <= 256 && target !== id) priceAs.set(id, target);
      continue;
    }
    const isNum = (v: unknown): v is number =>
      typeof v === "number" && Number.isFinite(v) && v >= 0;
    if (!isNum(p.inputPerMillion) || !isNum(p.outputPerMillion)) continue;
    const out: ModelPricing = {
      inputPerMillion: p.inputPerMillion,
      outputPerMillion: p.outputPerMillion,
    };
    if (isNum(p.cacheReadPerMillion)) out.cacheReadPerMillion = p.cacheReadPerMillion;
    if (isNum(p.cacheWritePerMillion)) out.cacheWritePerMillion = p.cacheWritePerMillion;
    if (isNum(p.cacheWrite1hPerMillion)) out.cacheWrite1hPerMillion = p.cacheWrite1hPerMillion;
    if (isNum(p.reasoningInputPerMillion))
      out.reasoningInputPerMillion = p.reasoningInputPerMillion;
    if (isNum(p.reasoningOutputPerMillion))
      out.reasoningOutputPerMillion = p.reasoningOutputPerMillion;
    overrides.set(id, out);
  }
  return { prices: overrides, priceAs };
}
