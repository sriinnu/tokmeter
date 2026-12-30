/**
 * @sriinnu/tokmeter-core — Pricing bridge using @sriinnu/kosha-discovery.
 *
 * Resolves model pricing across 20+ AI providers. Resolution order:
 *
 *  1. In-memory cache
 *  2. User overrides (~/.tokmeter/pricing-overrides.json) — highest priority
 *     after the cache. Lets users encode private/enterprise/custom rates that
 *     no public catalog will ever know about.
 *  3. kosha direct — `registry.model(id)` resolves canonical IDs.
 *     Uses `originPricing` (direct-provider rate) when available, else `pricing`.
 *  4. kosha fuzzy — searches all discovered models with an exact-first scorer.
 *     Covers the long tail of providers automatically.
 *  5. registry.json manifest — direct read of the kosha export when the
 *     runtime state is missing models that the manifest knows about
 *     (drift between per-provider caches and the manifest export).
 *  6. null — no pricing available
 *
 * User-overrides JSON schema (~/.tokmeter/pricing-overrides.json):
 *
 *   {
 *     "claude-opus-4-7": { "inputPerMillion": 4, "outputPerMillion": 20 },
 *     "my-internal-deployment": {
 *       "inputPerMillion": 0,
 *       "outputPerMillion": 0,
 *       "cacheReadPerMillion": 0
 *     }
 *   }
 *
 * A value can instead name another model to be priced as, at that model's
 * live rate: `{ "codex-auto-review": { "as": "gpt-5.6-luna" } }`. For models
 * whose provider hides the model behind them (see OPAQUE_MODELS), this is how
 * a user who has decided what it most likely is turns "price hidden" into an
 * estimate. One hop only: the target is looked up as itself, never through
 * another `as`.
 *
 * Keys are exact model ids. Price values are partial ModelPricing objects
 * (input/output required; cache + reasoning fields optional, plus
 * `cacheWrite1hPerMillion` for 1-hour-TTL cache writes). Missing cache
 * reads default to 10% of input and reasoning to the output rate; cache
 * writes default to 0; a missing 1h write rate defaults to 2× input for
 * Claude models (Anthropic's rule) and to the 5m write rate otherwise.
 * Explicit zero rates are respected.
 *
 * Why kosha is the single source of truth (otherwise):
 *
 * Earlier versions of this file kept a hardcoded `STATIC_PRICING` table on top
 * of kosha. The original rationale was that some OpenRouter *proxy* prices
 * diverged from direct-API rates, and we wanted the direct rates. Since
 * kosha-discovery now sources its keyless catalog from models.dev (primary)
 * and LiteLLM (filler) — both of which publish *direct API* rates — that
 * rationale is gone. Worse, the static table started silently overriding
 * kosha with stale prices (e.g. Claude Opus 4.x was repriced from $15/$75
 * to $5/$25, but the static rows still said $15/$75 and prefix-matched
 * `claude-opus-4-7` to that stale row).
 *
 * One source of truth = no drift. kosha refreshes systematically; tokmeter
 * follows. User overrides are the only sanctioned escape hatch.
 */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readFileSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ModelPricing } from "@sriinnu/kosha-discovery";
import {
  pricingForSchedule,
  resolvePricing,
  syncWriteMirrors,
} from "@sriinnu/kosha-discovery/pricing-resolve";
import { contextPricing, isValidRate, roundRate } from "./context-pricing.js";

// ─── Types ──────────────────────────────────────────────────────────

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

