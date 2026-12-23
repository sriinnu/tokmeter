/**
 * @sriinnu/tokmeter-core — Daily aggregates.
 *
 * The aggregate-based history model: completed days are stored as compact
 * per-day rollups (per-model + per-project + per-provider buckets) instead of
 * as raw TokenRecord arrays. This is the change that lets the daemon hold
 * months of history in ~few MB instead of ~1.5 GB, eliminates the V8 GC pauses
 * that were freezing interactive UI (Ghostty), and makes lifetime queries
 * a sum-over-aggregates instead of a sum-over-270k-records.
 *
 * Invariants:
 *   - A `DailyAggregate` is FROZEN once a day is past. Same immutability rule
 *     as the raw-records snapshot it replaces: yesterday never reprices unless
 *     `rescanHistory` is explicitly invoked, and even then a sealed day only
 *     grows (see {@link shouldKeepSealedDay}).
 *   - Aggregates are derived purely from records via {@link aggregateRecordsByDay}.
 *     The function is the SINGLE definition of "how a day rolls up", so every
 *     reader (cold scan, snapshot load, today-merge) sees the same shape.
 *   - Maps are serialized as `Record<string, T>` (plain objects) so JSON
 *     round-trips losslessly. No `Map` / `Set` instances escape this module.
 */

import { localDateKey } from "./date-utils.js";
import type { DayPrices } from "./day-prices.js";
import { reconcileResponseRecords, stableResponseKey } from "./response-identity.js";
import type { ProviderId, TokenRecord } from "./types.js";

/** Token-bucket sub-totals shared by per-day, per-model, per-project, etc. */
export interface TokenBuckets {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  /**
   * The 1-hour-TTL share of `cacheWriteTokens` — a SUBSET, never its own
   * bucket: it must stay out of every token total or the same tokens are
   * counted twice. Carried so "what would today cost on model X" prices
   * cache writes at the same TTL split the actual spend used. Absent on days
   * sealed before the field existed, which read as 0 (all-5m) — the old
   * behaviour, not a wrong one.
   */
  cacheWrite1hTokens?: number;
}

/** Per-model rollup within a single day. */
export interface ModelDayBucket extends TokenBuckets {
  model: string;
  /** Distinct providers that recorded under this model on this day (rare to
   *  have >1, but possible — e.g. `gpt-5` via OpenAI direct and via Codex). */
  providers: ProviderId[];
  cost: number;
  totalTokens: number;
  recordCount: number;
}

/**
 * Per-(project, model) cross-cut within a single day. Keyed by the same
 * ``${provider} ${model}`` composite the legacy {@link aggregateByModel}
 * uses, so reconstructing per-project ModelSummary arrays is a faithful sum
 * of these buckets across days. Per-provider sums fall out of these too —
 * each bucket carries its provider, so a project's provider breakdown is a
 * reduce-by-provider over its modelBuckets, no separate map needed.
 */
export interface ProjectModelDayBucket extends TokenBuckets {
  model: string;
  provider: ProviderId;
  cost: number;
  totalTokens: number;
  recordCount: number;
  /** Subset of this (project, provider, model) bucket driven by subagent records (`r.isSubagent`). */
  subagentTokens?: number;
  subagentCost?: number;
  subagentRecords?: number;
}

/** Per-project rollup within a single day. */
export interface ProjectDayBucket extends TokenBuckets {
  /** Raw project name as it appeared in the records — alias-resolution
   *  happens at READ time so a single aggregate file stays correct if the
   *  user later edits their alias map. */
  project: string;
  cost: number;
  totalTokens: number;
  recordCount: number;
  /** Earliest record timestamp for this project on this day, epoch ms. */
  firstUsed: number;
  /** Latest record timestamp for this project on this day, epoch ms. */
  lastUsed: number;
  /** Distinct models used by this project on this day. */
  models: string[];
  /**
   * Per-(project, model) cross-cut buckets. Required by {@link getAllProjects}
   * / {@link getProjectSummary} / {@link getModelCosts}({project}) so they can
   * compute exact per-project ModelSummary + ProviderSummary without walking
   * raw records. Keyed by ``${provider} ${model}`` to match the legacy
   * aggregateByModel grouping.
   */
  modelBuckets: Record<string, ProjectModelDayBucket>;
  /** Subset of this project's usage driven by subagent records (`r.isSubagent`). */
  subagentTokens?: number;
  subagentCost?: number;
  subagentRecords?: number;
}

