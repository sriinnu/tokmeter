/**
 * @sriinnu/tokmeter-core — Per-day immutable aggregate store.
 *
 * The "relay race" disk layout: each completed day is one immutable file on
 * disk under `~/.cache/tokmeter/aggregates/YYYY-MM-DD.json`. Files are
 * write-once-ever; midnight rollover creates a new file but never touches the
 * old ones. Today lives in memory only ({@link DailyAccumulator}) and is
 * persisted to its `<today>.json` file exactly once, at the moment it
 * stops being today.
 *
 * Why a directory instead of one big snapshot file:
 *   1. True write-once per day — no file ever gets rewritten, eliminating
 *      partial-write / corruption windows for historical data.
 *   2. Bounded RAM: load N most-recent days; older days lazy-load on demand.
 *   3. Sync across machines is literally `rsync` — each file is a unit,
 *      union-merge across hosts gives unified token usage without coordination.
 *   4. Language-agnostic: a Rust / Python / Swift reader just walks the dir.
 *   5. Inspectable: `ls aggregates/` shows your history; `cat <day>.json |
 *      jq` opens any day in isolation.
 *
 * The {@link aggregates.ts} module owns the per-day SHAPE; this module owns
 * the on-disk LAYOUT + the live in-memory accumulator.
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  aggregateRecordsByDay,
  cacheWrite1hShare,
  type DailyAggregate,
  emptyCostByHour,
  foldCostByHour,
  isValidRecord,
  type ModelDayBucket,
  nullMap,
  type ProjectDayBucket,
  type ProjectModelDayBucket,
  type ProviderDayBucket,
  recordFingerprint,
  type TokenBuckets,
  toNullMap,
} from "./aggregates.js";
import { contextPricing } from "./context-pricing.js";
import { localDateKey } from "./date-utils.js";
import type { DayPrice, DayPrices } from "./day-prices.js";
import { ensurePrivateDirectory, ensurePrivateFile, withFileLockSync } from "./private-files.js";
import { mergeResponseMaxima, stableResponseKey } from "./response-identity.js";
import type { TokenRecord } from "./types.js";

const STORE_DIR_NAME = ".cache/tokmeter/aggregates";
const DATE_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.json$/;
const MAX_AGGREGATE_FILE_BYTES = 64 * 1024 * 1024;
const REQUIRED_BUCKET_FIELDS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
] as const;
const PRICE_RATE_FIELDS = [
  "inputPerMillion",
  "outputPerMillion",
  "cacheReadPerMillion",
  "cacheWritePerMillion",
  "cacheWrite1hPerMillion",
  "reasoningInputPerMillion",
  "reasoningOutputPerMillion",
] as const;
const PRICE_SOURCES = new Set([
  "override",
  "kosha-exact",
  "kosha-fuzzy",
  "kosha-provider",
  "manifest",
  "seeded",
  "unpriced",
  "implied",
]);

/**
 * Validate a YYYY-MM-DD string against a real calendar date — the regex above
 * only checks digit shape, so `2026-13-99.json` would match without this. Any
 * stray garbage file whose name happens to fit the digit pattern must NOT
 * make it into the aggregates Map (would key by an unreachable bogus date).
 */
function isValidDateKey(s: string): boolean {
  const [Y, M, D] = s.split("-").map(Number);
  if (M < 1 || M > 12 || D < 1 || D > 31) return false;
  const d = new Date(Y, M - 1, D);
  return d.getFullYear() === Y && d.getMonth() === M - 1 && d.getDate() === D;
}

/** Directory containing the per-day aggregate files for this user/home. */
export function aggregatesStoreDir(homeDir: string): string {
  return join(homeDir, STORE_DIR_NAME);
}

function ensureStoreDir(homeDir: string): string {
  const dir = aggregatesStoreDir(homeDir);
  ensurePrivateDirectory(join(homeDir, ".cache", "tokmeter"));
  ensurePrivateDirectory(dir);
  return dir;
}

function dayFilePath(homeDir: string, date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isValidDateKey(date)) {
    throw new Error(`Invalid aggregate date key: ${JSON.stringify(date)}`);
  }
  return join(aggregatesStoreDir(homeDir), `${date}.json`);
}

// ─── Listing ────────────────────────────────────────────────────────────────

/**
 * List the date keys (YYYY-MM-DD) of every per-day file present on disk,
 * sorted ascending. Returns [] if the store hasn't been created yet.
 */
export function listDaysOnDisk(homeDir: string): string[] {
  const dir = aggregatesStoreDir(homeDir);
  try {
    statSync(dir);
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw error;
  }
  ensurePrivateDirectory(dir);
  const entries = readdirSync(dir);
  const dates: string[] = [];
  for (const e of entries) {
    const m = DATE_FILE_PATTERN.exec(e);
    if (m && isValidDateKey(m[1])) dates.push(m[1]);
  }
  dates.sort();
  return dates;
}

// ─── Read ──────────────────────────────────────────────────────────────────

/**
 * Read a single per-day aggregate file. A genuinely missing file returns null;
 * an existing file that cannot be read or decoded is an accounting-integrity
 * failure and is surfaced to the caller.
 */
