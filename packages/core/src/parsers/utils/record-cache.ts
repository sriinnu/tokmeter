/**
 * @sriinnu/tokmeter-core — Append-aware disk-persisted parsed-record cache.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  ensurePrivateDirectory,
  ensurePrivateFile,
  writePrivateFile,
} from "../../private-files.js";
import type { TokenRecord } from "../../types.js";
import { decodeCache, encodeCache } from "./cache-codec.js";
import { recordReaderBytes, recordReaderCacheOutcome } from "./reader-metrics.js";

// Caches parsed TokenRecord[] per source file. Three modes:
//
// 1. EXACT HIT: mtime + size unchanged → return cached records (instant)
// 2. APPEND:    mtime changed but size grew → only parse new bytes from
//              the old offset (JSONL files are append-only)
// 3. MISS:      new file, or file shrunk/rewritten → full re-parse
//
// Persists to ~/.cache/tokmeter/scan-cache.json with metadata.
// Old files (from last month, last year) never need re-parsing again.

export interface RecordCacheEntry {
  mtimeMs: number;
  sizeBytes: number;
  dev: number;
  ino: number;
  ctimeMs: number;
  checkpoint: string;
  /** Sidecar metadata mtime (0 = absent) for parsers with sibling metadata files. */
  sidecarMtimeMs?: number;
  records: TokenRecord[];
}

export interface CacheFile {
  version: number;
  pricingVersion?: number;
  createdAt: string;
  lastScanAt: string;
  /**
   * mtime of ~/.kosha/registry.json at the time records were priced. When
   * the current kosha mtime is newer, TokmeterCore knows to reprice on load
   * instead of trusting the frozen `cost` field on cached records.
   */
  koshaMtime?: number;
  /**
   * mtime of ~/.tokmeter/pricing-overrides.json when today's records were
   * priced (0 = no overrides file). An override edit reprices today the same
   * way a kosha refresh does. Optional: older caches read as 0.
   */
  overridesMtime?: number;
  stats: {
    files: number;
    records: number;
    cacheHits: number;
    cacheMisses: number;
    appends: number;
  };
  files: Record<string, RecordCacheEntry>;
}

const CACHE_GC_INTERVAL_MS = 5 * 60 * 1000;
const CACHE_SAVE_MIN_INTERVAL_MS = 60_000;
const CHECKPOINT_BYTES = 4096;

export interface SourceStatHint {
  mtimeMs: number;
  sizeBytes: number;
  dev?: number;
  ino?: number;
  ctimeMs?: number;
}

async function sourceCheckpoint(
  path: string,
  sizeBytes: number
): Promise<{ checkpoint: string; bytesRead: number; dev: number; ino: number; ctimeMs: number }> {
  const fd = await open(path, "r");
  try {
    const source = await fd.stat();
    if (source.size < sizeBytes) throw new Error("source shrank while validating cache");
    const ranges: Array<{ offset: number; length: number }> = [];
    const headLength = Math.min(CHECKPOINT_BYTES, sizeBytes);
    if (headLength > 0) ranges.push({ offset: 0, length: headLength });
    const tailOffset = Math.max(headLength, sizeBytes - CHECKPOINT_BYTES);
    if (tailOffset < sizeBytes) ranges.push({ offset: tailOffset, length: sizeBytes - tailOffset });
    const hash = createHash("sha256");
    hash.update(`${sizeBytes}:`);
    let bytesRead = 0;
    for (const range of ranges) {
      const buffer = Buffer.allocUnsafe(range.length);
      const read = await fd.read(buffer, 0, range.length, range.offset);
      hash.update(`${range.offset}:${read.bytesRead}:`);
      hash.update(buffer.subarray(0, read.bytesRead));
      bytesRead += read.bytesRead;
    }
    return {
      checkpoint: hash.digest("base64url"),
      bytesRead,
      dev: source.dev,
      ino: source.ino,
      ctimeMs: source.ctimeMs,
    };
  } finally {
    await fd.close();
  }
}