/** Per-provider rollup within a single day. */
export interface ProviderDayBucket extends TokenBuckets {
  provider: ProviderId;
  cost: number;
  totalTokens: number;
  recordCount: number;
  /** Earliest record timestamp for this provider on this day, epoch ms. */
  firstUsed: number;
  /** Latest record timestamp for this provider on this day, epoch ms. */
  lastUsed: number;
}

/**
 * The aggregate representation of one calendar day's activity. Each field is
 * a complete, self-contained summary of that day — no need to re-derive from
 * records when answering any reporting question.
 */
export interface DailyAggregate {
  /** Local-calendar date key (YYYY-MM-DD). */
  date: string;
  cost: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  /** 1h-TTL share of cacheWriteTokens — a subset of it, never added to totals. */
  cacheWrite1hTokens?: number;
  totalTokens: number;
  recordCount: number;
  /** Earliest record timestamp on this day, epoch ms. */
  firstUsed: number;
  /** Latest record timestamp on this day, epoch ms. */
  lastUsed: number;
  /** Per-model breakdown, keyed by raw model id. */
  models: Record<string, ModelDayBucket>;
  /** Per-project breakdown, keyed by raw project name (pre-alias). */
  projects: Record<string, ProjectDayBucket>;
  /** Per-provider breakdown. */
  providers: Record<string, ProviderDayBucket>;
  /**
   * Cost bucketed by LOCAL hour-of-day (24 slots, index 0 = 00:00–00:59).
   * This is the intraday curve the pace signal needs — "typical spend by this
   * time of day" over recent days — so the daemon can answer it from the sealed
   * relay instead of re-parsing raw history. Optional: days sealed before this
   * field existed omit it, and pace simply skips those days (never treats a
   * missing curve as a $0 day, which would drag the baseline down).
   */
  costByHour?: number[];
  /**
   * The price card each model's calculated cost used when this day was
   * priced, so a rebuild bills the day at its own rates, not today's (see
   * day-prices.ts). Optional: days sealed before cards existed omit it and
   * get "implied" cards on rebuild.
   */
  prices?: DayPrices;
}

function emptyBuckets(): TokenBuckets {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  };
}

function addBuckets(target: TokenBuckets, r: TokenRecord): void {
  target.inputTokens += r.inputTokens;
  target.outputTokens += r.outputTokens;
  target.cacheReadTokens += r.cacheReadTokens;
  target.cacheWriteTokens += r.cacheWriteTokens;
  target.reasoningTokens += r.reasoningTokens;
  const write1h = cacheWrite1hShare(r);
  if (write1h) {
    target.cacheWrite1hTokens = (target.cacheWrite1hTokens ?? 0) + write1h;
  }
}

/**
 * The 1h-TTL share of a record's cache writes, clamped to the writes it is a
 * subset of. Claude Code has emitted `ephemeral_1h_input_tokens: 2050` beside
 * `cache_creation_input_tokens: 0` (three lines on 2026-09-16); folding that
 * raw value sealed a bucket whose 1h share exceeded its total, which the
 * relay reader then rejected — and with it every history read.
 */
export function cacheWrite1hShare(
  r: Pick<TokenRecord, "cacheWriteTokens" | "cacheWrite1hTokens">
): number {
  const write1h = r.cacheWrite1hTokens ?? 0;
  if (!(write1h > 0)) return 0;
  return Math.min(write1h, r.cacheWriteTokens);
}

/** Fresh 24-slot hourly cost curve, all zero. */
export function emptyCostByHour(): number[] {
  return new Array(24).fill(0);
}

/**
 * Add a record's cost into its LOCAL hour slot on the day curve when that
 * curve already exists. A legacy sealed day loaded with `costByHour === undefined`
 * keeps `undefined` so a partial straggler/backfill fold never materializes a
 * curve containing only those added records.
 */
export function foldCostByHour(day: DailyAggregate, r: TokenRecord): void {
  if (!day.costByHour) return;
  day.costByHour[new Date(r.timestamp).getHours()] += r.cost;
}

function tokensTotal(b: TokenBuckets): number {
  return (
    b.inputTokens + b.outputTokens + b.cacheReadTokens + b.cacheWriteTokens + b.reasoningTokens
  );
}