export function readDayFile(
  homeDir: string,
  date: string,
  onRepair?: (message: string) => void
): DailyAggregate | null {
  const path = dayFilePath(homeDir, date);
  let size = 0;
  try {
    size = statSync(path).size;
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
  try {
    if (size > MAX_AGGREGATE_FILE_BYTES) {
      throw new Error(`file exceeds ${MAX_AGGREGATE_FILE_BYTES} bytes`);
    }
    ensurePrivateFile(path);
    const raw = readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw) as DailyAggregate;
    if (parsed.date !== date) {
      throw new Error(`embedded date ${JSON.stringify(parsed.date)} does not match filename`);
    }
    const migrated = forwardMigrateAggregate(parsed);
    const repaired = repairSubBuckets(migrated);
    assertValidAggregate(migrated, date);
    if (repaired.length > 0) {
      onRepair?.(
        `Sealed day ${date}: clamped the 1h cache-write share to its cache writes in ${repaired.length} bucket(s) (${repaired.slice(0, 3).join(", ")}${repaired.length > 3 ? ", …" : ""}). In memory only; the file is unchanged.`
      );
    }
    return migrated;
  } catch (error) {
    throw new Error(`Invalid sealed aggregate for ${date}`, { cause: error });
  }
}

/**
 * In-memory repair of the one inconsistency that is safely repairable: a 1h
 * cache-write share larger than the cache writes it is a subset of. Raw
 * Claude Code data has carried exactly that (1h = 2050, total = 0), and days
 * sealed before the parser clamped it hold the excess. Clamping only lowers a
 * sub-bucket that is excluded from every total and from the day's cost, so no
 * reported token or dollar figure moves. The file on disk is never rewritten.
 * Returns the repaired bucket paths.
 */
function repairSubBuckets(day: DailyAggregate): string[] {
  const repaired: string[] = [];
  const clamp = (bucket: unknown, field: string) => {
    if (!isRecord(bucket)) return;
    const write1h = bucket.cacheWrite1hTokens;
    const total = bucket.cacheWriteTokens;
    if (
      typeof write1h === "number" &&
      typeof total === "number" &&
      Number.isFinite(write1h) &&
      Number.isFinite(total) &&
      total >= 0 &&
      write1h > total
    ) {
      bucket.cacheWrite1hTokens = total;
      repaired.push(field);
    }
  };
  clamp(day, "aggregate");
  for (const [key, model] of Object.entries(day.models ?? {})) clamp(model, `models.${key}`);
  for (const [key, provider] of Object.entries(day.providers ?? {})) {
    clamp(provider, `providers.${key}`);
  }
  for (const [key, project] of Object.entries(day.projects ?? {})) {
    clamp(project, `projects.${key}`);
    for (const [bucketKey, bucket] of Object.entries(project?.modelBuckets ?? {})) {
      clamp(bucket, `projects.${key}.modelBuckets.${bucketKey}`);
    }
  }
  return repaired;
}

function isMissingPathError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