interface RecordCacheStore {
  cacheDir: string;
  cacheFile: string;
  entries: Map<string, RecordCacheEntry>;
  stats: {
    files: number;
    records: number;
    cacheHits: number;
    cacheMisses: number;
    appends: number;
  };
  createdAt: string | null;
  koshaMtime: number;
  overridesMtime: number;
  /** Paths observed since the last GC sweep. Cleared each sweep so deleted
   *  files eventually lose immunity and are evicted on a future sweep. */
  touchedPaths: Set<string>;
  lastGcAtMs: number;
  dirty: boolean;
  revision: number;
  lastSavedAtMs: number;
}

const recordCachesByHome = new Map<string, RecordCacheStore>();

function cacheHomeKey(homeDir?: string): string {
  return resolve(homeDir || homedir());
}

/**
 * Cache schema version. Bump this whenever a parser changes how it derives
 * tokens or cost from the source files — old cached records will become
 * invalid and we want to force a fresh scan instead of serving stale data.
 *
 * Version history:
 *  1 — initial
 *  2 — codex/qwen/gemini parsers now subtract cached_input from input_tokens
 *      to match Anthropic semantics (was double-counting cached tokens)
 *  3 — codex parser fixed duplicate records from last_token_usage fallback
 *      (~7% of Codex records were phantom duplicates inflating cost by ~10%)
 *  4 — scan-cache now tracks koshaMtime for reactive repricing when the user
 *      updates ~/.kosha/registry.json (cost field is recomputed on load)
 *  5 — codex parser dedupes forked/replayed rollout files by root ancestor
 *      (fixes 5-10× cost inflation from `codex resume` creating siblings of
 *      the same session) — old caches have duplicated records and must be
 *      discarded to reflect the corrected totals
 *  6 — claude-code parser tags records as kind:"compaction" when a
 *      compact_boundary follows the assistant turn. Existing caches lack
 *      this field, so old records would silently mis-attribute compaction
 *      spend as normal turns. Force a re-parse so the new "% to compaction"
 *      signal is honest from the start.
 *  7 — claude-code parser extracts tool_use block names into TokenRecord.
 *      toolCalls so the bar can break out "% of today's spend by tool"
 *      (Bash, Read, Edit, Task, …). Existing caches don't carry the field
 *      so today's tool-cost view would be blank for cached records — force
 *      a re-parse.
 *  8 — claude-code parser now follows the depth bump (3->5) to pick up
 *      subagent JSONLs under <slug>/<sessionId>/subagents/agent-*.jsonl.
 *      These records were previously invisible (cost vanished from totals).
 *      Records from subagent files are tagged `isSubagent:true`. Existing
 *      caches lack the new files + flag — force a re-parse.
 *  9 — TokenRecord now carries usage provenance and optional compaction
 *      metadata. Old caches lack per-bucket trust markers, so rebuild once.
 * 10 — Codex output_tokens includes reasoning_output_tokens. Normalize the
 *      output bucket to visible output so aggregate totals and pricing do not
 *      count the same generated tokens twice.
 * 11 — Codex per-response token_usage_record support and unknown model fallback.
 * 12 — Preserve explicit tool-reported zero cost instead of repricing it.
 * 13 — claude-code parser dedups on message.id+requestId (one record per API
 *      response). Timestamp-keyed dedup counted a turn once per content-block
 *      line — a parallel-tool-call turn N times. Cached records are inflated;
 *      rebuild.
 * 14 — claude-code records carry cacheWrite1hTokens (the 1h-TTL share of cache
 *      writes, billed at 2× input vs 1.25× for 5m). Cached records lack the
 *      field and were priced as if every write were 5m; rebuild.
 * 15 — claude-code dedup keeps the MAX usage across a response's lines, not
 *      the first: subagent transcripts open with placeholder usage from
 *      message_start and only the last line carries real output tokens.
 *      v13/v14 caches hold first-line values for subagent turns; rebuild.
 * 17 — opencode/kilo-cli read the current `message.data` JSON schema (the
 *      flat `messages` query threw, so every DB-era message was dropped) and
 *      opencode merges legacy JSON with the DB instead of either-or.
 * 18 — opencode free-tier ($0, `-free`/`:free`) records carry cost provenance
 *      "direct", so they render $0.00 instead of "Unavailable". Same for
 *      custom-source lines served by a local runtime (Ollama, LM Studio, …).
 * 19 — codex reads compressed (.jsonl.zst) and archived rollouts, which it
 *      had skipped entirely; also covers #135's chitragupta provider label.
 * 20/21 — display hardening and bounded streaming parser revisions.
 * 22 — Claude append scans cache the exact descriptor snapshot boundary;
 *      older entries can double-count bytes appended during a scan.
 * 23 — bounded JSONL snapshots and cached-record totals prevent append-mode
 *      sessions from bypassing the per-read memory limits.
 * 24 — claude-code clamps the 1h cache-write share to its total, streams
 *      sessions of any size line by line (cached offset = last consumed line,
 *      so a line caught mid-write is re-read), skips oversized lines instead
 *      of refusing the file, and folds a fork-subagent's copy of its parent's
 *      message into the original. v23 caches can hold 1h > total, nothing for
 *      sessions past 128 MiB, and fork duplicates; rebuild.
 * 25 — vscode-copilot replays *.jsonl chat sessions as mutation logs and reads
 *      them under workspaceStorage too. v24 threw on any multi-line session
 *      (failing the whole provider) and never saw workspace *.jsonl sessions.
 * 26 — a record with no usable timestamp is marked timestampInferred and
 *      dated by its file (settleInferredTimes), not the scan's clock. v25
 *      caches hold such records at the time they were first scanned; rebuild.
 * 27 — project names: eval trial folders and per-run temp folders get a
 *      stable name, fixed at parse time; v26 caches hold `1`, `2`, `3`.
 * 28 — Cursor's local database is read as one record per counted bubble, with
 *      the model from its request's user bubble. v26 gave every record in a
 *      conversation the first model seen in it.
 * 29 — OpenCode's session v2 table `session_message` is read too. v28 read
 *      only `message`, which OpenCode stopped writing, so newer messages
 *      (e.g. every Gemini 4 call) were missing.
 * 30 — Antigravity 2.x conversation databases are read: one record per API
 *      call with tokens and model. v29 read only the state.vscdb summaries,
 *      which carry no usage, so every Antigravity call counted 0.
 * 31 — project names: a Claude Code worktree (`<repo>/.claude/worktrees/<n>`)
 *      names as its repo, fixed at parse time; v30 caches hold `agent-a67d…`.
 * 32 — direct-cost provenance: `cline` and `custom-source` record
 *      `usage.cost = "direct"` when carrying a positive tool-reported cost so
 *      repricing never resets those records to $0.
 * 33 — parser accuracy & coverage fixes: Gemini CLI `.jsonl` sessions, model IDs,
 *      and project extraction; Cursor WAL invalidation and quoted CSV fields;
 *      Codex subagent `cwd`/`project` preservation across replayed parent meta;
 *      Antigravity 64-bit proto fields.
 * 34 — ClaudeCodeParser captures verbatim `msg.cwd` when present (instead of
 *      synthesizing a lossy slug-decoded path that breaks hyphenated repo
 *      git attribution) and merges `costUSD` & `toolCalls` across lines.
 * 35 — Antigravity 2.x conversation parser canonicalizes effort/tier suffixes
 *      and internal orchestrator/worker aliases to canonical model IDs and
 *      tags subagent cascades (`parent_cascade_id`, `subagent_type`, or
 *      `root_cascade_id !== cascade_id`) with `isSubagent: true`.
 * 36 — Direct-cost provenance and Antigravity cascade/model normalization.
 * 37 — cache entries bind to file identity plus sampled content at the parsed
 *      boundary; incomplete Claude reads are never persisted.
 * 38 — parsers populate attested agent attribution fields (`agentId`,
 *      `parentAgentId`, `agentName`, `agentRole`, `agentGroup`) on TokenRecord;
 *      rebuild once so cached records carry agent/subagent attribution.
 * 39 — nested/flat depth>=2 Claude sub-sub-agent `parentAgentId` normalization
 *      and append attribution refresh, OpenCode/Kilo session/session_v2/legacy
 *      `parent_id` + `agent` attribution, DeepSeek `parentSession`/`agentPreset`,
 *      CustomSource/Ribhu/Sabha attribution (skipping dotdirs), Cursor
 *      `subagentInfo`, Kimi `state.agents`, and Codex `source.subagent.other`.
 * 40 — first-class Ribhu parser (`~/.ribhu/usage` zero-config, legacy
 *      `customSources` dedup) plus `cost_basis` (`local_no_provider_charge`,
 *      `provider_reported`) and `input_reported`/`output_reported` provenance.
 * 41 — Claude Code 2.1.355+ background `<sessionId>/precompact.json`
 *      compaction usage (`kind: "compaction"` with `threadKey`).
 * 42 — Claude oversized assistant recovery parses depth-0 `message.id` (UUID /
 *      non-`msg_` ids) & `message.model` and allows 0-token lines; Antigravity
 *      canonicalizes bare `gemini-{pro,flash}-orchestrator` and codename
 *      displays (`Orchestrator (Carbon)`, `Gemini Helium (Orchestrator)`)
 *      without shared placeholder enum cross-poisoning.
 */