/**
 * A `Record`-shaped map keyed by untrusted strings (model / project / provider
 * names parsed from JSONL). Uses a null prototype so a hostile key like
 * `"__proto__"` or `"constructor"` becomes an ordinary own data property
 * instead of walking into `Object.prototype`: without this, `map["__proto__"]`
 * returns `Object.prototype` (a truthy stale bucket → pollution + a crash when
 * `.providers.includes` hits `undefined`), and `map["__proto__"] = x` silently
 * reassigns the prototype rather than storing the value. Null-proto keeps the
 * data (nothing lost) and costs nothing at access time. JSON-serializes as a
 * plain object, so the on-disk day-file format is unchanged.
 */
export function nullMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/**
 * Shallow-copy a plain (possibly `JSON.parse`d) map into a null-prototype map,
 * preserving every own key — including a literal `"__proto__"` key, which
 * `JSON.parse` stores as an own data property and which copies across intact
 * because the null-proto target has no `__proto__` setter to intercept it.
 * Used to rehydrate day-file maps on read-back so the fold path is as safe as
 * the write path.
 */
export function toNullMap<T>(obj: Record<string, T> | undefined): Record<string, T> {
  return Object.assign(nullMap<T>(), obj ?? {});
}

/**
 * The single definition of "is this record fit to roll up". Both ingestion
 * paths — the cold scan ({@link aggregateRecordsByDay}) and the live daemon
 * fold — must apply this identically, or a rebuilt day disagrees with the
 * day that was accumulated live. Rejects non-finite / negative numerics and
 * empty model names: corrupt input, never real usage, so dropping it loses
 * no genuine data while keeping a poisoned JSONL line out of a frozen day file.
 */
/**
 * Stable per-record fingerprint for dedup. Same logical record arriving twice
 * (e.g. the Codex fork-dedup swapped a sibling and re-emitted identical content
 * from a different file) → same fingerprint → counted once. `sourceFile` is
 * deliberately excluded so the fingerprint is content-stable across the
 * fork-dedup winner-swap. `project` IS included: two different projects
 * hitting the same provider/model at the exact same millisecond with
 * identical token counts are still two distinct records, and without project
 * in the key they'd wrongly collapse into one.
 * `cost` is deliberately EXCLUDED: it is derived (priced after parsing), so
 * the same response can carry different costs depending on when it was seen.
 * The midnight rollover unions yesterday's priced in-memory records with
 * freshly re-read, intentionally unpriced stragglers; with cost in the key the
 * two copies never matched and the response was counted twice into an
 * immutable sealed day.
 * This is the SINGLE definition shared by the live fold (DailyAccumulator)
 * and the cold-scan rebuild (aggregateRecordsByDay), so a rebuilt day dedups
 * identically to the day accumulated live. Fingerprints live only in memory.
 */
export function recordFingerprint(r: TokenRecord): string {
  // OpenCode and Kilo share a message format. Parallel calls can have the
  // same timestamp and counts, while a replay retains the same message ID.
  const response = stableResponseKey(r);
  if (response) return `response|${response}`;
  return `${r.timestamp}|${r.provider}|${r.model}|${r.project}|${r.inputTokens}|${r.outputTokens}|${r.cacheReadTokens}|${r.cacheWriteTokens}|${r.reasoningTokens}`;
}

export function isValidRecord(r: TokenRecord): boolean {
  const nums = [
    r.timestamp,
    r.inputTokens,
    r.outputTokens,
    r.cacheReadTokens,
    r.cacheWriteTokens,
    r.reasoningTokens,
    r.cost,
  ];
  for (const n of nums) {
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return false;
  }
  if (
    r.cacheWrite1hTokens !== undefined &&
    (typeof r.cacheWrite1hTokens !== "number" ||
      !Number.isFinite(r.cacheWrite1hTokens) ||
      r.cacheWrite1hTokens < 0)
  ) {
    return false;
  }
  return typeof r.model === "string" && r.model.length > 0;
}

function newDay(date: string): DailyAggregate {
  return {
    date,
    cost: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    recordCount: 0,
    firstUsed: Number.POSITIVE_INFINITY,
    lastUsed: Number.NEGATIVE_INFINITY,
    models: nullMap(),
    projects: nullMap(),
    providers: nullMap(),
    costByHour: emptyCostByHour(),
  };
}