function pathExistsOrThrow(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

/**
 * Backfill fields added after the initial v3 schema for files written by
 * older versions. Per-project `firstUsed`/`lastUsed` default to 0 (the day's
 * raw records aren't kept, so we can't reconstruct exact timestamps — the
 * project-summary consumer treats 0 as "unknown"). Per-project `modelBuckets`
 * default to empty: getModelCosts(project=…) for that historical day yields
 * an empty per-(project, model) cross-cut, which is correct for any file
 * that pre-dates the schema enrichment. New writes always populate both.
 */
function forwardMigrateAggregate(day: DailyAggregate): DailyAggregate {
  // Rehydrate every untrusted-keyed map as null-proto. A day file JSON.parsed
  // back from disk has ordinary-prototype maps, so folding a *new* record whose
  // model/project/provider is "__proto__"/"constructor" would hit Object.proto
  // (pollution + crash). Rehydrating on load makes the fold path as safe as the
  // write path. Runs once per file load — off the per-record hot path.
  day.models = toNullMap(day.models);
  day.providers = toNullMap(day.providers);
  day.projects = toNullMap(day.projects);
  for (const p of Object.values(day.projects)) {
    if (typeof p.firstUsed !== "number") p.firstUsed = 0;
    if (typeof p.lastUsed !== "number") p.lastUsed = 0;
    p.modelBuckets = p.modelBuckets ? toNullMap(p.modelBuckets) : nullMap();
  }
  for (const pr of Object.values(day.providers)) {
    if (typeof pr.firstUsed !== "number") pr.firstUsed = 0;
    if (typeof pr.lastUsed !== "number") pr.lastUsed = 0;
  }
  return day;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertFiniteNonnegative(value: unknown, field: string): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${field} must be a finite non-negative number`);
  }
}

function assertBucket(value: unknown, field: string): asserts value is TokenBuckets {
  if (!isRecord(value)) throw new Error(`${field} must be an object`);
  for (const name of REQUIRED_BUCKET_FIELDS) {
    assertFiniteNonnegative(value[name], `${field}.${name}`);
  }
  if (value.cacheWrite1hTokens !== undefined) {
    assertFiniteNonnegative(value.cacheWrite1hTokens, `${field}.cacheWrite1hTokens`);
    if (value.cacheWrite1hTokens > (value.cacheWriteTokens as number)) {
      throw new Error(`${field}.cacheWrite1hTokens exceeds cacheWriteTokens`);
    }
  }
  assertFiniteNonnegative(value.totalTokens, `${field}.totalTokens`);
  const expected = REQUIRED_BUCKET_FIELDS.reduce((sum, name) => sum + (value[name] as number), 0);
  if (value.totalTokens !== expected) throw new Error(`${field}.totalTokens is inconsistent`);
  assertFiniteNonnegative(value.cost, `${field}.cost`);
  assertFiniteNonnegative(value.recordCount, `${field}.recordCount`);
  if (!Number.isSafeInteger(value.recordCount))
    throw new Error(`${field}.recordCount must be an integer`);
}

function assertStringArray(value: unknown, field: string): asserts value is string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry)) {
    throw new Error(`${field} must be an array of non-empty strings`);
  }
}

function assertSubagentSubset(
  value: Record<string, unknown>,
  field: string,
  totalTokens: number,
  cost: number,
  recordCount: number
): void {
  if (value.subagentTokens !== undefined) {
    assertFiniteNonnegative(value.subagentTokens, `${field}.subagentTokens`);
    if (value.subagentTokens > totalTokens) {
      throw new Error(`${field}.subagentTokens exceeds totalTokens`);
    }
  }
  if (value.subagentCost !== undefined) {
    assertFiniteNonnegative(value.subagentCost, `${field}.subagentCost`);
    if (value.subagentCost > cost + 1e-6) {
      throw new Error(`${field}.subagentCost exceeds cost`);
    }
  }
  if (value.subagentRecords !== undefined) {
    assertFiniteNonnegative(value.subagentRecords, `${field}.subagentRecords`);
    if (!Number.isSafeInteger(value.subagentRecords)) {
      throw new Error(`${field}.subagentRecords must be an integer`);
    }
    if (value.subagentRecords > recordCount) {
      throw new Error(`${field}.subagentRecords exceeds recordCount`);
    }
  }
}

function assertTimestampRange(value: unknown, field: string): void {
  if (!isRecord(value)) throw new Error(`${field} must be an object`);
  assertFiniteNonnegative(value.firstUsed, `${field}.firstUsed`);
  assertFiniteNonnegative(value.lastUsed, `${field}.lastUsed`);
  if (
    (value.recordCount as number) > 0 &&
    (value.firstUsed as number) > (value.lastUsed as number)
  ) {
    throw new Error(`${field} has an invalid timestamp range`);
  }
}

function assertValidAggregate(day: DailyAggregate, expectedDate: string): void {
  if (!isRecord(day)) throw new Error("aggregate must be an object");
  if (day.date !== expectedDate) throw new Error("embedded date does not match filename");
  assertBucket(day, "aggregate");
  assertTimestampRange(day, "aggregate");

  if (!isRecord(day.models) || !isRecord(day.projects) || !isRecord(day.providers)) {
    throw new Error("aggregate breakdowns must be objects");
  }
  for (const [key, model] of Object.entries(day.models)) {
    assertBucket(model, `models.${key}`);
    if (model.model !== key) throw new Error(`models.${key}.model does not match its key`);
    assertStringArray(model.providers, `models.${key}.providers`);
  }
  for (const [key, project] of Object.entries(day.projects)) {
    assertBucket(project, `projects.${key}`);
    if (project.project !== key) throw new Error(`projects.${key}.project does not match its key`);
    assertTimestampRange(project, `projects.${key}`);
    assertStringArray(project.models, `projects.${key}.models`);
    assertSubagentSubset(
      project as unknown as Record<string, unknown>,
      `projects.${key}`,
      project.totalTokens,
      project.cost,
      project.recordCount
    );
    if (!isRecord(project.modelBuckets)) {
      throw new Error(`projects.${key}.modelBuckets must be an object`);
    }
    for (const [bucketKey, bucket] of Object.entries(project.modelBuckets)) {
      assertBucket(bucket, `projects.${key}.modelBuckets.${bucketKey}`);
      if (typeof bucket.model !== "string" || !bucket.model) {
        throw new Error(`projects.${key}.modelBuckets.${bucketKey}.model must be non-empty`);
      }
      if (typeof bucket.provider !== "string" || !bucket.provider) {
        throw new Error(`projects.${key}.modelBuckets.${bucketKey}.provider must be non-empty`);
      }
      assertSubagentSubset(
        bucket as unknown as Record<string, unknown>,
        `projects.${key}.modelBuckets.${bucketKey}`,
        bucket.totalTokens,
        bucket.cost,
        bucket.recordCount
      );
    }
  }
  for (const [key, provider] of Object.entries(day.providers)) {
    assertBucket(provider, `providers.${key}`);
    if (provider.provider !== key) {
      throw new Error(`providers.${key}.provider does not match its key`);
    }
    assertTimestampRange(provider, `providers.${key}`);
  }
  if (day.costByHour !== undefined) {
    if (day.costByHour.length !== 24) throw new Error("costByHour must contain 24 entries");
    for (const [hour, cost] of day.costByHour.entries()) {
      assertFiniteNonnegative(cost, `costByHour.${hour}`);
    }
  }
  if (day.prices !== undefined) {
    if (!isRecord(day.prices)) throw new Error("prices must be an object");
    for (const [model, price] of Object.entries(day.prices)) {
      if (!isRecord(price) || !isRecord(price.card)) {
        throw new Error(`prices.${model} must contain a price card`);
      }
      if (!PRICE_SOURCES.has(price.source as string)) {
        throw new Error(`prices.${model}.source is invalid`);
      }
      if (price.matchedId !== undefined && typeof price.matchedId !== "string") {
        throw new Error(`prices.${model}.matchedId must be a string`);
      }
      for (const field of PRICE_RATE_FIELDS) {
        if (price.card[field] !== undefined) {
          assertFiniteNonnegative(price.card[field], `prices.${model}.card.${field}`);
        }
      }
      assertFiniteNonnegative(price.card.inputPerMillion, `prices.${model}.card.inputPerMillion`);
      assertFiniteNonnegative(price.card.outputPerMillion, `prices.${model}.card.outputPerMillion`);
      if (!contextPricing(price.card))
        throw new Error(`prices.${model}.card has invalid pricing tiers`);
    }
  }
}

export interface LoadAggregatesOptions {
  daysBack?: number;
  /** Repairs and quarantines, phrased for the scan warnings. */
  onWarning?: (message: string) => void;
  /** Filled with the dates of sealed files that could not be read. */
  quarantined?: Set<string>;
}

/**
 * Load every per-day file present on disk, returning a Map keyed by date.
 * Optional `daysBack` cap loads only the N most-recent days (older files stay
 * on disk, lazy-load later).
 *
 * A sealed day that cannot be read or validated is QUARANTINED: left out of
 * the map, named in `quarantined`, and reported through `onWarning` — never
 * silently dropped, never rewritten. It used to abort the whole load, so one
 * bad bucket in one day (2026-09-16) took every history read down with it:
 * the CLI exited 1 and the daemon could not start. Callers that write the
 * relay must leave quarantined dates alone (the file is still the only copy).
 */
export function loadAggregates(
  homeDir: string,
  opts?: LoadAggregatesOptions
): Map<string, DailyAggregate> {
  const out = new Map<string, DailyAggregate>();
  const all = listDaysOnDisk(homeDir);
  const slice =
    opts?.daysBack && opts.daysBack > 0 && all.length > opts.daysBack
      ? all.slice(-opts.daysBack)
      : all;
  for (const date of slice) {
    let day: DailyAggregate | null;
    try {
      day = readDayFile(homeDir, date, opts?.onWarning);
    } catch (error) {
      opts?.quarantined?.add(date);
      const cause =
        error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
      opts?.onWarning?.(
        `Sealed day ${date} could not be read and is left out of the totals (file kept as-is)${cause}`
      );
      continue;
    }
    if (day) out.set(date, day);
  }
  return out;
}

// ─── Write ─────────────────────────────────────────────────────────────────

/**
 * Atomically + durably write one per-day aggregate. Writes through a
 * per-process `.tmp` sibling, fsyncs the data, then renames — a kill mid-write
 * leaves either the prior file intact or (on first write) no file at all,
 * never a half-written one, and a power loss after the rename can't surface an
 * unflushed (empty/truncated) file in its place.
 *
 * Durability matters here specifically because the relay's promise is "a
 * sealed day never gets lost even if its JSONL is later deleted" — that
 * promise has to survive a hard crash, not just a clean exit. The tmp suffix
 * carries the pid so a daemon and a concurrent CLI cold-scan sealing the same
 * day can't tear each other's temp file.
 *
 * The file is intended to be **write-once**. The function does not refuse
 * overwrites (rollover may legitimately overwrite TODAY's tentative file on
 * the first rollover after a daemon restart that happened to write before
 * midnight), but every caller that expects immutability should check
 * the destination's existence first.
 */
export function writeDayFile(homeDir: string, aggregate: DailyAggregate): void {
  const path = dayFilePath(homeDir, aggregate.date);
  // The reader rejects a day that fails these checks, so writing one would seal
  // a file nobody can load. Refuse it here, where the caller can still react.
  try {
    assertValidAggregate(aggregate, aggregate.date);
  } catch (error) {
    throw new Error(`Refusing to seal an invalid aggregate for ${aggregate.date}`, {
      cause: error,
    });
  }
  const dir = ensureStoreDir(homeDir);
  const tmp = join(dir, `.${randomBytes(12).toString("hex")}.tmp`);
  const payload = JSON.stringify(aggregate);
  if (Buffer.byteLength(payload, "utf-8") > MAX_AGGREGATE_FILE_BYTES) {
    throw new Error(`Refusing to write an aggregate larger than ${MAX_AGGREGATE_FILE_BYTES} bytes`);
  }
  // Write + fsync the data through an explicit fd before the rename so the
  // bytes are on stable storage when the rename makes them visible.
  const fd = openSync(
    tmp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600
  );
  try {
    writeFileSync(fd, payload, { encoding: "utf-8" });
    fsyncSync(fd);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Preserve the original persistence error.
    }
    throw error;
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Preserve the original rename error.
    }
    throw error;
  }
  // fsync the directory so the rename entry itself is durable, not just the
  // file contents. Best-effort: some filesystems reject directory fsync.
  try {
    const dfd = openSync(dir, "r");
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    /* directory fsync unsupported here — file fsync above still holds */
  }
}

/**
 * Remove a per-day file from the store. Used for migration cleanup, never
 * during normal daemon operation — historical days are immutable by design.
 */
export function deleteDayFile(homeDir: string, date: string): void {
  try {
    unlinkSync(dayFilePath(homeDir, date));
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }
}

/** Atomic mtime probe — used by tests + maintenance utilities. */
export function dayFileMtime(homeDir: string, date: string): number | null {
  try {
    return statSync(dayFilePath(homeDir, date)).mtimeMs;
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

/**
 * Seal a rolled-over day into the relay. Called when the daemon crosses
 * midnight and the outgoing {@link DailyAccumulator} holds a now-complete past
 * day: freezing it here means the day survives even if its raw JSONL is later
 * deleted, instead of depending on a later cold-start gap-fill that re-reads
 * the JSONL. Write-once — only persists when the day isn't already on disk, so
 * the immutable on-disk version always wins. Returns the sealed aggregate (so
 * the caller can splice it into its in-memory map) or null when nothing was
 * sealed (no rollover, empty day, or the day is already on disk). Persistence
 * failures propagate so the caller cannot discard the live accumulator while
 * believing the immutable relay copy was safely committed.
 */
export function sealRolledOverDay(
  homeDir: string,
  prev: DailyAccumulator,
  todayKey: string,
  prices?: DayPrices
): DailyAggregate | null {
  if (prev.date >= todayKey || prev.isEmpty()) return null;
  return withFileLockSync(join(ensureStoreDir(homeDir), `.${prev.date}.seal.lock`), () => {
    if (dayFileMtime(homeDir, prev.date) !== null) return null;
    const sealed = prev.seal();
    // The cards the day was priced with (the caller passes none when it can't
    // vouch for them); only models the day actually used.
    if (prices) {
      const used: DayPrices = {};
      for (const m of Object.keys(sealed.models)) if (prices[m]) used[m] = prices[m];
      if (Object.keys(used).length > 0) sealed.prices = used;
    }
    writeDayFile(homeDir, sealed);
    return sealed;
  });
}

// ─── DailyAccumulator — the in-memory "today" runner ───────────────────────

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
  // Subset of cacheWriteTokens — deliberately excluded from tokensTotal().
  const write1h = cacheWrite1hShare(r);
  if (write1h) {
    target.cacheWrite1hTokens = (target.cacheWrite1hTokens ?? 0) + write1h;
  }
}

function subtractCost(current: number, delta: number): number {
  const next = current - delta;
  return next <= 0 || Math.abs(next) < 1e-12 ? 0 : next;
}

function subtractBuckets(target: TokenBuckets, r: TokenRecord): void {
  target.inputTokens = Math.max(0, target.inputTokens - r.inputTokens);
  target.outputTokens = Math.max(0, target.outputTokens - r.outputTokens);
  target.cacheReadTokens = Math.max(0, target.cacheReadTokens - r.cacheReadTokens);
  target.cacheWriteTokens = Math.max(0, target.cacheWriteTokens - r.cacheWriteTokens);
  target.reasoningTokens = Math.max(0, target.reasoningTokens - r.reasoningTokens);
  const write1h = cacheWrite1hShare(r);
  if (target.cacheWrite1hTokens !== undefined) {
    const next1h = Math.min(
      target.cacheWriteTokens,
      Math.max(0, target.cacheWrite1hTokens - write1h)
    );
    if (next1h > 0) target.cacheWrite1hTokens = next1h;
    else delete target.cacheWrite1hTokens;
  }
}

function unfoldCostByHour(day: DailyAggregate, r: TokenRecord): void {
  if (!day.costByHour) return;
  const hour = new Date(r.timestamp).getHours();
  day.costByHour[hour] = subtractCost(day.costByHour[hour] ?? 0, r.cost);
}

function unfoldSubagentSubset(
  target: { subagentTokens?: number; subagentCost?: number; subagentRecords?: number },
  r: TokenRecord
): void {
  const subTok = Math.max(0, (target.subagentTokens ?? 0) - tokensTotal(r));
  const subCost = subtractCost(target.subagentCost ?? 0, r.cost);
  const subRec = Math.max(0, (target.subagentRecords ?? 0) - 1);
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

/**
 * Reverse a previously folded response record before re-folding a promoted
 * version whose metadata (subagent status, project, model, provider, or lower
 * direct cost) changed. Callers must only pass records that were folded into
 * `day` via {@link foldRecordIntoDay}. Note: if another record remains in a
 * bucket whose `firstUsed`/`lastUsed` came from the unfolded record, exact
 * historical bounds cannot be recomputed without per-record timestamps.
 */
export function unfoldRecordFromDay(day: DailyAggregate, r: TokenRecord): void {
  day.cost = subtractCost(day.cost, r.cost);
  subtractBuckets(day, r);
  day.totalTokens = tokensTotal(day);
  unfoldCostByHour(day, r);
  day.recordCount = Math.max(0, day.recordCount - 1);
  if (day.recordCount === 0) {
    day.firstUsed = Number.POSITIVE_INFINITY;
    day.lastUsed = Number.NEGATIVE_INFINITY;
  }

  const projModelKey = `${r.provider} ${r.model}`;
  let removedProjModel = false;
  const project = day.projects[r.project];
  if (project) {
    project.cost = subtractCost(project.cost, r.cost);
    subtractBuckets(project, r);
    project.totalTokens = tokensTotal(project);
    project.recordCount = Math.max(0, project.recordCount - 1);
    if (r.isSubagent) unfoldSubagentSubset(project, r);

    const projModel = project.modelBuckets[projModelKey];
    if (projModel) {
      projModel.cost = subtractCost(projModel.cost, r.cost);
      subtractBuckets(projModel, r);
      projModel.totalTokens = tokensTotal(projModel);
      projModel.recordCount = Math.max(0, projModel.recordCount - 1);
      if (r.isSubagent) unfoldSubagentSubset(projModel, r);
      if (projModel.recordCount === 0) {
        delete project.modelBuckets[projModelKey];
        removedProjModel = true;
      }
    }

    if (project.recordCount === 0) {
      delete day.projects[r.project];
      removedProjModel = true;
    } else if (
      removedProjModel &&
      !Object.values(project.modelBuckets).some((mb) => mb.model === r.model)
    ) {
      project.models = project.models.filter((m) => m !== r.model);
    }
  }

  const model = day.models[r.model];
  if (model) {
    model.cost = subtractCost(model.cost, r.cost);
    subtractBuckets(model, r);
    model.totalTokens = tokensTotal(model);
    model.recordCount = Math.max(0, model.recordCount - 1);
    if (model.recordCount === 0) {
      delete day.models[r.model];
    } else if (
      removedProjModel &&
      !Object.values(day.projects).some((p) => Boolean(p.modelBuckets[projModelKey]))
    ) {
      model.providers = model.providers.filter((p) => p !== r.provider);
    }
  }

  const provider = day.providers[r.provider];
  if (provider) {
    provider.cost = subtractCost(provider.cost, r.cost);
    subtractBuckets(provider, r);
    provider.totalTokens = tokensTotal(provider);
    provider.recordCount = Math.max(0, provider.recordCount - 1);
    if (provider.recordCount === 0) {
      delete day.providers[r.provider];
    }
  }
}

function tokensTotal(b: TokenBuckets): number {
  return (
    b.inputTokens + b.outputTokens + b.cacheReadTokens + b.cacheWriteTokens + b.reasoningTokens
  );
}

/** Minimal current-day state needed to apply later cumulative response deltas. */
function compactResponseState(record: TokenRecord): TokenRecord {
  const write1h = cacheWrite1hShare(record);
  return {
    timestamp: record.timestamp,
    project: record.project,
    provider: record.provider,
    model: record.model,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    cacheReadTokens: record.cacheReadTokens,
    cacheWriteTokens: record.cacheWriteTokens,
    ...(write1h > 0 ? { cacheWrite1hTokens: write1h } : {}),
    reasoningTokens: record.reasoningTokens,
    cost: record.cost,
    ...(record.isSubagent ? { isSubagent: true } : {}),
    ...(record.usage ? { usage: { ...record.usage } } : {}),
    ...(record.apiCallId ? { apiCallId: record.apiCallId } : {}),
    ...(record.upstreamReceiptKey ? { upstreamReceiptKey: record.upstreamReceiptKey } : {}),
  };
}

/**
 * Mutable, in-memory accumulator for the current calendar day. The relay's
 * live leg: every record the daemon parses gets folded in via {@link fold}.
 * At midnight rollover, {@link seal} freezes the accumulator into a
 * {@link DailyAggregate} that gets written once to disk and then replaced by
 * a fresh accumulator for the new day.
 *
 * The accumulator shape is identical to {@link DailyAggregate}, so callers
 * can iterate today's stats with the same code that iterates historical days
 * — there's no "different shape for today" branch anywhere.
 */
export class DailyAccumulator {
  private agg: DailyAggregate;
  /**
   * Records that have been folded in but might be re-emitted by a parser on
   * a subsequent scan (e.g., codex's dedup might re-pick a different file
   * winner). The key is a stable per-record fingerprint; if a record with the
   * same fingerprint arrives twice we skip it instead of double-counting.
   *
   * We dedup at the accumulator level rather than at the parser level so the
   * invariant ("today's total only grows") is enforced regardless of which
   * parser is feeding records in.
   */
  private fingerprints = new Set<string>();
  /** Latest cumulative maxima for identities whose provider ids are trustworthy. */
  private responses = new Map<string, TokenRecord>();

  constructor(date: string) {
    this.agg = makeEmptyDay(date);
  }

  /** YYYY-MM-DD of the day this accumulator is tracking. */
  get date(): string {
    return this.agg.date;
  }

  /** True before any record has been folded in. */
  isEmpty(): boolean {
    return this.agg.recordCount === 0;
  }

  /**
   * Fold a single record into the running aggregate. Idempotent: re-folding
   * the same record (by fingerprint) is a no-op. Returns true if the record
   * was new, false if it was a duplicate OR malformed.
   *
   * A record with a NaN/Infinity/negative numeric field would silently poison
   * every total and break the cache-math invariant (missRate +
   * cacheWriteShare + canonicalRate = 1.0) with no way to recover short of a
   * full rebuild. We drop such records at the door rather than let one bad
   * line corrupt the whole day's aggregate.
   */
  fold(record: TokenRecord): boolean {
    if (!isFoldableRecord(record)) return false;
    const responseKey = stableResponseKey(record);
    if (responseKey) {
      const current = this.responses.get(responseKey);
      if (current) {
        const merged = mergeResponseMaxima(current, record);
        const currentWrite1h = cacheWrite1hShare(current);
        const mergedWrite1h = cacheWrite1hShare(merged);
        const deltaWrite = merged.cacheWriteTokens - current.cacheWriteTokens;
        const deltaWrite1h = mergedWrite1h - currentWrite1h;
        const metadataChanged =
          Boolean(merged.isSubagent) !== Boolean(current.isSubagent) ||
          merged.project !== current.project ||
          merged.model !== current.model ||
          merged.provider !== current.provider ||
          merged.cost < current.cost ||
          deltaWrite1h < 0 ||
          deltaWrite1h > deltaWrite;
        if (metadataChanged) {
          unfoldRecordFromDay(this.agg, current);
          foldRecordIntoDay(this.agg, merged, true);
          this.responses.set(responseKey, compactResponseState(merged));
          return true;
        }
        const delta: TokenRecord = {
          ...current,
          inputTokens: merged.inputTokens - current.inputTokens,
          outputTokens: merged.outputTokens - current.outputTokens,
          cacheReadTokens: merged.cacheReadTokens - current.cacheReadTokens,
          cacheWriteTokens: deltaWrite,
          cacheWrite1hTokens: deltaWrite1h,
          reasoningTokens: merged.reasoningTokens - current.reasoningTokens,
          cost: merged.cost - current.cost,
        };
        this.responses.set(responseKey, compactResponseState(merged));
        if (
          delta.inputTokens === 0 &&
          delta.outputTokens === 0 &&
          delta.cacheReadTokens === 0 &&
          delta.cacheWriteTokens === 0 &&
          delta.cacheWrite1hTokens === 0 &&
          delta.reasoningTokens === 0 &&
          delta.cost === 0
        ) {
          return false;
        }
        foldRecordIntoDay(this.agg, delta, false);
        return true;
      }
      this.responses.set(responseKey, compactResponseState(record));
    }
    const fp = recordFingerprint(record);
    if (this.fingerprints.has(fp)) return false;
    this.fingerprints.add(fp);

    foldRecordIntoDay(this.agg, record);
    return true;
  }

  /** Bulk-fold an array of records. Returns the count newly accepted. */
  foldAll(records: TokenRecord[]): number {
    let added = 0;
    for (const r of records) if (this.fold(r)) added++;
    return added;
  }

  /** Compact proof set used by relay reconciliation; contains no raw usage text. */
  stableResponseRecords() {
    return this.responses.values();
  }

  stableResponseKeys(): ReadonlySet<string> {
    return new Set(this.responses.keys());
  }

  /**
   * Snapshot the running aggregate. Returns a NEW object — the accumulator
   * can keep growing after callers have walked away with the snapshot.
   * Useful for read-side queries (`/api/today`, `getStats()`).
   */
  toAggregate(): DailyAggregate {
    return finalizeDay(cloneAggregate(this.agg));
  }

  /**
   * Seal the accumulator and return the immutable per-day aggregate. After
   * this returns, the accumulator should be replaced for the new day —
   * mutating after seal is a programmer error.
   */
  seal(): DailyAggregate {
    return finalizeDay(this.agg);
  }

  /**
   * Pre-load a sealed aggregate as the accumulator's starting state. Used
   * when restoring today's in-memory state from an unsealed previous run
   * (e.g., daemon restart mid-day): we re-fold every record the daemon has
   * already seen so the running aggregate matches what `seal()` would have
   * produced.
   *
   * Idempotency note: the fingerprint set is reset — callers that hydrate
   * via this method MUST own the input, because we trust it without re-dedup.
   */
  hydrate(seed: DailyAggregate): void {
    this.agg = cloneAggregate(seed);
    this.fingerprints.clear();
    this.responses.clear();
  }
}

/** Deep-clone a DailyAggregate while preserving null-prototype maps on every dictionary. */
function cloneAggregate(agg: DailyAggregate): DailyAggregate {
  const models = nullMap<ModelDayBucket>();
  for (const [k, v] of Object.entries(agg.models)) {
    models[k] = { ...v, providers: [...v.providers] };
  }
  const projects = nullMap<ProjectDayBucket>();
  for (const [k, p] of Object.entries(agg.projects)) {
    const modelBuckets = nullMap<ProjectModelDayBucket>();
    for (const [mk, mv] of Object.entries(p.modelBuckets)) {
      modelBuckets[mk] = { ...mv };
    }
    projects[k] = { ...p, models: [...p.models], modelBuckets };
  }
  const providers = nullMap<ProviderDayBucket>();
  for (const [k, v] of Object.entries(agg.providers)) {
    providers[k] = { ...v };
  }
  let prices: DayPrices | undefined;
  if (agg.prices) {
    prices = nullMap<DayPrice>();
    for (const [k, v] of Object.entries(agg.prices)) {
      const { card } = v;
      prices[k] = {
        ...v,
        card: card.bands || card.schedule || card.cacheWrites ? structuredClone(card) : { ...card },
      };
    }
  }
  return {
    ...agg,
    models,
    projects,
    providers,
    ...(agg.costByHour ? { costByHour: [...agg.costByHour] } : {}),
    ...(prices ? { prices } : {}),
  };
}

function makeEmptyDay(date: string): DailyAggregate {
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
    // Null-proto maps: the live fold path keys these by untrusted model /
    // project / provider names, so a "__proto__"/"constructor" key must be an
    // ordinary data key, not a walk into Object.prototype. Mirrors newDay().
    models: nullMap(),
    projects: nullMap(),
    providers: nullMap(),
    costByHour: emptyCostByHour(),
  };
}

export function foldRecordIntoDay(day: DailyAggregate, r: TokenRecord, countRecord = true): void {
  day.cost += r.cost;
  addBuckets(day, r);
  foldCostByHour(day, r);
  if (countRecord) day.recordCount++;
  if (r.timestamp < day.firstUsed) day.firstUsed = r.timestamp;
  if (r.timestamp > day.lastUsed) day.lastUsed = r.timestamp;

  let model: ModelDayBucket | undefined = day.models[r.model];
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
  if (countRecord) model.recordCount++;
  if (!model.providers.includes(r.provider)) model.providers.push(r.provider);

  let project: ProjectDayBucket | undefined = day.projects[r.project];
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
  if (countRecord) project.recordCount++;
  if (r.isSubagent) {
    project.subagentTokens = (project.subagentTokens ?? 0) + tokensTotal(r);
    project.subagentCost = (project.subagentCost ?? 0) + r.cost;
    if (countRecord) project.subagentRecords = (project.subagentRecords ?? 0) + 1;
  }
  if (r.timestamp < project.firstUsed) project.firstUsed = r.timestamp;
  if (r.timestamp > project.lastUsed) project.lastUsed = r.timestamp;
  if (!project.models.includes(r.model)) project.models.push(r.model);
  // Per-(project, model) cross-cut: same scheme as aggregateRecordsByDay so a
  // record folded here lands in the exact same bucket the cold-scan path
  // produces. Required by getAllProjects / getProjectSummary / getModelCosts
  // (project=…) to compute exact per-project ModelSummary arrays.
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
  if (countRecord) projModel.recordCount++;
  if (r.isSubagent) {
    projModel.subagentTokens = (projModel.subagentTokens ?? 0) + tokensTotal(r);
    projModel.subagentCost = (projModel.subagentCost ?? 0) + r.cost;
    if (countRecord) projModel.subagentRecords = (projModel.subagentRecords ?? 0) + 1;
  }

  let provider: ProviderDayBucket | undefined = day.providers[r.provider];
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
  if (countRecord) provider.recordCount++;
  if (r.timestamp < provider.firstUsed) provider.firstUsed = r.timestamp;
  if (r.timestamp > provider.lastUsed) provider.lastUsed = r.timestamp;
}

export function finalizeDay(day: DailyAggregate): DailyAggregate {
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
  if (!Number.isFinite(day.firstUsed)) day.firstUsed = 0;
  if (!Number.isFinite(day.lastUsed)) day.lastUsed = 0;
  return day;
}

/**
 * Guard against a malformed record poisoning the running aggregate. Every
 * numeric must be a finite, non-negative number; the model identity must be a
 * non-empty string (an empty model key would create a junk bucket). A record
 * that fails any check is dropped — it never reaches {@link foldRecordIntoDay},
 * so totals and the cache-math identity stay sound regardless of upstream
 * parser bugs or hand-edited JSONL.
 */
function isFoldableRecord(r: TokenRecord): boolean {
  // Delegates to the shared validator so the live fold path and the cold-scan
  // rebuild path (aggregateRecordsByDay) apply one identical definition — a
  // rebuilt day can never disagree with the day accumulated live.
  return isValidRecord(r);
}

// ─── Migration helper (one-shot v2/v3-monolith → per-day directory) ────────

/**
 * One-shot migration: split a legacy single-file snapshot (v2 raw records OR
 * v3 monolithic aggregates) into per-day files. Idempotent — runs only if no
 * per-day files exist yet AND a legacy file is present. Safe to call on every
 * cold start; cheap when there's nothing to migrate.
 */
export function migrateMonolithSnapshotIfNeeded(
  homeDir: string,
  legacyFilePath: string,
  reader: () => { records?: TokenRecord[]; days?: DailyAggregate[] } | null
): { migrated: boolean; daysWritten: number } {
  const dir = aggregatesStoreDir(homeDir);
  // If per-day files already exist, the daemon's already on the new world.
  if (pathExistsOrThrow(dir)) {
    const existing = listDaysOnDisk(homeDir);
    if (existing.length > 0) return { migrated: false, daysWritten: 0 };
  }
  if (!pathExistsOrThrow(legacyFilePath)) return { migrated: false, daysWritten: 0 };

  const legacy = reader();
  if (!legacy) return { migrated: false, daysWritten: 0 };

  const days =
    legacy.days && legacy.days.length > 0
      ? legacy.days
      : legacy.records && legacy.records.length > 0
        ? aggregateRecordsByDay(legacy.records)
        : [];

  if (days.length === 0) return { migrated: false, daysWritten: 0 };

  ensureStoreDir(homeDir);
  // Only migrate days strictly before today — today still belongs to the
  // live accumulator, not the immutable store.
  const todayKey = localDateKey();
  let written = 0;
  for (const day of days) {
    if (day.date >= todayKey) continue;
    withFileLockSync(join(ensureStoreDir(homeDir), `.${day.date}.seal.lock`), () => {
      // Another process may have sealed this date after the migration's
      // initial directory check. The immutable relay copy wins.
      if (dayFileMtime(homeDir, day.date) !== null) return;
      writeDayFile(homeDir, day);
      written++;
    });
  }
  return { migrated: true, daysWritten: written };
}