export const CACHE_VERSION = 42;
// Invalidate today's estimates without discarding parsed records or reopening sealed days.
const PRICING_VERSION = 1;

const workerAvailable = () =>
  !process.versions.bun && existsSync(new URL("./cache-codec.js", import.meta.url));
export async function preloadRecordCache(homeDir: string) {
  const key = cacheHomeKey(homeDir);
  if (recordCachesByHome.has(key) || !workerAvailable()) return;
  const file = join(key, ".cache", "tokmeter", "scan-cache.json");
  try {
    if ((await stat(file)).size < 4 * 1024 * 1024) return;
    ensurePrivateDirectory(join(key, ".cache", "tokmeter"));
    ensurePrivateFile(file);
    const data = await decodeCache(file, CACHE_VERSION);
    // Another in-process reader or invalidation may have won the race.
    if (!recordCachesByHome.has(key)) loadRecordCache(homeDir, data);
  } catch {
    /* fall through to the normal guarded synchronous load */
  }
}
function loadRecordCache(homeDir?: string, decoded?: CacheFile): RecordCacheStore {
  const key = cacheHomeKey(homeDir);
  const existing = recordCachesByHome.get(key);
  if (existing) return existing;
  const cacheDir = join(key, ".cache", "tokmeter");
  const cacheFile = join(cacheDir, "scan-cache.json");
  const store: RecordCacheStore = {
    cacheDir,
    cacheFile,
    entries: new Map(),
    stats: { files: 0, records: 0, cacheHits: 0, cacheMisses: 0, appends: 0 },
    createdAt: null,
    koshaMtime: 0,
    overridesMtime: 0,
    touchedPaths: new Set(),
    lastGcAtMs: 0,
    dirty: false,
    revision: 0,
    lastSavedAtMs: 0,
  };
  recordCachesByHome.set(key, store);
  try {
    ensurePrivateDirectory(cacheDir);
    ensurePrivateFile(cacheFile);
    if (existsSync(cacheFile)) {
      const data = decoded ?? (JSON.parse(readFileSync(cacheFile, "utf-8")) as CacheFile);
      // Reject old cache versions — fall through to empty map so all files
      // get re-parsed with the current parser semantics.
      if (data.version !== CACHE_VERSION) {
        // Flag the rebuild so a long re-parse on first scan after upgrade
        // doesn't look like a hung menubar. stderr keeps it out of stdout
        // (which CLI consumers might be piping into jq).
        console.warn(
          `[tokmeter] scan-cache schema bumped ${data.version} → ${CACHE_VERSION}, rebuilding from JSONL on next scan. One-time cost.`
        );
        store.createdAt = new Date().toISOString();
        return store;
      }
      store.createdAt = data.createdAt;
      store.koshaMtime = data.pricingVersion === PRICING_VERSION ? (data.koshaMtime ?? 0) : 0;
      store.overridesMtime = data.overridesMtime ?? 0;
      for (const [k, v] of Object.entries(data.files)) {
        store.entries.set(k, v);
      }
    }
  } catch {}
  return store;
}