/**
 * Roll an array of records up into per-day aggregates. Sorted by date ascending.
 * Single pass, O(N) over records + O(M) finalize pass over distinct days.
 *
 * The cost, token, and record-count totals at every level (day / per-model /
 * per-project / per-provider) are sums of the same underlying field on each
 * record, so a record never contributes to more than one bucket per level.
 */
export function aggregateRecordsByDay(records: TokenRecord[]): DailyAggregate[] {
  const byDate = new Map<string, DailyAggregate>();
  // Per-day fingerprint dedup, mirroring DailyAccumulator's live fold: a record
  // whose fingerprint was already folded into the same day is skipped, so a
  // cold rebuild collapses fork/resume duplicates identically to live and never
  // over-counts a gap-filled day.
  const seenByDate = new Map<string, Set<string>>();

  for (const r of reconcileResponseRecords(records)) {
    // Same validity gate as the live fold path, so a cold rebuild produces
    // byte-identical day totals to what was accumulated live.
    if (!isValidRecord(r)) continue;

    const date = localDateKey(r.timestamp);
    let day = byDate.get(date);
    let seen = seenByDate.get(date);
    if (!day) {
      day = newDay(date);
      byDate.set(date, day);
      seen = new Set<string>();
      seenByDate.set(date, seen);
    }
    const fp = recordFingerprint(r);
    if (seen!.has(fp)) continue;
    seen!.add(fp);

    // Day-level totals.
    day.cost += r.cost;
    addBuckets(day, r);
    foldCostByHour(day, r);
    day.recordCount++;
    if (r.timestamp < day.firstUsed) day.firstUsed = r.timestamp;
    if (r.timestamp > day.lastUsed) day.lastUsed = r.timestamp;

    // Per-model bucket.
    let model = day.models[r.model];
    if (!model) {
      model = {
        model: r.model,
        providers: [],
        cost: 0,
        totalTokens: 0,
        recordCount: 0,
        ...emptyBuckets(),
      };
      day.models[r.model] = model;
    }
    model.cost += r.cost;
    addBuckets(model, r);
    model.recordCount++;
    if (!model.providers.includes(r.provider)) model.providers.push(r.provider);

    // Per-project bucket.
    let project = day.projects[r.project];
    if (!project) {
      project = {
        project: r.project,
        cost: 0,
        totalTokens: 0,
        recordCount: 0,
        firstUsed: Number.POSITIVE_INFINITY,
        lastUsed: Number.NEGATIVE_INFINITY,
        models: [],
        modelBuckets: nullMap(),
        ...emptyBuckets(),
      };
      day.projects[r.project] = project;
    }
    project.cost += r.cost;
    addBuckets(project, r);
    project.recordCount++;
    if (r.isSubagent) {
      project.subagentTokens = (project.subagentTokens ?? 0) + tokensTotal(r);
      project.subagentCost = (project.subagentCost ?? 0) + r.cost;
      project.subagentRecords = (project.subagentRecords ?? 0) + 1;
    }
    if (r.timestamp < project.firstUsed) project.firstUsed = r.timestamp;
    if (r.timestamp > project.lastUsed) project.lastUsed = r.timestamp;
    if (!project.models.includes(r.model)) project.models.push(r.model);
    // Per-(project, model) cross-cut bucket. Keyed by `${provider} ${model}`
    // so two providers using the same model name (rare but possible) don't
    // collapse.
    const projModelKey = `${r.provider} ${r.model}`;
    let projModel = project.modelBuckets[projModelKey];
    if (!projModel) {
      projModel = {
        model: r.model,
        provider: r.provider,
        cost: 0,
        totalTokens: 0,
        recordCount: 0,
        ...emptyBuckets(),
      };
      project.modelBuckets[projModelKey] = projModel;
    }
    projModel.cost += r.cost;
    addBuckets(projModel, r);
    projModel.recordCount++;
    if (r.isSubagent) {
      projModel.subagentTokens = (projModel.subagentTokens ?? 0) + tokensTotal(r);
      projModel.subagentCost = (projModel.subagentCost ?? 0) + r.cost;
      projModel.subagentRecords = (projModel.subagentRecords ?? 0) + 1;
    }

    // Per-provider bucket.
    let provider = day.providers[r.provider];
    if (!provider) {
      provider = {
        provider: r.provider,
        cost: 0,
        totalTokens: 0,
        recordCount: 0,
        firstUsed: Number.POSITIVE_INFINITY,
        lastUsed: Number.NEGATIVE_INFINITY,
        ...emptyBuckets(),
      };
      day.providers[r.provider] = provider;
    }
    provider.cost += r.cost;
    addBuckets(provider, r);
    provider.recordCount++;
    if (r.timestamp < provider.firstUsed) provider.firstUsed = r.timestamp;
    if (r.timestamp > provider.lastUsed) provider.lastUsed = r.timestamp;
  }

  // Finalize totalTokens (sum of buckets) and sort.
  const days = [...byDate.values()];
  for (const day of days) {
    day.totalTokens = tokensTotal(day);
    for (const m of Object.values(day.models)) m.totalTokens = tokensTotal(m);
    for (const p of Object.values(day.projects)) {
      p.totalTokens = tokensTotal(p);
      if (!Number.isFinite(p.firstUsed)) p.firstUsed = 0;
      if (!Number.isFinite(p.lastUsed)) p.lastUsed = 0;
      for (const pm of Object.values(p.modelBuckets)) pm.totalTokens = tokensTotal(pm);
    }
    for (const pr of Object.values(day.providers)) {
      pr.totalTokens = tokensTotal(pr);
      if (!Number.isFinite(pr.firstUsed)) pr.firstUsed = 0;
      if (!Number.isFinite(pr.lastUsed)) pr.lastUsed = 0;
    }
    // Replace ±Infinity sentinels with 0 for empty days (defensive, shouldn't happen).
    if (!Number.isFinite(day.firstUsed)) day.firstUsed = 0;
    if (!Number.isFinite(day.lastUsed)) day.lastUsed = 0;
  }
  days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return days;
}