const PRICE_FLAG_TAGS: ReadonlyArray<readonly [string, PriceFlag]> = [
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
const DATE_SUFFIX_RE = /-(?:\d{8}|\d{4}-\d{2}-\d{2}|\d{2}-\d{2}-\d{2}|\d{2}-\d{2})$/;
const PREVIEW_SUFFIX_RE = /-(?:eap|preview|exp)(?:-\d{2,4})*$/;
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
const FREE_TAG_RE = /[-:]free$/i;

/** Expected `schemaVersion` of ~/.kosha/registry.json. Bump when reading
 *  the manifest fallback would break (renamed fields, removed pricing block). */
const KOSHA_SCHEMA_VERSION = 1;

/**
 * Pick the usable pricing side from a kosha entry.
 *
 * `originPricing` is the direct-provider rate (truth from the canonical
 * source); `pricing` is the proxy/gateway's billed rate. We prefer origin
 * when it's actually populated, but **independently** fall through to
 * `pricing` when origin is a zero stub.
 *
 * The previous `originPricing ?? pricing` short-circuited on origin being
 * defined, so a row with `originPricing = {input:0, output:0}` and
 * `pricing = {input:5, output:15}` returned the zero stub — silently $0 for
 * proxied routes whose direct API exposed only an identity stub. Same class
 * of bug fixed in kosha-discovery 1.0.0 (`hasUsablePricing` predicate).
 */
function pickUsablePricing(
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

/**
 * Modes that produce no output tokens, so a row with an input rate and a $0
 * output rate is a whole price, not half of one (an embedding model has no
 * output to bill). Accepted on the exact id and the manifest's normalized-id
 * match, never by the fuzzy search: a loose match must never price a chat
 * model as an embedding model.
 */
const INPUT_ONLY_MODES = new Set(["embedding", "rerank"]);

// ─── PricingService ──────────────────────────────────────────────────

/**
 * Freshness signal for the kosha pricing registry.
 *
 * Kosha writes two things on discovery:
 *   1. `~/.kosha/registry.json` — the canonical manifest, rewritten only when
 *      the aggregated snapshot actually changes content
 *   2. `~/.kosha/cache/provider_*.json` — per-provider caches, always rewritten
 *      on discovery runs even if content is unchanged
 *
 * We take the max of the manifest mtime and the cache directory mtime so a
 * refresh (via `kosha-update` or the `kosha` CLI) always bumps the signal,
 * even when the manifest itself happens to be byte-identical.
 */
export function getKoshaRegistryMtime(homeDir: string = homedir()): number {
  let maxMtime = 0;
  try {
    const manifest = statSync(join(homeDir, ".kosha", "registry.json")).mtimeMs;
    if (manifest > maxMtime) maxMtime = manifest;
  } catch {}
  try {
    const cacheDir = statSync(join(homeDir, ".kosha", "cache")).mtimeMs;
    if (cacheDir > maxMtime) maxMtime = cacheDir;
  } catch {}
  return maxMtime;
}

/** Tokmeter promises it sends no credentials, so kosha only ever gets public data. */
function koshaConfig(cacheDir?: string): { keyless: true; cacheDir?: string } {
  return cacheDir ? { keyless: true, cacheDir } : { keyless: true };
}

/**
 * Force kosha-discovery to rerun discovery against upstream providers and
 * overwrite `~/.kosha/registry.json` with the latest model + pricing data.
 *
 * Tokmeter's scan cache will notice the mtime bump on the next scan and
 * reprice today's records automatically.
 */
export async function refreshKoshaRegistry(cacheDir?: string): Promise<void> {
  const { createKosha } = await import("@sriinnu/kosha-discovery");
  const registry = (await createKosha(koshaConfig(cacheDir))) as unknown as {
    refresh: (providerId?: string) => Promise<void>;
  };
  await registry.refresh();
}

/** Default freshness window — beyond this we lazily kick off a background refresh. */
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
/**
 * After an attempt, wait this long before the next. The daemon calls this on
 * every 12s tick, and a refresh that fails (offline, kosha down) leaves the
 * registry stale, so without a floor it would retry over the network every
 * tick.
 */
const RETRY_AFTER_MS = 60 * 60 * 1000;

/**
 * Fire-and-forget background refresh if the kosha registry is older than
 * `staleAfterMs`. The current call returns immediately — the refresh runs
 * asynchronously and the *next* scan benefits from the new data via the
 * mtime bump.
 *
 * Idempotent across concurrent callers: a single in-flight promise is
 * shared so multiple `maybeBackgroundRefresh()` calls within the same
 * process collapse into one network refresh.
 *
 * Safe to call on every scan — does nothing when the registry is fresh.
 */
let backgroundRefreshInFlight: Promise<void> | null = null;
let lastRefreshAttemptAt = 0;
export function maybeBackgroundRefresh(
  options: { staleAfterMs?: number; cacheDir?: string; homeDir?: string; now?: number } = {}
): void {
  const staleAfter = options.staleAfterMs ?? STALE_AFTER_MS;
  const now = options.now ?? Date.now();
  const mtime = getKoshaRegistryMtime(options.homeDir);
  if (mtime > 0 && now - mtime < staleAfter) return; // fresh
  if (backgroundRefreshInFlight) return; // already refreshing
  if (lastRefreshAttemptAt > 0 && now - lastRefreshAttemptAt < RETRY_AFTER_MS) return;
  lastRefreshAttemptAt = now;
  const cacheDir =
    options.cacheDir ?? (options.homeDir ? join(options.homeDir, ".kosha", "cache") : undefined);
  backgroundRefreshInFlight = refreshKoshaRegistry(cacheDir)
    .catch(() => {
      // Background refresh failures are non-fatal — the next scan still works
      // off whatever cache we have, and a manual `tokmeter update` can retry.
    })
    .finally(() => {
      backgroundRefreshInFlight = null;
    });
}

/** Path to the user-config pricing override file. */
function userOverridesPath(homeDir: string = homedir()): string {
  return join(homeDir, ".tokmeter", "pricing-overrides.json");
}

/**
 * Whether today's already-priced records must be repriced: the kosha
 * registry was refreshed, or the pricing-overrides file was added, edited or
 * removed, since today's costs were computed. Today only — callers never
 * apply this to sealed days, which stay frozen at the prices they had.
 */
export function todayPricingStale(
  current: { registryMtime: number; overridesMtime: number },
  priced: { registryMtime: number; overridesMtime: number }
): boolean {
  const koshaChanged = current.registryMtime > 0 && current.registryMtime !== priced.registryMtime;
  return koshaChanged || current.overridesMtime !== priced.overridesMtime;
}

/** mtime of the user-overrides file (0 if absent). */
function userOverridesMtime(homeDir: string = homedir()): number {
  try {
    return statSync(userOverridesPath(homeDir)).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Read user-config pricing overrides if the file exists. Returns an empty map
 * on any error (missing file, malformed JSON, etc.) so a broken override file
 * never breaks pricing resolution.
 */
export interface UserOverrides {
  prices: Map<string, ModelPricing>;
  /** model id → the model id it is priced as */
  priceAs: Map<string, string>;
}

function loadUserOverrides(homeDir: string = homedir()): UserOverrides {
  try {
    return parseUserOverrides(JSON.parse(readFileSync(userOverridesPath(homeDir), "utf-8")));
  } catch {
    // missing or malformed — quietly fall through with empty maps
    return { prices: new Map(), priceAs: new Map() };
  }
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

/** Cached pricing lookup: modelId → ModelPricing or null. */
export class PricingService {
  private cache = new Map<string, ModelPricing | null>();
  /** Resolution tier per cached model id. Kept in step with `cache`. */
  private sources = new Map<string, PricingSource>();
  private userOverrides = new Map<string, ModelPricing>();
  private userPriceAs = new Map<string, string>();
  private userOverridesMtime = 0;
  private registry: any = null;
  private initialized = false;
  private initInFlight: Promise<void> | null = null;
  private cacheDir?: string;
  private configuredHomeDir?: string;
  private registryMtime = 0;

  /** True if kosha-discovery failed to load (e.g. not installed). */
  public pricingUnavailable = false;

  constructor(cacheDir?: string, homeDir?: string) {
    this.cacheDir = cacheDir;
    this.configuredHomeDir = homeDir;
  }

  private effectiveHomeDir(): string {
    return this.configuredHomeDir ?? homedir();
  }

  getCacheDir(): string | undefined {
    return (
      this.cacheDir ??
      (this.configuredHomeDir ? join(this.configuredHomeDir, ".kosha", "cache") : undefined)
    );
  }

  /**
   * mtime of ~/.kosha/registry.json observed at the last successful init.
   * Consumers (e.g. the record cache and statusline) use this to decide
   * whether previously-priced records need to be repriced.
   */
  getRegistryMtime(): number {
    return this.registryMtime;
  }

  /**
   * mtime of ~/.tokmeter/pricing-overrides.json observed at the last init
   * (0 when there is no overrides file). An override edit reprices today
   * just like a kosha refresh; sealed days stay frozen.
   */
  getOverridesMtime(): number {
    return this.userOverridesMtime;
  }

  /**
   * Initialize the kosha-discovery registry. Safe to call repeatedly — if the
   * registry file has been updated since the last init, the in-memory lookup
   * cache is cleared so the next `getPricing()` call returns fresh rates.
   */
  async init(): Promise<void> {
    while (this.initInFlight) {
      await this.initInFlight;
    }
    const homeDir = this.effectiveHomeDir();
    const currentMtime = getKoshaRegistryMtime(homeDir);
    const overridesMtime = userOverridesMtime(homeDir);
    if (
      this.initialized &&
      currentMtime === this.registryMtime &&
      overridesMtime === this.userOverridesMtime
    ) {
      return;
    }
    const run = this.runInit(homeDir, currentMtime, overridesMtime);
    this.initInFlight = run;
    try {
      await run;
    } finally {
      if (this.initInFlight === run) this.initInFlight = null;
    }
  }

  private async runInit(
    homeDir: string,
    currentMtime: number,
    overridesMtime: number
  ): Promise<void> {
    let nextRegistry: any = null;
    let nextUnavailable = false;
    try {
      const { createKosha } = await import("@sriinnu/kosha-discovery");
      nextRegistry = await createKosha(koshaConfig(this.getCacheDir()));
    } catch {
      nextRegistry = null;
      nextUnavailable = true;
    }
    const loaded = loadUserOverrides(homeDir);
    const postInitMtime = getKoshaRegistryMtime(homeDir);
    this.registry = nextRegistry;
    this.pricingUnavailable = nextUnavailable;
    this.userOverrides = loaded.prices;
    this.userPriceAs = loaded.priceAs;
    this.userOverridesMtime = overridesMtime;
    this.registryMtime = Math.max(currentMtime, postInitMtime);
    this.initialized = true;
    // Purge non-seeded lookups AFTER the registry/override swap so a
    // concurrent getPricing() cannot re-populate stale or uninitialized rates
    // mid-await; keep test-seeded entries intact.
    for (const [modelId, source] of [...this.sources.entries()]) {
      if (source.tier === "seeded") continue;
      this.cache.delete(modelId);
      this.sources.delete(modelId);
    }
    for (const modelId of [...this.cache.keys()]) {
      if (this.sources.get(modelId)?.tier !== "seeded") {
        this.cache.delete(modelId);
      }
    }
  }

  /**
   * Seed the in-memory pricing cache for a specific model. Test seam used to
   * keep `calculateCost` regression tests hermetic without reaching into
   * private state. Production callers should not need this — kosha is the
   * source of truth.
   */
  /** Test seam for a `{ "as": target }` override, like {@link seedPricing}. */
  seedPriceAs(modelId: string, target: string): void {
    this.userPriceAs.set(modelId, target);
    this.cache.delete(modelId);
  }

  seedPricing(modelId: string, pricing: ModelPricing): void {
    this.cache.set(modelId, this.roundPricing(pricing));
    this.sources.set(modelId, { tier: "seeded" });
  }

  /**
   * True if the user has an explicit override for this model in
   * ~/.tokmeter/pricing-overrides.json. Used by the unpriced-records detector
   * to skip records whose $0 cost is intentional (internal/free deployments)
   * rather than a silent pricing miss.
   */
  hasUserOverride(modelId: string): boolean {
    return this.userOverrides.has(modelId);
  }

  /**
   * True when the last lookup of `modelId` found a real $0 price: a free
   * route ("beam-free@opencode", see lookupServedBy) or a $0 override. Its $0
   * cost is then the price, not a missing one, so it must not be reported as
   * unpriced. Reads the lookup cache only; call it after `getPricing`.
   */
  isPricedFree(modelId: string): boolean {
    const card = this.cache.get(modelId);
    return !!card && card.inputPerMillion === 0 && card.outputPerMillion === 0;
  }

  /**
   * Get pricing for a model.
   *
   * Resolution order:
   *  1. In-memory cache
   *  2. User overrides (~/.tokmeter/pricing-overrides.json)
   *  3. kosha direct — `registry.model(id)` resolves canonical IDs;
   *     prefers `card.originPricing` (direct-provider rate) over `card.pricing`
   *  4. kosha fuzzy — exact-first search across all discovered models
   *  5. saved catalog (~/.kosha/registry.json) — exact, then normalized id
   *  6. null
   *
   * The exact tiers (3, 5) accept an embedding or rerank row priced on input
   * alone; the fuzzy match never does. A $0 card is never taken as a price
   * except on a "-free"/":free" route (see `lookupServedBy`), and a free id
   * skips tiers 3 and 4, which would drop its tag and price the paid model.
   */
  private setCached(modelId: string, pricing: ModelPricing | null, source: PricingSource): void {
    if (this.initInFlight !== null) return;
    this.cache.set(modelId, pricing);
    this.sources.set(modelId, source);
  }

  async getPricing(modelId: string): Promise<ModelPricing | null> {
    return this.resolveCard(modelId);
  }

  // Populate the route cache before yielding. Concurrent records in one scan
  // would otherwise repeat both catalog lookups while awaiting the bare model.
  private resolveCard(modelId: string, asTarget = false): ModelPricing | null {
    if (asTarget) {
      const source = this.sources.get(modelId);
      if (this.userPriceAs.has(modelId) || (source?.tier === "override" && source.matchedId)) {
        return null;
      }
    }
    if (this.cache.has(modelId)) return this.cache.get(modelId) ?? null;

    const { model: baseModel, servedBy } = splitServedBy(modelId);
    if (servedBy) {
      // An override for the exact route wins (explicit rates or `{ as }` alias),
      // then the serving provider's own kosha entry; failing all, price as the bare model.
      const routeOverride = this.userOverrides.get(modelId);
      if (routeOverride) {
        this.setCached(modelId, routeOverride, { tier: "override" });
        return routeOverride;
      }
      const routePriceAs = this.userPriceAs.get(modelId);
      if (routePriceAs) return this.resolvePriceAs(modelId, routePriceAs);
      const route = this.lookupServedBy(baseModel, servedBy);
      if (route) {
        this.setCached(modelId, route.pricing, {
          tier: "kosha-provider",
          matchedId: route.matchedId,
        });
        return route.pricing;
      }
      // An alias can name a real route on its own model. If the route is
      // missing, the bare fallback must not follow that alias again.
      if (asTarget) return this.resolveCard(baseModel, true);
      const bare = this.resolveCard(baseModel);
      this.setCached(modelId, bare, this.sources.get(baseModel) ?? { tier: "unpriced" });
      return bare;
    }

    // Tier 2: user-config overrides (highest priority after the cache).
    const userOverride = this.userOverrides.get(modelId);
    if (userOverride) {
      this.setCached(modelId, userOverride, { tier: "override" });
      return userOverride;
    }
    const priceAs = this.userPriceAs.get(modelId);
    if (priceAs) return this.resolvePriceAs(modelId, priceAs);

    // A "-free"/":free" id is priced by an override, its own $0 row on a route
    // (lookupServedBy), or a saved-catalog row with that exact id. kosha's
    // live lookup and the fuzzy match drop the tag, so they'd land on the
    // paid model and bill a free call at its rate; unpriced is the honest
    // answer instead.
    const freeTagged = FREE_TAG_RE.test(modelId);
    if (freeTagged) {
      const freeRow = this.lookupBareFree(modelId);
      this.setCached(
        modelId,
        freeRow?.pricing ?? null,
        freeRow
          ? { tier: freeRow.tier, ...(freeRow.matchedId ? { matchedId: freeRow.matchedId } : {}) }
          : { tier: "unpriced" }
      );
      return freeRow?.pricing ?? null;
    }

    if (this.registry) {
      // Tier 2: kosha canonical lookup
      try {
        const card = this.registry.model(modelId) as
          | {
              pricing?: ModelPricing;
              originPricing?: ModelPricing;
              mode?: string;
            }
          | undefined;
        // pickUsablePricing prefers originPricing but falls through to
        // `pricing` when origin is a zero stub — important for proxy routes
        // (perplexity, openrouter) where origin is just an identity row.
        const raw = card ? pickUsablePricing(card, { inputOnly: true }) : null;
        if (raw) {
          const p = this.roundPricing(raw);
          this.setCached(modelId, p, p ? { tier: "kosha-exact" } : { tier: "unpriced" });
          return p;
        }
      } catch {
        // not found
      }

      // Tier 3: fuzzy search for long-tail models
      try {
        const fuzzy = this.koshaFuzzyMatch(modelId);
        if (fuzzy) {
          this.setCached(modelId, fuzzy.pricing, { tier: "kosha-fuzzy", matchedId: fuzzy.id });
          return fuzzy.pricing;
        }
      } catch {
        // fuzzy search failed
      }
    }

    // Tier 4: registry.json snapshot fallback. The kosha runtime state only
    // covers per-provider cache files (~44 manually-curated models), but the
    // exported `~/.kosha/registry.json` manifest is enriched by `kosha update`
    // with LiteLLM data and lists 1000+ models including new releases like
    // claude-opus-4-7. Without this fallback, any model that ships AFTER the
    // last manual provider-cache update silently bills at $0 — which is how
    // today's spend was showing $0.00 in the bar.
    const fromManifest = this.lookupFromRegistryManifest(modelId);
    if (fromManifest) {
      this.setCached(
        modelId,
        fromManifest.pricing,
        fromManifest.matchedId && fromManifest.matchedId !== modelId
          ? { tier: "manifest", matchedId: fromManifest.matchedId }
          : { tier: "manifest" }
      );
      return fromManifest.pricing;
    }

    this.setCached(modelId, null, { tier: "unpriced" });
    return null;
  }

  /**
   * Price plus the tier that resolved it. Same lookup as `getPricing` (and
   * the same cache), so the reported source always matches the price that
   * `calculateCost` bills with.
   */
  async getPricingWithSource(
    modelId: string
  ): Promise<{ pricing: ModelPricing | null; source: PricingSource }> {
    const pricing = await this.getPricing(modelId);
    const source = this.sources.get(modelId) ?? { tier: pricing ? "kosha-exact" : "unpriced" };
    return { pricing, source };
  }

  /**
   * Read pricing for `modelId` directly from `~/.kosha/registry.json`. The
   * manifest is a flat list of `{key, modelId, pricing, originPricing, ...}`
   * entries written by `kosha update` (or `kosha export`). We match on
   * `modelId` (exact) first, then fall through to a normalized variant so
   * "claude-opus-4-7" matches "claude-opus-4.7" etc.
   *
   * Cached so we don't re-read the file on every model lookup — the same
   * mtime-driven invalidation that drives the rest of pricing init applies.
   */
  private lookupFromRegistryManifest(
    modelId: string
  ): { pricing: ModelPricing; matchedId?: string } | null {
    const manifestModels = this.loadRegistryManifest();
    if (!manifestModels) return null;
    const lower = modelId.toLowerCase();
    const normalized = lower.replace(/\./g, "-").replace(DATE_SUFFIX_RE, "");

    type ManifestEntry = {
      modelId?: string;
      pricing?: ModelPricing;
      originPricing?: ModelPricing;
      providerId?: string;
      canonicalProviderId?: string;
      mode?: string | null;
    };
    // Two-sided pricing predicate: an entry is priced if EITHER side carries
    // non-zero rates. Naive `originPricing ?? pricing` short-circuits on a
    // zero origin stub and falsely reports the row as unpriced for proxy
    // routes — fixed centrally via pickUsablePricing.
    // An exact id may be an embedding or rerank model, priced on input alone.
    const isPriced = (e: ManifestEntry): boolean =>
      pickUsablePricing(e, { inputOnly: true }) !== null;

    // Tie-break for proxied entries: when the same modelId exists for the
    // canonical (direct) provider AND a proxied provider (perplexity/openrouter),
    // prefer the direct one. Proxy rates can drift; the direct provider's rate
    // is canonical truth.
    const isDirect = (e: ManifestEntry): boolean =>
      !!e.providerId && e.providerId === e.canonicalProviderId;

    const exactMatches = manifestModels.filter(
      (e) => (e.modelId ?? "").toLowerCase() === lower && isPriced(e)
    );
    if (exactMatches.length > 0) {
      const winner = exactMatches.find(isDirect) ?? exactMatches[0];
      const eff = pickUsablePricing(winner, { inputOnly: true });
      const pricing = eff ? this.roundPricing(eff) : null;
      return pricing ? { pricing, matchedId: winner.modelId } : null;
    }

    const normalizedMatches = manifestModels.filter((e) => {
      const id = (e.modelId ?? "").toLowerCase().replace(/\./g, "-");
      return id === normalized && isPriced(e);
    });
    if (normalizedMatches.length > 0) {
      const winner = normalizedMatches.find(isDirect) ?? normalizedMatches[0];
      const eff = pickUsablePricing(winner, { inputOnly: true });
      const pricing = eff ? this.roundPricing(eff) : null;
      return pricing ? { pricing, matchedId: winner.modelId } : null;
    }

    // Some newly released models appear in Kosha's manifest as an unpriced base
    // row (e.g. google:gemini-4-helium) while their EAP/preview sibling carries
    // the published direct rate (google:gemini-4-helium-eap). Match only a
    // trailing preview/EAP suffix — never cross-match -lite/-fast/-flash/-pro.
    const previewMatches = manifestModels.filter((e) => {
      const raw = (e.modelId ?? "").toLowerCase();
      if (!raw || /:(?:free|batch|exacto)$/.test(raw)) return false;
      const base = raw.replace(/\./g, "-");
      if (!PREVIEW_SUFFIX_RE.test(base)) return false;
      return base.replace(PREVIEW_SUFFIX_RE, "") === normalized && isPriced(e);
    });
    if (previewMatches.length > 0) {
      const winner = previewMatches.find(isDirect) ?? previewMatches[0];
      const eff = pickUsablePricing(winner, { inputOnly: true });
      const pricing = eff ? this.roundPricing(eff) : null;
      return pricing ? { pricing, matchedId: winner.modelId } : null;
    }

    const stripped = stripEffortSuffix(normalized);
    if (stripped && stripped !== normalized) {
      return this.lookupFromRegistryManifest(stripped);
    }

    return null;
  }

  /**
   * `model` from `provider`'s own entry in the saved catalog. A route's price
   * is its `pricing` (what that provider charges); `originPricing` is the
   * model vendor's direct rate, used only when the route lists none. Matches
   * the id as given, then without a vendor prefix ("deepseek/…"), then
   * without a tag (":1017"), then with dots read as hyphens.
   *
   * A provider kosha has no discoverer for lives in catalog-only.json instead.
   * That file answers only a lookup naming its provider, so a catalog row can
   * never price a bare model name.
   */
  private lookupServedBy(
    model: string,
    provider: string
  ): { pricing: ModelPricing; matchedId: string } | null {
    const registryRows = this.loadRegistryManifest() ?? [];

    // A catalog's $0 is only a price when the id itself says free: on a coding
    // plan or an unmetered listing it means the rate is unknown, so those fall
    // through and price as the bare model. It's checked first, on the exact
    // id: the loose forms below drop a ":free" tag, and would otherwise bill
    // "kimi-k2-6:free" at the same provider's paid "kimi-k2-6" row.
    if (FREE_TAG_RE.test(model)) {
      const free = this.findExactFreeEntry(
        [...registryRows, ...(this.loadCatalogOnly() ?? [])],
        model,
        provider
      );
      if (free) {
        return {
          pricing: { inputPerMillion: 0, outputPerMillion: 0 },
          matchedId: `${provider}:${free.modelId}`,
        };
      }
    }

    const fromRegistry = this.matchRoute(registryRows, model, provider);
    if (fromRegistry) return fromRegistry;
    return this.matchRoute(this.loadCatalogOnly() ?? [], model, provider);
  }

  private resolvePriceAs(modelId: string, priceAs: string): ModelPricing | null {
    // One hop: the target resolves as itself, never through its own `as`.
    const target = this.resolveCard(priceAs, true);
    this.setCached(
      modelId,
      target,
      target ? { tier: "override", matchedId: priceAs } : { tier: "unpriced" }
    );
    return target;
  }

  private findExactFreeEntry<
    T extends { modelId?: string; pricing?: ModelPricing; providerId?: string },
  >(entries: T[], model: string, provider?: string): T | undefined {
    const targetModel = model.toLowerCase();
    return entries.find(
      (e) =>
        (provider === undefined || e.providerId?.toLowerCase() === provider) &&
        e.modelId?.toLowerCase() === targetModel &&
        e.pricing?.inputPerMillion === 0 &&
        e.pricing?.outputPerMillion === 0
    );
  }

  private lookupBareFree(
    modelId: string
  ): { pricing: ModelPricing; tier: PricingSourceTier; matchedId?: string } | null {
    // Only registry.json answers bare model names; catalog-only.json requires @provider.
    const freeInManifest = this.findExactFreeEntry(this.loadRegistryManifest() ?? [], modelId);
    if (freeInManifest) {
      return {
        pricing: { inputPerMillion: 0, outputPerMillion: 0 },
        tier: "manifest",
        matchedId: freeInManifest.modelId,
      };
    }
    return null;
  }

  private matchRoute(
    models: Array<{
      modelId?: string;
      pricing?: ModelPricing;
      originPricing?: ModelPricing;
      providerId?: string;
    }>,
    model: string,
    provider: string
  ): { pricing: ModelPricing; matchedId: string } | null {
    const usable = (p: ModelPricing | null | undefined): p is ModelPricing =>
      !!p && (p.inputPerMillion ?? 0) > 0 && (p.outputPerMillion ?? 0) > 0;
    const entries = models.filter(
      (e) =>
        e.providerId?.toLowerCase() === provider && (usable(e.pricing) || usable(e.originPricing))
    );
    if (entries.length === 0) return null;
    // A loose form must land on the plain route, not a ":batch"/":free" variant.
    const tagged = (e: { modelId?: string }) => (/:[^:/]+$/.test(e.modelId ?? "") ? 1 : 0);
    entries.sort((a, b) => tagged(a) - tagged(b));

    const lastSegment = (id: string) => id.slice(id.lastIndexOf("/") + 1);
    const untagged = (id: string) => id.replace(/:[^:/]+$/, "");
    const dashed = (id: string) => id.replace(/\./g, "-");
    const want = model.toLowerCase();
    // A free id keeps its tag: dropping it lands on the paid route.
    const forms: ((id: string) => string)[] = FREE_TAG_RE.test(want)
      ? [(id) => id, lastSegment]
      : [
          (id) => id,
          lastSegment,
          (id) => untagged(lastSegment(id)),
          (id) => dashed(untagged(lastSegment(id))),
        ];
    for (const form of forms) {
      const target = form(want);
      const hit = entries.find((e) => form((e.modelId ?? "").toLowerCase()) === target);
      if (hit) {
        const raw = usable(hit.pricing) ? hit.pricing : hit.originPricing!;
        const pricing = this.roundPricing(raw);
        if (pricing) return { pricing, matchedId: `${provider}:${hit.modelId}` };
      }
    }
    if (!FREE_TAG_RE.test(want)) {
      const stripped = stripEffortSuffix(want);
      if (stripped && stripped !== want) {
        return this.matchRoute(models, stripped, provider);
      }
    }
    return null;
  }

  /** Cached read of ~/.kosha/registry.json. Invalidated whenever the file's
   *  mtime advances — same signal pricing.init() already tracks. */
  private manifestCache: {
    mtimeMs: number;
    sizeBytes: number;
    models: Array<Record<string, unknown>> | null;
  } | null = null;

  private loadRegistryManifest(): Array<{
    modelId?: string;
    pricing?: ModelPricing;
    originPricing?: ModelPricing;
    providerId?: string;
    canonicalProviderId?: string;
  }> | null {
    const path = join(this.effectiveHomeDir(), ".kosha", "registry.json");
    let fd: number;
    try {
      fd = openSync(path, fsConstants.O_RDONLY);
    } catch {
      return null;
    }
    let mtime = 0;
    let size = 0;
    try {
      const s = fstatSync(fd);
      mtime = s.mtimeMs;
      size = s.size;
      // Cache key is (mtime, size). mtime alone could collide if two writes
      // land in the same millisecond (rare on APFS but not guaranteed across
      // filesystems); size adds an ETag-cheap distinguisher that nearly
      // always changes when content does.
      if (
        this.manifestCache &&
        this.manifestCache.mtimeMs === mtime &&
        this.manifestCache.sizeBytes === size
      ) {
        return this.manifestCache.models as Array<{
          modelId?: string;
          pricing?: ModelPricing;
          originPricing?: ModelPricing;
          providerId?: string;
          canonicalProviderId?: string;
        }> | null;
      }
      const raw = readFileSync(fd, "utf-8");
      const parsed = JSON.parse(raw) as { schemaVersion?: number; models?: unknown };
      // Schema-version guard: a future kosha bump that renames fields would
      // silently zero our pricing without this check.
      if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== KOSHA_SCHEMA_VERSION) {
        this.manifestCache = { mtimeMs: mtime, sizeBytes: size, models: null };
        return null;
      }
      const models = Array.isArray(parsed.models)
        ? (parsed.models as Array<Record<string, unknown>>)
        : null;
      this.manifestCache = { mtimeMs: mtime, sizeBytes: size, models };
      return models as Array<{
        modelId?: string;
        pricing?: ModelPricing;
        originPricing?: ModelPricing;
        providerId?: string;
        canonicalProviderId?: string;
      }> | null;
    } catch {
      this.manifestCache = { mtimeMs: mtime, sizeBytes: size, models: null };
      return null;
    } finally {
      closeSync(fd);
    }
  }

  /**
   * What kosha flagged about a price: held, disputed by its sources, or resting
   * on one source. It reads only the saved row carrying these same rates, so a
   * flag on another provider's price for the model can't land on this one.
   */
  getPriceFlags(
    modelId: string,
    card: Pick<ModelPricing, "inputPerMillion" | "outputPerMillion"> | null
  ): PriceFlag[] {
    if (!card) return [];
    const { model, servedBy } = splitServedBy(modelId);
    const rows = this.loadRegistryManifest() as Array<{
      modelId?: string;
      providerId?: string;
      pricing?: ModelPricing;
      rawCapabilities?: unknown;
    }> | null;
    const flags = new Set<PriceFlag>();
    for (const row of rows ?? []) {
      if (row.modelId !== model || (servedBy && row.providerId !== servedBy)) continue;
      // Cards are rounded on the way in, so exact equality would miss them.
      const same = (a: number | undefined, b: number) => a !== undefined && Math.abs(a - b) < 1e-6;
      if (
        !same(row.pricing?.inputPerMillion, card.inputPerMillion) ||
        !same(row.pricing?.outputPerMillion, card.outputPerMillion) ||
        !Array.isArray(row.rawCapabilities)
      ) {
        continue;
      }
      for (const [tag, flag] of PRICE_FLAG_TAGS)
        if (row.rawCapabilities.includes(tag)) flags.add(flag);
    }
    return [...flags];
  }

  /** Cached read of ~/.kosha/catalog-only.json, first opened by a route lookup
   *  that missed the registry. A missing or bad file just means no route there. */
  private catalogOnlyCache: {
    mtimeMs: number;
    sizeBytes: number;
    models: Array<{ modelId?: string; pricing?: ModelPricing; providerId?: string }> | null;
  } | null = null;

  private loadCatalogOnly(): Array<{
    modelId?: string;
    pricing?: ModelPricing;
    providerId?: string;
  }> | null {
    const path = join(this.effectiveHomeDir(), ".kosha", "catalog-only.json");
    let fd: number;
    try {
      fd = openSync(path, fsConstants.O_RDONLY);
    } catch {
      return null;
    }
    try {
      const { mtimeMs, size } = fstatSync(fd);
      if (this.catalogOnlyCache?.mtimeMs === mtimeMs && this.catalogOnlyCache.sizeBytes === size) {
        return this.catalogOnlyCache.models;
      }
      this.catalogOnlyCache = { mtimeMs, sizeBytes: size, models: null };
      const parsed = JSON.parse(readFileSync(fd, "utf-8")) as {
        schemaVersion?: number;
        models?: unknown;
      };
      if (parsed.schemaVersion === KOSHA_SCHEMA_VERSION && Array.isArray(parsed.models)) {
        this.catalogOnlyCache.models = parsed.models as Array<{
          modelId?: string;
          pricing?: ModelPricing;
          providerId?: string;
        }>;
      }
      return this.catalogOnlyCache.models;
    } catch {
      return null;
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Calculate the USD cost for a token usage breakdown.
   *
   * Handles both `reasoningInputPerMillion`/`reasoningOutputPerMillion` (kosha 0.6.0)
   * and falls back to `outputPerMillion` when no dedicated reasoning rate exists.
   *
   * @param modelId          - Model identifier (e.g. "claude-sonnet-4-6-20250514").
   * @param inputTokens      - Standard input tokens.
   * @param outputTokens     - Output tokens generated.
   * @param cacheReadTokens  - Tokens served from prompt cache.
   * @param cacheWriteTokens - Tokens written to prompt cache (all TTLs).
   * @param reasoningTokens  - Thinking/reasoning tokens (input + output combined).
   * @param cacheWrite1hTokens - Share of cacheWriteTokens written with the 1h TTL.
   * @param timestampMs      - When the usage happened, for time-of-day rates.
   * @returns Cost in USD, or 0 if no pricing is available.
   */
  async calculateCost(
    modelId: string,
    inputTokens: number,
    outputTokens: number,
    cacheReadTokens = 0,
    cacheWriteTokens = 0,
    reasoningTokens = 0,
    cacheWrite1hTokens = 0,
    timestampMs?: number
  ): Promise<number> {
    const pricing = await this.getPricing(modelId);
    if (!pricing) return 0;
    return costFromCard(
      modelId,
      pricing,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      cacheWrite1hTokens,
      timestampMs
    );
  }

  /** Clear the in-memory pricing cache. */
  clearCache(): void {
    this.cache.clear();
    this.sources.clear();
  }

  // ── Private ───────────────────────────────────────────────────────

  /**
   * Fuzzy-search kosha's discovered models for the best match.
   *
   * Scoring (best first):
   * - Skips :free / :exacto variants and zero-priced models
   * - Prefers `originPricing` (direct-provider rate) over `pricing`
   * - Exact base-ID match beats prefix match beats substring
   * - Shorter base IDs preferred (less decorated)
   * - Normalizes hyphens↔dots, strips date and "-latest" suffixes
   */
  private koshaFuzzyMatch(modelId: string): { pricing: ModelPricing; id: string } | null {
    const normalized = modelId
      .toLowerCase()
      .replace(DATE_SUFFIX_RE, "")
      .replace(/-latest$/, "")
      .replace(/\./g, "-");
    const qBase = normalized.split("/").pop() ?? normalized;

    interface KoshaModel {
      id: string;
      pricing?: ModelPricing;
      originPricing?: ModelPricing;
      provider?: string;
    }
    const all: KoshaModel[] = this.registry.models();

    const baseOf = (id: string) => id.toLowerCase().replace(/\./g, "-").split("/").pop() ?? "";
    const hasDirectOrigin = (m: KoshaModel) =>
      !!m.originPricing &&
      (m.originPricing.inputPerMillion ?? 0) > 0 &&
      (m.originPricing.outputPerMillion ?? 0) > 0;
    const findBest = (targetBase: string): KoshaModel | undefined => {
      const isPrefixMatchEligible = targetBase.length >= 4 && /[-0-9]/.test(targetBase);
      return all
        .filter((m) => {
          // Two-sided check: if EITHER side has usable pricing, the row is
          // a candidate. Naive `originPricing ?? pricing` rejected proxy-only
          // pricing rows whose origin had a zero stub.
          if (!pickUsablePricing(m)) return false;
          const lower = m.id.toLowerCase();
          if (lower.includes(":free") || lower.includes(":exacto")) return false;
          const mBase = baseOf(lower);
          if (mBase === targetBase) return true;
          return isPrefixMatchEligible && mBase.startsWith(`${targetBase}-`);
        })
        .sort((a, b) => {
          const aBase = baseOf(a.id);
          const bBase = baseOf(b.id);
          const score = (base: string) => (base === targetBase ? 2 : 1);
          const diff = score(bBase) - score(aBase);
          if (diff !== 0) return diff;
          const originDiff = (hasDirectOrigin(b) ? 1 : 0) - (hasDirectOrigin(a) ? 1 : 0);
          if (originDiff !== 0) return originDiff;
          return aBase.length - bBase.length;
        })[0];
    };

    const strippedBase = stripEffortSuffix(qBase);
    const best =
      findBest(qBase) ??
      (strippedBase && strippedBase !== qBase ? findBest(strippedBase) : undefined);

    const eff = best ? pickUsablePricing(best) : null;
    const pricing = eff ? this.roundPricing(eff) : null;
    return best && pricing ? { pricing, id: best.id } : null;
  }

  /**
   * Round all pricing fields to 6 decimal places to eliminate float noise.
   * Returns null for invalid or negative rates (treat as unpriced).
   */
  private roundPricing(p: ModelPricing): ModelPricing | null {
    // Guard: if any required or defined rate field is non-finite or negative, bail.
    if (!isValidRate(p.inputPerMillion) || !isValidRate(p.outputPerMillion)) return null;
    const optionalTop = [
      p.cacheReadPerMillion,
      p.cacheWritePerMillion,
      p.cacheWrite1hPerMillion,
      p.reasoningInputPerMillion,
      p.reasoningOutputPerMillion,
    ];
    for (const v of optionalTop) {
      if (v !== undefined && !isValidRate(v)) return null;
    }

    const details = contextPricing(p);
    if (!details) return null;
    return syncWriteMirrors({
      ...details,
      inputPerMillion: roundRate(p.inputPerMillion),
      outputPerMillion: roundRate(p.outputPerMillion),
      ...(p.cacheReadPerMillion !== undefined
        ? { cacheReadPerMillion: roundRate(p.cacheReadPerMillion) }
        : {}),
      ...(p.cacheWritePerMillion !== undefined
        ? { cacheWritePerMillion: roundRate(p.cacheWritePerMillion) }
        : {}),
      ...(p.cacheWrite1hPerMillion !== undefined
        ? { cacheWrite1hPerMillion: roundRate(p.cacheWrite1hPerMillion) }
        : {}),
      ...(p.reasoningInputPerMillion !== undefined
        ? { reasoningInputPerMillion: roundRate(p.reasoningInputPerMillion) }
        : {}),
      ...(p.reasoningOutputPerMillion !== undefined
        ? { reasoningOutputPerMillion: roundRate(p.reasoningOutputPerMillion) }
        : {}),
    });
  }
}

/**
 * The price card a model is billed with: kosha's per-million rates plus the
 * optional 1h cache-write rate. Sealed days store one per model so a later
 * rebuild bills that day at its own prices, never today's.
 */
export type PriceCard = ModelPricing;

/**
 * Cost of a token mix under a price card — the one definition of billing
 * arithmetic. `calculateCost` resolves the card from kosha and calls this; a
 * rebuild of a sealed day calls it with the card stored on that day.
 */
export function costFromCard(
  modelId: string,
  card: PriceCard,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
  reasoningTokens = 0,
  cacheWrite1hTokens = 0,
  timestampMs?: number
): number {
  // The one-hour count is already in writes. A projection has no clock and uses peak rates.
  const pricing =
    card.bands?.length || card.longContextThresholdTokens
      ? resolvePricing(
          timestampMs === undefined && card.schedule ? { ...card, schedule: undefined } : card,
          {
            promptTokens: inputTokens + cacheReadTokens + cacheWriteTokens,
            at: timestampMs ?? 0,
          }
        )
      : ratesAt(card, timestampMs);
  const perToken = (perMillion: number) => perMillion / 1_000_000;

  let cost = 0;
  cost += inputTokens * perToken(pricing.inputPerMillion);
  cost += outputTokens * perToken(pricing.outputPerMillion);
  if (cacheReadTokens) {
    // Both OpenAI and Anthropic price cached input at ~10% of full input rate.
    // Fall back to that ratio if the resolver didn't supply an explicit rate.
    // Gemini and DeepSeek charge ~25% for cached input, but kosha publishes
    // those explicit rates so this fallback only fires for genuinely-missing
    // cache rates — never overrides upstream data.
    const cacheRate = pricing.cacheReadPerMillion ?? pricing.inputPerMillion * 0.1;
    cost += cacheReadTokens * perToken(cacheRate);
  }
  const write1h = Math.max(0, Math.min(cacheWrite1hTokens, cacheWriteTokens));
  const hasClaude1hFallback =
    write1h > 0 &&
    /claude/i.test(modelId) &&
    pricing.cacheWritePerMillion === undefined &&
    pricing.cacheWrite1hPerMillion === undefined;
  if (
    cacheWriteTokens &&
    (pricing.cacheWritePerMillion || pricing.cacheWrite1hPerMillion || hasClaude1hFallback)
  ) {
    // Cache writes only fire when an explicit rate exists (or a Claude model
    // reports 1h writes against an override/entry that omits cacheWrite rates,
    // in which case 2× input applies). OpenAI/Gemini don't charge for cache
    // writes — caching is free or implicit, only reads are discounted. We
    // don't synthesize a fallback for 5m writes because the wrong default
    // would silently overcharge. Explicit 0 overrides stay $0.
    //
    // The registry's cacheWritePerMillion is the 5-minute-TTL rate. Writes
    // the provider reports as 1-hour TTL bill at 2× input on Anthropic —
    // Claude Code caches at 1h exclusively, so pricing them as 5m
    // under-charged every one of its cache writes by 1.6×. Use an explicit
    // 1h rate when the registry carries one. The 2× ratio is Anthropic's
    // documented rule (same shape as the cache-read fallback above), so it
    // applies to Claude models only: Claude Code pointed at another vendor
    // via ANTHROPIC_BASE_URL still reports a 1h share, and that vendor's
    // write rate is the only honest price we have for it.
    const write5m = cacheWriteTokens - write1h;
    if (write5m && pricing.cacheWritePerMillion) {
      cost += write5m * perToken(pricing.cacheWritePerMillion);
    }
    if (write1h) {
      const rate1h =
        pricing.cacheWrite1hPerMillion ??
        (/claude/i.test(modelId) ? pricing.inputPerMillion * 2 : pricing.cacheWritePerMillion);
      if (rate1h) cost += write1h * perToken(rate1h);
    }
  }
  if (reasoningTokens) {
    // Use reasoning-specific rates if available (kosha 0.6.0+), else output rate
    const reasoningRate =
      pricing.reasoningOutputPerMillion ??
      pricing.reasoningInputPerMillion ??
      pricing.outputPerMillion;
    cost += reasoningTokens * perToken(reasoningRate);
  }
  return cost;
}