/**
 * Throttled stale-path eviction. A long-lived daemon would otherwise carry
 * cache entries for every file ever scanned in its lifetime, even ones the
 * user has since deleted via `tokmeter cleanup` or that aged out of provider
 * retention. We sweep at most every {@link CACHE_GC_INTERVAL_MS} so a tight
 * scan loop (every 12 s) doesn't fan out N stats per tick.
 *
 * Eviction rule: a path is dropped only if (a) it wasn't observed live since
 * the previous sweep AND (b) it does not exist on disk. `touchedPaths` resets
 * at the end of each sweep so files deleted after an earlier scan do not stay
 * pinned in RAM forever.
 */
function gcStalePathsIfDue(store: RecordCacheStore): void {
  const nowMs = Date.now();
  if (nowMs - store.lastGcAtMs < CACHE_GC_INTERVAL_MS) return;
  store.lastGcAtMs = nowMs;
  for (const key of [...store.entries.keys()]) {
    if (store.touchedPaths.has(key)) continue;
    if (!existsSync(key)) {
      store.entries.delete(key);
      store.revision++;
      store.dirty = true;
    }
  }
  store.touchedPaths.clear();
}

function prepareCache(
  store: RecordCacheStore,
  options?: { force?: boolean; minIntervalMs?: number }
): CacheFile | undefined {
  try {
    gcStalePathsIfDue(store);
    if (!store.dirty) return;
    const minIntervalMs = options?.minIntervalMs ?? CACHE_SAVE_MIN_INTERVAL_MS;
    if (
      !options?.force &&
      store.lastSavedAtMs > 0 &&
      Date.now() - store.lastSavedAtMs < minIntervalMs
    ) {
      return;
    }
    ensurePrivateDirectory(store.cacheDir);
    const data: CacheFile = {
      version: CACHE_VERSION,
      pricingVersion: PRICING_VERSION,
      createdAt: store.createdAt || new Date().toISOString(),
      lastScanAt: new Date().toISOString(),
      koshaMtime: store.koshaMtime,
      overridesMtime: store.overridesMtime,
      stats: {
        ...store.stats,
        files: store.entries.size,
        records: [...store.entries.values()].reduce((s, e) => s + e.records.length, 0),
      },
      files: Object.fromEntries(store.entries),
    };
    return data;
  } catch {
    return;
  }
}
function commitCache(store: RecordCacheStore, body: Buffer | string) {
  writePrivateFile(store.cacheFile, body);
  store.dirty = false;
  store.revision++;
  store.lastSavedAtMs = Date.now();
}
function saveRecordCacheStore(
  store: RecordCacheStore,
  options?: { force?: boolean; minIntervalMs?: number }
) {
  try {
    const data = prepareCache(store, options);
    if (data) commitCache(store, JSON.stringify(data));
  } catch {
    /* cache is optional */
  }
}
const inFlightCacheSaves = new Set<Promise<void>>();