/**
 * Sum a list of {@link DailyAggregate} into a single grand total. Useful for
 * `getStats()` (sum aggregates → lifetime), `getModelCosts()` (group by model
 * across days), and any "sum the slice that matches my filter" question.
 *
 * Returns a NEW object — input aggregates are not mutated.
 */
export function sumAggregates(days: Iterable<DailyAggregate>): TotalsRollup {
  const rollup: TotalsRollup = {
    cost: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    recordCount: 0,
    activeDays: 0,
    firstUsed: Number.POSITIVE_INFINITY,
    lastUsed: Number.NEGATIVE_INFINITY,
    models: new Set<string>(),
    projects: new Set<string>(),
    providers: new Set<string>(),
  };
  for (const d of days) {
    rollup.cost += d.cost;
    rollup.inputTokens += d.inputTokens;
    rollup.outputTokens += d.outputTokens;
    rollup.cacheReadTokens += d.cacheReadTokens;
    rollup.cacheWriteTokens += d.cacheWriteTokens;
    rollup.reasoningTokens += d.reasoningTokens;
    rollup.totalTokens += d.totalTokens;
    rollup.recordCount += d.recordCount;
    rollup.activeDays++;
    if (d.firstUsed < rollup.firstUsed) rollup.firstUsed = d.firstUsed;
    if (d.lastUsed > rollup.lastUsed) rollup.lastUsed = d.lastUsed;
    for (const key of Object.keys(d.models)) rollup.models.add(key);
    for (const key of Object.keys(d.projects)) rollup.projects.add(key);
    for (const key of Object.keys(d.providers)) rollup.providers.add(key);
  }
  if (!Number.isFinite(rollup.firstUsed)) rollup.firstUsed = 0;
  if (!Number.isFinite(rollup.lastUsed)) rollup.lastUsed = 0;
  return rollup;
}

export interface TotalsRollup extends TokenBuckets {
  cost: number;
  totalTokens: number;
  recordCount: number;
  activeDays: number;
  firstUsed: number;
  lastUsed: number;
  /** Distinct model / project / provider IDENTIFIERS encountered. The caller
   *  decides whether to count them, resolve aliases, etc. */
  models: Set<string>;
  projects: Set<string>;
  providers: Set<string>;
}

/**
 * Longest run of consecutive calendar days present in the aggregate set, or
 * the current trailing run if it's longer. Same semantics as the streak
 * `getStats()` returns over raw records. Days are expected pre-sorted by date.
 */
export function longestConsecutiveDayStreak(days: DailyAggregate[]): number {
  if (days.length === 0) return 0;
  let longest = 1;
  let current = 1;
  for (let i = 1; i < days.length; i++) {
    const diff =
      (new Date(days[i].date).getTime() - new Date(days[i - 1].date).getTime()) / 86_400_000;
    if (diff === 1) {
      current++;
      if (current > longest) longest = current;
    } else {
      current = 1;
    }
  }
  return Math.max(longest, current);
}

/**
 * Per-day replacement guard for windowed relay rebuilds (Deep Rescan).
 *
 * A sealed day may only be REPLACED by its rebuilt version when the rebuild
 * carries at least as much data — day total AND every provider bucket. Any
 * shrink means the rebuild is missing data the sealed day already has: the raw
 * JSONL behind it was cleaned up (the relay's whole promise is that sealed
 * days survive that), a file read truncated mid-stream, or a provider crashed.
 * The per-provider check matters because a day can GROW overall while one
 * provider's records silently vanish. `force` overrides everything for an
 * explicit "replace it anyway" rescan — e.g. after a parser fix that corrects
 * historical double-counting, where shrinking is the point.
 */
export function shouldKeepSealedDay(
  existing: DailyAggregate,
  rebuilt: DailyAggregate,
  opts: { force: boolean }
): boolean {
  if (opts.force) return false;
  if (rebuilt.totalTokens < existing.totalTokens || losesKnownUsage(existing, rebuilt)) return true;
  // Cost is guarded too: a rebuild with kosha unreadable/offline (enrichCosts
  // is fail-soft) or a model since pruned from the registry re-derives the
  // same tokens at $0 — replacing would zero frozen historical cost. The one
  // cent of slack absorbs float noise from re-summing per-record costs; real
  // downward price corrections go through `force`.
  if (rebuilt.cost + 0.01 < existing.cost) return true;
  for (const [provider, bucket] of Object.entries(existing.providers)) {
    if ((rebuilt.providers[provider]?.totalTokens ?? 0) < bucket.totalTokens) return true;
  }
  return false;
}

function adjustSubagentSubset(
  target: {
    totalTokens: number;
    cost: number;
    recordCount: number;
    subagentTokens?: number;
    subagentCost?: number;
    subagentRecords?: number;
  },
  delta: {
    subagentTokens?: number;
    subagentCost?: number;
    subagentRecords?: number;
  },
  sign: 1 | -1
): void {
  const rawRec = (target.subagentRecords ?? 0) + sign * (delta.subagentRecords ?? 0);
  const subRec = Math.min(target.recordCount, Math.max(0, Math.round(rawRec)));
  const rawTok = (target.subagentTokens ?? 0) + sign * (delta.subagentTokens ?? 0);
  const subTok = Math.min(target.totalTokens, Math.max(0, rawTok));
  const rawCost = (target.subagentCost ?? 0) + sign * (delta.subagentCost ?? 0);
  const subCost = rawCost <= 0 || Math.abs(rawCost) < 1e-12 ? 0 : Math.min(target.cost, rawCost);

  if (subRec <= 0 && subTok <= 0 && subCost <= 0) {
    delete target.subagentRecords;
    delete target.subagentTokens;
    delete target.subagentCost;
    return;
  }
  if (subTok > 0) target.subagentTokens = subTok;
  else delete target.subagentTokens;
  if (subCost > 0) target.subagentCost = subCost;
  else delete target.subagentCost;
  if (subRec > 0) target.subagentRecords = subRec;
  else delete target.subagentRecords;
}

function addBucketTotals(
  target: TokenBuckets & { cost: number; totalTokens: number; recordCount: number },
  src: TokenBuckets & { cost: number; recordCount: number },
  sign: 1 | -1
): void {
  const clamp = (n: number) => Math.max(n, 0);
  target.inputTokens = clamp(target.inputTokens + sign * src.inputTokens);
  target.outputTokens = clamp(target.outputTokens + sign * src.outputTokens);
  target.cacheReadTokens = clamp(target.cacheReadTokens + sign * src.cacheReadTokens);
  target.cacheWriteTokens = clamp(target.cacheWriteTokens + sign * src.cacheWriteTokens);
  target.reasoningTokens = clamp(target.reasoningTokens + sign * src.reasoningTokens);
  const w1h = Math.min(
    target.cacheWriteTokens,
    clamp((target.cacheWrite1hTokens ?? 0) + sign * (src.cacheWrite1hTokens ?? 0))
  );
  if (w1h > 0) target.cacheWrite1hTokens = w1h;
  else delete target.cacheWrite1hTokens;

  const rawCost = target.cost + sign * src.cost;
  target.cost = rawCost <= 0 || Math.abs(rawCost) < 1e-12 ? 0 : rawCost;
  target.recordCount = clamp(target.recordCount + sign * src.recordCount);
  target.totalTokens = tokensTotal(target);
}