export async function saveRecordCacheAsync(
  homeDir: string,
  options?: { force?: boolean; minIntervalMs?: number }
): Promise<void> {
  const store = loadRecordCache(homeDir);
  const data = prepareCache(store, options);
  if (!data) return;
  const revision = store.revision;
  const task = (async () => {
    try {
      const bytes =
        !options?.force && data.stats.records >= 8000 && workerAvailable()
          ? await encodeCache(data)
          : JSON.stringify(data);
      if (recordCachesByHome.get(cacheHomeKey(homeDir)) === store) {
        if (store.revision === revision) {
          commitCache(store, bytes);
        }
      }
    } catch {
      if (store.revision === revision && recordCachesByHome.get(cacheHomeKey(homeDir)) === store)
        saveRecordCacheStore(store, options);
    }
  })();
  inFlightCacheSaves.add(task);
  try {
    await task;
  } finally {
    inFlightCacheSaves.delete(task);
  }
}

/** Await any in-flight asynchronous scan-cache writes (and their encoder workers). */
export async function flushRecordCacheWrites(): Promise<void> {
  while (inFlightCacheSaves.size > 0) {
    await Promise.allSettled([...inFlightCacheSaves]);
  }
}

/** Kosha registry mtime associated with the currently-loaded cache, or 0. */
export function getCachedKoshaMtime(homeDir?: string): number {
  return loadRecordCache(homeDir).koshaMtime;
}