export function cloneDay(src: DailyAggregate): DailyAggregate {
  const models = nullMap<ModelDayBucket>();
  for (const [k, m] of Object.entries(src.models)) {
    models[k] = { ...m, providers: [...m.providers] };
  }
  const projects = nullMap<ProjectDayBucket>();
  for (const [k, p] of Object.entries(src.projects)) {
    const modelBuckets = nullMap<ProjectModelDayBucket>();
    for (const [mk, mb] of Object.entries(p.modelBuckets)) modelBuckets[mk] = { ...mb };
    projects[k] = { ...p, models: [...p.models], modelBuckets };
  }
  const providers = nullMap<ProviderDayBucket>();
  for (const [k, pr] of Object.entries(src.providers)) providers[k] = { ...pr };

  return {
    ...src,
    models,
    projects,
    providers,
    ...(src.costByHour ? { costByHour: [...src.costByHour] } : {}),
    ...(src.prices ? { prices: structuredClone(src.prices) } : {}),
  };
}

function isEmptyBucket(b: { recordCount: number; totalTokens: number; cost: number }): boolean {
  return b.recordCount <= 0 || (b.totalTokens <= 0 && b.cost <= 0);
}

/**
 * Subtract deleted records' rolled-up delta from a sealed day aggregate.
 * Returns null when no records remain on that day so the caller removes the
 * day file instead of leaving a zeroed day behind. Preserves null-prototype maps
 * and all validateable aggregate invariants.
 */
export function subtractDailyAggregate(
  base: DailyAggregate,
  delta: DailyAggregate
): DailyAggregate | null {
  const out = cloneDay(base);
  addBucketTotals(out, delta, -1);
  if (isEmptyBucket(out)) return null;

  if (out.costByHour && delta.costByHour) {
    for (let h = 0; h < 24; h++) {
      const v = (out.costByHour[h] ?? 0) - (delta.costByHour[h] ?? 0);
      out.costByHour[h] = v <= 0 || v < 1e-12 ? 0 : v;
    }
  }

  for (const [k, dp] of Object.entries(delta.providers)) {
    const target = out.providers[k];
    if (!target) continue;
    addBucketTotals(target, dp, -1);
    if (isEmptyBucket(target)) delete out.providers[k];
  }

  // Track which providers actually remain per model using remaining project
  // cross-cut buckets so model.providers stays exact.
  for (const [k, dproj] of Object.entries(delta.projects)) {
    const target = out.projects[k];
    if (!target) continue;
    addBucketTotals(target, dproj, -1);
    adjustSubagentSubset(target, dproj, -1);
    for (const [mk, dmb] of Object.entries(dproj.modelBuckets)) {
      const mb = target.modelBuckets[mk];
      if (!mb) continue;
      addBucketTotals(mb, dmb, -1);
      adjustSubagentSubset(mb, dmb, -1);
      if (isEmptyBucket(mb)) delete target.modelBuckets[mk];
    }
    if (isEmptyBucket(target)) {
      delete out.projects[k];
    } else {
      const bucketModels = [...new Set(Object.values(target.modelBuckets).map((mb) => mb.model))];
      if (bucketModels.length > 0) target.models = bucketModels;
    }
  }

  const providersByModel = new Map<string, Set<ProviderId>>();
  for (const proj of Object.values(out.projects)) {
    for (const mb of Object.values(proj.modelBuckets)) {
      let set = providersByModel.get(mb.model);
      if (!set) {
        set = new Set();
        providersByModel.set(mb.model, set);
      }
      set.add(mb.provider);
    }
  }

  for (const [k, dm] of Object.entries(delta.models)) {
    const target = out.models[k];
    if (!target) continue;
    addBucketTotals(target, dm, -1);
    if (isEmptyBucket(target)) {
      delete out.models[k];
      if (out.prices) delete out.prices[k];
    } else {
      const active = providersByModel.get(k);
      if (active && active.size > 0) {
        target.providers = [...active];
      } else {
        target.providers = target.providers.filter((pr) => Boolean(out.providers[pr]));
      }
    }
  }

  // Legacy days without project modelBuckets fall back to remaining day models
  // only after deleted models have been removed from `out.models`.
  for (const proj of Object.values(out.projects)) {
    if (Object.keys(proj.modelBuckets).length === 0) {
      proj.models = proj.models.filter((m) => Boolean(out.models[m]));
    }
  }

  return out;
}