/** Record the kosha registry mtime that cached `cost` fields were priced against. */
export function setCachedKoshaMtime(mtimeMs: number, homeDir?: string): void {
  const store = loadRecordCache(homeDir);
  if (store.koshaMtime !== mtimeMs) {
    store.koshaMtime = mtimeMs;
    store.revision++;
    store.dirty = true;
  }
}

/** Pricing-overrides mtime associated with the currently-loaded cache, or 0. */
export function getCachedOverridesMtime(homeDir?: string): number {
  return loadRecordCache(homeDir).overridesMtime;
}

/** Record the pricing-overrides mtime that today's cached costs were priced against. */
export function setCachedOverridesMtime(mtimeMs: number, homeDir?: string): void {
  const store = loadRecordCache(homeDir);
  if (store.overridesMtime !== mtimeMs) {
    store.overridesMtime = mtimeMs;
    store.revision++;
    store.dirty = true;
  }
}

/** Mark the record cache for `homeDir` dirty after in-place cost enrichment. */
export function markRecordCacheDirty(homeDir?: string): void {
  const store = loadRecordCache(homeDir);
  store.revision++;
  store.dirty = true;
}

/**
 * Records last parsed for a file, straight from the in-memory cache — no stat,
 * no freshness check, never touches disk. For hot-path readers (a statusline
 * tick) that want "everything the daemon has parsed from this transcript"
 * and can tolerate the tail being as stale as the daemon's refresh cadence.
 */
export function peekCachedRecords(path: string, homeDir?: string): TokenRecord[] | null {
  const entry = loadRecordCache(homeDir).entries.get(path);
  return entry ? [...entry.records] : null;
}

/**
 * Like {@link peekCachedRecords}, but never loads `scan-cache.json` from disk.
 * Returns `null` when the in-memory cache for `homeDir` is not yet loaded
 * (e.g. during daemon warmup before worker preload completes).
 */
export function peekLoadedCachedRecords(path: string, homeDir?: string): TokenRecord[] | null {
  const store = recordCachesByHome.get(cacheHomeKey(homeDir));
  const entry = store?.entries.get(path);
  return entry ? [...entry.records] : null;
}

/**
 * Check cache for a file. Returns one of:
 * - { hit: true, records } — exact match, skip parsing entirely
 * - { hit: false, appendOffset } — file grew, only parse from offset
 * - { hit: false, appendOffset: 0 } — full re-parse needed
 *
 * On miss/append the returned `statHint` is the stat used to decide the
 * branch. Parsers should pass it back to {@link setCachedRecords} so the
 * cache entry reflects the bytes actually parsed (closing the parse-time /
 * cache-set race that would otherwise let a concurrent writer's appended
 * bytes vanish on the next exact-match check).
 */