/**
 * Merge newly added records' rolled-up aggregate into an existing day without
 * discarding any aged-out provider or model buckets that `base` already held.
 */
export function mergeDailyAggregate(
  base: DailyAggregate,
  addition: DailyAggregate
): DailyAggregate {
  const out = cloneDay(base);
  addBucketTotals(out, addition, 1);
  if (addition.firstUsed > 0 && (out.firstUsed === 0 || addition.firstUsed < out.firstUsed)) {
    out.firstUsed = addition.firstUsed;
  }
  if (addition.lastUsed > out.lastUsed) {
    out.lastUsed = addition.lastUsed;
  }

  if (out.costByHour && addition.costByHour) {
    for (let h = 0; h < 24; h++) {
      out.costByHour[h] = (out.costByHour[h] ?? 0) + (addition.costByHour[h] ?? 0);
    }
  }

  for (const [k, addM] of Object.entries(addition.models)) {
    const existing = out.models[k];
    if (!existing) {
      out.models[k] = { ...addM, providers: [...addM.providers] };
    } else {
      addBucketTotals(existing, addM, 1);
      for (const p of addM.providers) {
        if (!existing.providers.includes(p)) existing.providers.push(p);
      }
    }
  }

  for (const [k, addProj] of Object.entries(addition.projects)) {
    const existing = out.projects[k];
    if (!existing) {
      const modelBuckets = nullMap<ProjectModelDayBucket>();
      for (const [mk, mb] of Object.entries(addProj.modelBuckets)) modelBuckets[mk] = { ...mb };
      out.projects[k] = { ...addProj, models: [...addProj.models], modelBuckets };
    } else {
      addBucketTotals(existing, addProj, 1);
      adjustSubagentSubset(existing, addProj, 1);
      if (
        addProj.firstUsed > 0 &&
        (existing.firstUsed === 0 || addProj.firstUsed < existing.firstUsed)
      ) {
        existing.firstUsed = addProj.firstUsed;
      }
      if (addProj.lastUsed > existing.lastUsed) existing.lastUsed = addProj.lastUsed;
      for (const m of addProj.models) {
        if (!existing.models.includes(m)) existing.models.push(m);
      }
      for (const [mk, addMb] of Object.entries(addProj.modelBuckets)) {
        const existingMb = existing.modelBuckets[mk];
        if (!existingMb) existing.modelBuckets[mk] = { ...addMb };
        else {
          addBucketTotals(existingMb, addMb, 1);
          adjustSubagentSubset(existingMb, addMb, 1);
        }
      }
    }
  }

  for (const [k, addPr] of Object.entries(addition.providers)) {
    const existing = out.providers[k];
    if (!existing) {
      out.providers[k] = { ...addPr };
    } else {
      addBucketTotals(existing, addPr, 1);
      if (
        addPr.firstUsed > 0 &&
        (existing.firstUsed === 0 || addPr.firstUsed < existing.firstUsed)
      ) {
        existing.firstUsed = addPr.firstUsed;
      }
      if (addPr.lastUsed > existing.lastUsed) existing.lastUsed = addPr.lastUsed;
    }
  }

  if (addition.prices) {
    out.prices = { ...(out.prices ?? {}), ...structuredClone(addition.prices) };
    // Existing cards win so original sealed rates stay immutable.
    if (base.prices) {
      for (const [m, card] of Object.entries(base.prices)) {
        out.prices[m] = structuredClone(card);
      }
    }
  }

  return out;
}

const fields = [
  "inputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "cacheWrite1hTokens",
  "outputTokens",
  "reasoningTokens",
] as const;
function losesBuckets(before: TokenBuckets, after?: TokenBuckets) {
  return fields.some((k) => (before[k] ?? 0) > (after?.[k] ?? 0));
}
export function losesKnownUsage(before: DailyAggregate, after: DailyAggregate) {
  if (losesBuckets(before, after)) return true;
  for (const dimension of ["providers", "models", "projects"] as const) {
    for (const [key, bucket] of Object.entries(before[dimension])) {
      if (losesBuckets(bucket, after[dimension][key])) return true;
    }
  }
  return false;
}