export async function getCachedRecords(
  path: string,
  homeDir?: string,
  providerId = "unknown"
): Promise<
  | {
      hit: true;
      records: TokenRecord[];
      entryMtimeMs: number;
      entryStat: SourceStatHint;
      sidecarMtimeMs?: number;
    }
  | {
      hit: false;
      appendOffset: number;
      cachedRecords: TokenRecord[];
      statHint?: { mtimeMs: number; sizeBytes: number };
    }
> {
  const store = loadRecordCache(homeDir);
  // Record that we've observed this path live — keeps the GC sweep from
  // evicting files we're actively scanning even if a transient stat fails.
  store.touchedPaths.add(path);
  const entry = store.entries.get(path);
  if (!entry) {
    store.stats.cacheMisses++;
    recordReaderCacheOutcome(providerId, "miss");
    return { hit: false, appendOffset: 0, cachedRecords: [] };
  }
  try {
    const s = await stat(path);
    const statHint: SourceStatHint = {
      mtimeMs: s.mtimeMs,
      sizeBytes: s.size,
      dev: s.dev,
      ino: s.ino,
      ctimeMs: s.ctimeMs,
    };
    // Exact hit: nothing changed
    if (
      s.mtimeMs === entry.mtimeMs &&
      s.size === entry.sizeBytes &&
      s.dev === entry.dev &&
      s.ino === entry.ino &&
      s.ctimeMs === entry.ctimeMs
    ) {
      store.stats.cacheHits++;
      recordReaderCacheOutcome(providerId, "hit");
      return {
        hit: true,
        records: [...entry.records],
        entryMtimeMs: entry.mtimeMs,
        entryStat: {
          mtimeMs: entry.mtimeMs,
          sizeBytes: entry.sizeBytes,
          dev: entry.dev,
          ino: entry.ino,
          ctimeMs: entry.ctimeMs,
        },
        ...(entry.sidecarMtimeMs !== undefined ? { sidecarMtimeMs: entry.sidecarMtimeMs } : {}),
      };
    }

    const sameFile = s.dev === entry.dev && s.ino === entry.ino;
    const validation = sameFile
      ? await sourceCheckpoint(path, entry.sizeBytes)
      : { checkpoint: "", bytesRead: 0 };
    recordReaderBytes(providerId, 0, validation.bytesRead);
    const sameParsedPrefix = sameFile && validation.checkpoint === entry.checkpoint;

    // Growth proves append only when the bytes already parsed still match.
    if (s.size > entry.sizeBytes && sameParsedPrefix) {
      store.stats.appends++;
      recordReaderCacheOutcome(providerId, "append");
      return {
        hit: false,
        appendOffset: entry.sizeBytes,
        cachedRecords: [...entry.records],
        statHint,
      };
    }
    if (s.size === entry.sizeBytes && sameParsedPrefix) {
      entry.mtimeMs = s.mtimeMs;
      entry.ctimeMs = s.ctimeMs;
      store.stats.cacheHits++;
      recordReaderCacheOutcome(providerId, "hit");
      return {
        hit: true,
        records: [...entry.records],
        entryMtimeMs: s.mtimeMs,
        entryStat: statHint,
        ...(entry.sidecarMtimeMs !== undefined ? { sidecarMtimeMs: entry.sidecarMtimeMs } : {}),
      };
    }
    // File shrunk, replaced, or rewritten in place: full re-parse.
    store.stats.cacheMisses++;
    recordReaderCacheOutcome(providerId, "replacement");
    return { hit: false, appendOffset: 0, cachedRecords: [], statHint };
  } catch {
    store.stats.cacheMisses++;
    recordReaderCacheOutcome(providerId, "miss");
    return { hit: false, appendOffset: 0, cachedRecords: [] };
  }
}

/**
 * Cache parsed records for a file, recording current mtime and size.
 *
 * Callers that already stat'd the file during parsing should pass `statHint`
 * — using the stat at parse-time keeps mtime/size in sync with what was
 * actually consumed. If we re-stat here, a writer that appends between parse
 * and cache-set would advance mtime/size, and the next scan's exact-match
 * check would skip the new bytes (silent token loss on append). The hint
 * closes that race.
 */
export async function setCachedRecords(
  path: string,
  records: TokenRecord[],
  statHint?: SourceStatHint,
  homeDir?: string,
  providerId = "unknown",
  sidecarMtimeMs?: number
): Promise<void> {
  const store = loadRecordCache(homeDir);
  store.touchedPaths.add(path);
  const snapshot = [...records];
  try {
    const s = await stat(path);
    const sizeBytes = statHint?.sizeBytes ?? s.size;
    if (
      (statHint?.dev !== undefined && statHint.dev !== s.dev) ||
      (statHint?.ino !== undefined && statHint.ino !== s.ino) ||
      (statHint?.ctimeMs !== undefined && statHint.ctimeMs !== s.ctimeMs)
    ) {
      return;
    }
    const validation = await sourceCheckpoint(path, sizeBytes);
    recordReaderBytes(providerId, 0, validation.bytesRead);
    store.entries.set(path, {
      mtimeMs: statHint?.mtimeMs ?? s.mtimeMs,
      sizeBytes,
      dev: validation.dev,
      ino: validation.ino,
      ctimeMs: validation.ctimeMs,
      checkpoint: validation.checkpoint,
      ...(sidecarMtimeMs !== undefined ? { sidecarMtimeMs } : {}),
      records: snapshot,
    });
    store.revision++;
    store.dirty = true;
  } catch {}
}

/** Flush the in-memory record cache to disk when dirty (throttled unless forced). */
export function saveRecordCacheToDisk(
  homeDir?: string,
  options?: { force?: boolean; minIntervalMs?: number }
): void {
  const store = recordCachesByHome.get(cacheHomeKey(homeDir));
  if (!store) return;
  saveRecordCacheStore(store, options);
}

/** Force-flush every dirty in-memory record cache across all home dirs (for shutdown). */
export function flushAllRecordCaches(): void {
  for (const store of recordCachesByHome.values()) {
    saveRecordCacheStore(store, { force: true });
  }
}

function invalidateInStore(store: RecordCacheStore, paths: string[]): boolean {
  let removed = false;
  for (const p of paths) {
    if (store.entries.delete(p)) removed = true;

    const directoryPrefix = p.endsWith("/") || p.endsWith("\\") ? p : `${p}/`;
    const windowsDirectoryPrefix = p.endsWith("\\") || p.endsWith("/") ? p : `${p}\\`;

    for (const key of store.entries.keys()) {
      if (key.startsWith(directoryPrefix) || key.startsWith(windowsDirectoryPrefix)) {
        store.entries.delete(key);
        removed = true;
      }
    }
  }
  return removed;
}

/** Remove specific entries from both in-memory and disk cache (used after cleanup). */
export function invalidateRecordCache(paths: string[], homeDir?: string): void {
  const stores =
    homeDir !== undefined ? [loadRecordCache(homeDir)] : [...recordCachesByHome.values()];
  if (stores.length === 0 && homeDir === undefined) {
    stores.push(loadRecordCache(undefined));
  }
  for (const store of stores) {
    if (invalidateInStore(store, paths)) {
      store.revision++;
      store.dirty = true;
      saveRecordCacheStore(store, { force: true });
    }
  }
}

/** Clear the entire record cache, forcing a full rescan. */
export function clearRecordCache(homeDir?: string): void {
  const store = loadRecordCache(homeDir);
  store.revision++;
  store.entries.clear();
  store.stats = { files: 0, records: 0, cacheHits: 0, cacheMisses: 0, appends: 0 };
  store.touchedPaths.clear();
  store.lastGcAtMs = 0;
  store.dirty = false;
  store.lastSavedAtMs = 0;
  try {
    if (existsSync(store.cacheFile)) {
      unlinkSync(store.cacheFile);
    }
  } catch {}
}
