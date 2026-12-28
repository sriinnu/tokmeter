import { recordReaderSkips } from "./utils/reader-metrics.js";
/**
 * @sriinnu/tokmeter-core — Antigravity 2.x conversation databases.
 *
 * Antigravity 2.x (IDE and CLI) writes one SQLite file per conversation:
 *   ~/.gemini/antigravity/conversations/<cascade id>.db
 *   ~/.gemini/antigravity-cli/conversations/<cascade id>.db
 *
 * No public schema; decoded from the wire format against real files
 * (2026-11-17, 36 databases, 2,412 generations). The parts used here:
 *
 *   gen_metadata.data              one row per generation
 *     .1                           generation
 *       .4                         usage, summed over the calls in .17
 *       .17 (repeated)             one per API call, retries included
 *         .2                       that call's usage
 *           .2 input (uncached)    .3 output total   .4 cache write
 *           .5 cache read          .9 thinking       .10 response
 *           .11 response id
 *       .9.4                       start time {seconds, nanos}
 *       .19                        model id ("gemini-pro-default", …)
 *       .20 (repeated key/value)   "model_enum", "last_step_index", …
 *       .21                        display name ("Gemini 3.1 Pro (High)")
 *   steps.metadata.1               the step's creation time
 *   trajectory_metadata_blob.data  .7 workspace file:// URIs
 *
 * Checked on every real row: .3 == .9 + .10, and the .17 calls sum to .4.
 * Cache read (.5) is usually larger than input (.2), so .2 is uncached input,
 * not a total that contains the cache read. Each call becomes one record,
 * keyed by its response id; a generation with no .17 falls back to .4.
 * Cache write (.4) never appeared in 2,429 real usages; it's read if it ever
 * does, but its provenance stays not_exposed.
 *
 * scripts/oracle/antigravity_oracle.py rebuilds the per-day totals from the
 * same files without tokmeter's code.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { sanitizeDataLabel } from "../display-safety.js";
import { ensurePrivateDirectory, ensurePrivateFile, writePrivateFile } from "../private-files.js";
import { canonicalizeProjectName } from "../project-name.js";
import type { ScanFilterOptions, TokenRecord } from "../types.js";
import { ConversationReader } from "./antigravity-reader.js";
import { mapWithConcurrency } from "./utils/fs-helpers.js";
import {
  createRecord,
  openReadonlySqlite,
  type ReadonlySqlite,
  recordReaderBytes,
  recordReaderCacheOutcome,
  visitRows,
} from "./utils.js";

/** Antigravity's own folders under ~/.gemini that hold conversations/. */
export const CONVERSATION_APP_DIRS = ["antigravity", "antigravity-cli"];

export function conversationDirs(homeDir: string): string[] {
  return CONVERSATION_APP_DIRS.map((d) => join(homeDir, ".gemini", d, "conversations"));
}

/** Every conversation database on disk now. */
export function listConversationDbs(homeDir: string): string[] {
  const out: string[] = [];
  for (const dir of conversationDirs(homeDir)) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names.sort()) if (n.endsWith(".db")) out.push(join(dir, n));
  }
  return out;
}

// ─── Wire format ────────────────────────────────────────────────────
// Generations carry doubles (sampling settings, nested in .15), so wire
// types 1 and 5 are skipped rather than ending the message, in case one ever
// sits at a level read here. Varints are read with multiplication: some are
// 64-bit (an unset -1 in .9.2), which a 32-bit shift would misread.

export interface ProtoField {
  num: number;
  varint?: number;
  bytes?: Uint8Array;
}

type Field = ProtoField;

function readVarint(buf: Uint8Array, offset: number): [number, number] {
  let result = 0;
  let scale = 1;
  let i = offset;
  while (i < buf.length) {
    const byte = buf[i++];
    result += (byte & 0x7f) * scale;
    if ((byte & 0x80) === 0) return [result, i];
    scale *= 128;
  }
  return [result, -1];
}

export function readProtoFields(buf: Uint8Array | undefined): ProtoField[] {
  const out: ProtoField[] = [];
  if (!buf) return out;
  let i = 0;
  while (i < buf.length) {
    const [tag, afterTag] = readVarint(buf, i);
    if (afterTag < 0) break;
    const num = Math.floor(tag / 8);
    const wireType = tag % 8;
    if (wireType === 0) {
      const [value, next] = readVarint(buf, afterTag);
      if (next < 0) break;
      out.push({ num, varint: value });
      i = next;
    } else if (wireType === 2) {
      const [len, next] = readVarint(buf, afterTag);
      if (next < 0 || next + len > buf.length) break;
      out.push({ num, bytes: buf.subarray(next, next + len) });
      i = next + len;
    } else if (wireType === 1) {
      i = afterTag + 8;
    } else if (wireType === 5) {
      i = afterTag + 4;
    } else {
      break;
    }
  }
  return out;
}

const fields = readProtoFields;

const one = (fs: Field[], n: number) => fs.find((f) => f.num === n);
const all = (fs: Field[], n: number) => fs.filter((f) => f.num === n);
const text = (f: Field | undefined) => (f?.bytes ? Buffer.from(f.bytes).toString("utf-8") : "");
const num = (fs: Field[], n: number) => one(fs, n)?.varint ?? 0;

function timeMs(f: Field | undefined): number | undefined {
  if (!f?.bytes) return undefined;
  const t = fields(f.bytes);
  const seconds = num(t, 1);
  if (!seconds) return undefined;
  return seconds * 1000 + Math.floor(num(t, 2) / 1e6);
}

function asBytes(v: unknown): Uint8Array | undefined {
  if (v instanceof Uint8Array) return v;
  if (typeof v === "string") return new Uint8Array(Buffer.from(v, "binary"));
  return undefined;
}

// ─── Decoding one database ──────────────────────────────────────────

// Even a short response ID is a view into the whole generation blob.
// Cache the counts and decoded ID so the blob can be collected.
function decodeUsage(bytes: Uint8Array) {
  const u = fields(bytes);
  const inputTokens = num(u, 2);
  const cacheWriteTokens = num(u, 4);
  const cacheReadTokens = num(u, 5);
  const reasoningTokens = num(u, 9);
  // Without a response count, subtract thinking from combined output.
  const outputTokens = one(u, 10) ? num(u, 10) : Math.max(0, num(u, 3) - reasoningTokens);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    apiCallId: text(one(u, 11)),
  };
}

interface Generation {
  row: number;
  /** Start time, else the time of its last step; undefined when neither exists. */
  timestamp: number | undefined;
  modelId: string;
  display: string;
  modelEnum: string;
  cascadeId: string;
  parentCascadeId: string;
  rootCascadeId: string;
  subagentType: string;
  isSubagent: boolean;
  calls: ReturnType<typeof decodeUsage>[];
}

interface DecodedDb {
  gens: Generation[];
  /** Every step's creation time: what the coverage check counts as activity. */
  stepTimes: number[];
  project: string;
  cwd?: string;
}

function decodeGeneration(row: number, data: Uint8Array, stepTime: Map<number, number>) {
  const gen = one(fields(data), 1)?.bytes;
  if (!gen) return null;
  const g = fields(gen);
  const meta = new Map<string, string>();
  for (const e of all(g, 20)) {
    const kv = fields(e.bytes);
    meta.set(text(one(kv, 1)), text(one(kv, 2)));
  }
  const calls: Generation["calls"] = [];
  for (const c of all(g, 17)) {
    const usage = one(fields(c.bytes), 2)?.bytes;
    if (usage) calls.push(decodeUsage(usage));
  }
  const total = one(g, 4)?.bytes;
  if (calls.length === 0 && total) calls.push(decodeUsage(total));
  const lastStep = meta.get("last_step_index");
  const stepIndex = lastStep !== undefined && /^\d+$/.test(lastStep) ? Number(lastStep) : undefined;
  const cascadeId = meta.get("cascade_id") ?? "";
  const rootCascadeId = meta.get("root_cascade_id") ?? "";
  const parentCascadeId = meta.get("parent_cascade_id") ?? "";
  const subagentType = meta.get("subagent_type") ?? "";
  const isSubagent = Boolean(
    parentCascadeId || subagentType || (rootCascadeId && cascadeId && rootCascadeId !== cascadeId)
  );
  return {
    row,
    timestamp:
      timeMs(one(fields(one(g, 9)?.bytes), 4)) ??
      (stepIndex !== undefined ? stepTime.get(stepIndex) : undefined),
    modelId: text(one(g, 19)),
    display: text(one(g, 21)),
    modelEnum: meta.get("model_enum") ?? "",
    cascadeId,
    parentCascadeId,
    rootCascadeId,
    subagentType,
    isSubagent,
    calls,
  } satisfies Generation;
}

function projectOf(blob: Uint8Array | undefined): { project: string; cwd?: string } {
  const f = fields(blob);
  const uri = text(one(f, 7)) || text(one(fields(one(f, 1)?.bytes), 1));
  if (!uri.startsWith("file://")) return { project: "antigravity" };
  try {
    const path = decodeURIComponent(uri.slice("file://".length));
    return { project: canonicalizeProjectName(path, "antigravity"), cwd: path };
  } catch {
    return { project: "antigravity" };
  }
}

/** SQLite URI for a path: `?` and `#` would otherwise end the filename. */
function immutableUri(path: string): string {
  return `file:${encodeURI(path).replace(/\?/g, "%3F").replace(/#/g, "%23")}?immutable=1`;
}

interface FileState {
  db: string;
  wal: string;
}

async function fileState(dbPath: string): Promise<FileState> {
  const one = async (p: string) => {
    try {
      const s = await stat(p);
      return `${s.size}:${s.mtimeMs}:${s.dev}:${s.ino}:${s.ctimeMs}`;
    } catch {
      return "-";
    }
  };
  return { db: await one(dbPath), wal: await one(`${dbPath}-wal`) };
}

const walBytes = (s: FileState) => (s.wal === "-" ? 0 : Number(s.wal.split(":")[0]));

/**
 * Open a conversation database without writing beside it. These are WAL
 * databases; while Antigravity is closed the -wal is missing or empty, so
 * the main file holds everything and an immutable open reads it exactly —
 * and creates no -shm or -wal in ~/.gemini (a plain read-only open does,
 * under Node; under Bun it fails with SQLITE_CANTOPEN instead). With a live
 * -wal, a plain read-only open sees it.
 */
async function openConversationDb(dbPath: string, liveWal: boolean): Promise<ReadonlySqlite> {
  if (!liveWal) {
    let db: ReadonlySqlite | null = null;
    try {
      db = await openReadonlySqlite(immutableUri(dbPath));
      db.get("SELECT 1 FROM gen_metadata LIMIT 1");
      return db;
    } catch {
      db?.close();
      // A driver without URI filenames (better-sqlite3): plain open below.
    }
  }
  const db = await openReadonlySqlite(dbPath);
  try {
    // A live writer can commit between steps and generations. Closing this
    // handle releases the read transaction even if a decode throws.
    if (liveWal) db.beginRead();
    db.get("SELECT 1 FROM gen_metadata LIMIT 1");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

async function readDb(db: ReadonlySqlite): Promise<DecodedDb> {
  const stepTime = new Map<number, number>();
  await visitRows<{ idx: number; metadata: unknown }>(
    db,
    "SELECT idx, metadata FROM steps",
    (s) => {
      const t = timeMs(one(fields(asBytes(s.metadata)), 1));
      if (t !== undefined) stepTime.set(Number(s.idx), t);
    }
  );
  const gens: Generation[] = [];
  await visitRows<{ idx: number; data: unknown }>(
    db,
    "SELECT idx, data FROM gen_metadata ORDER BY idx",
    (r) => {
      const bytes = asBytes(r.data);
      const g = bytes ? decodeGeneration(Number(r.idx), bytes, stepTime) : null;
      if (g) gens.push(g);
    }
  );
  let blob: Uint8Array | undefined;
  try {
    blob = asBytes(
      db.get<{ data: unknown }>("SELECT data FROM trajectory_metadata_blob LIMIT 1")?.data
    );
  } catch {
    blob = undefined;
  }
  return { gens, stepTimes: [...stepTime.values()], ...projectOf(blob) };
}

/**
 * Decode one database. An immutable read doesn't see a writer, so the file
 * and its -wal are checked again afterwards; if either moved, the read may
 * be torn and is retried once (by then the writer's -wal is live, so the
 * retry reads through it).
 */
export async function decodeDb(dbPath: string): Promise<DecodedDb> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = await fileState(dbPath);
    const liveWal = walBytes(before) > 0;
    const db = await openConversationDb(dbPath, liveWal);
    let decoded: DecodedDb;
    try {
      decoded = await readDb(db);
    } finally {
      db.close();
    }
    if (liveWal) return decoded;
    const after = await fileState(dbPath);
    if (after.db === before.db && after.wal === before.wal) return decoded;
  }
  throw new Error("it changed while being read, twice");
}

// Bounded LRU cache of decoded conversation DBs, keyed by size+mtime of the db
// and its -wal sidecar. A persisted per-home enumNamesCache avoids decoding
// unchanged historical DBs across daemon restarts simply to build the enum -> model map.
const MAX_DECODED_CACHE_ENTRIES = 256;
const ENUM_CACHE_VERSION = 3;
const ENUM_CACHE_STAT_CONCURRENCY = 32;
const DECODE_CONCURRENCY = 16;
const MAX_ENUM_CACHE_BYTES = 10 * 1024 * 1024;
const decodedCache = new Map<string, { key: string; decoded: DecodedDb }>();

interface EnumCacheEntry {
  key: string;
  ids: Map<string, string>;
  displays: Map<string, string>;
}

interface SerializedEnumCacheFile {
  version: number;
  entries: Record<
    string,
    { key: string; ids: Record<string, string>; displays: Record<string, string> }
  >;
}

const enumNamesByHome = new Map<string, Map<string, EnumCacheEntry>>();
const loadedEnumHomes = new Set<string>();
const dirtyEnumHomes = new Set<string>();

function enumCachePath(homeDir: string): string {
  return join(homeDir, ".cache", "tokmeter", "antigravity-enum-names.json");
}

function parseStringMap(raw: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" && v.length > 0) out.set(k, v);
  }
  return out;
}

function getHomeEnumCache(homeDir: string): Map<string, EnumCacheEntry> {
  const homeKey = resolve(homeDir);
  let cache = enumNamesByHome.get(homeKey);
  if (!cache) {
    cache = new Map();
    enumNamesByHome.set(homeKey, cache);
  }
  if (!loadedEnumHomes.has(homeKey)) {
    loadedEnumHomes.add(homeKey);
    const path = enumCachePath(homeKey);
    if (existsSync(path)) {
      try {
        ensurePrivateFile(path);
        const st = statSync(path);
        if (st.size <= MAX_ENUM_CACHE_BYTES) {
          const parsed = JSON.parse(readFileSync(path, "utf-8")) as SerializedEnumCacheFile;
          if (
            parsed &&
            typeof parsed === "object" &&
            !Array.isArray(parsed) &&
            parsed.version === ENUM_CACHE_VERSION &&
            parsed.entries &&
            typeof parsed.entries === "object" &&
            !Array.isArray(parsed.entries)
          ) {
            for (const [dbPath, entry] of Object.entries(parsed.entries)) {
              if (
                !entry ||
                typeof entry !== "object" ||
                Array.isArray(entry) ||
                typeof entry.key !== "string"
              ) {
                continue;
              }
              cache.set(dbPath, {
                key: entry.key,
                ids: parseStringMap(entry.ids),
                displays: parseStringMap(entry.displays),
              });
            }
          }
        }
      } catch {
        // Ignore corrupt or unreadable cache; it will rebuild cleanly from SQLite.
      }
    }
  }
  return cache;
}

function saveHomeEnumCache(homeDir: string, cache: Map<string, EnumCacheEntry>): boolean {
  const homeKey = resolve(homeDir);
  try {
    ensurePrivateDirectory(join(homeKey, ".cache", "tokmeter"));
    const entries: SerializedEnumCacheFile["entries"] = {};
    for (const [dbPath, entry] of cache) {
      entries[dbPath] = {
        key: entry.key,
        ids: Object.fromEntries(entry.ids),
        displays: Object.fromEntries(entry.displays),
      };
    }
    const payload: SerializedEnumCacheFile = { version: ENUM_CACHE_VERSION, entries };
    writePrivateFile(enumCachePath(homeKey), JSON.stringify(payload));
    return true;
  } catch {
    // Best effort: tests or read-only homes still keep the in-memory map.
    return false;
  }
}

function flushHomeEnumCache(homeDir: string): void {
  const homeKey = resolve(homeDir);
  if (!dirtyEnumHomes.has(homeKey)) return;
  const cache = enumNamesByHome.get(homeKey);
  if (!cache) {
    dirtyEnumHomes.delete(homeKey);
    return;
  }
  if (saveHomeEnumCache(homeKey, cache)) {
    dirtyEnumHomes.delete(homeKey);
  }
}

export function clearAntigravityCaches(): void {
  decodedCache.clear();
  enumNamesByHome.clear();
  loadedEnumHomes.clear();
  dirtyEnumHomes.clear();
}

function recordEnumMappingsToCache(
  homeDir: string,
  cache: Map<string, EnumCacheEntry>,
  dbPath: string,
  key: string,
  decoded: DecodedDb
): void {
  const ids = new Map<string, string>();
  const ambiguous = new Set<string>();
  const displays = new Map<string, string>();
  for (const g of decoded.gens) {
    if (!g.modelEnum) continue;
    const canonical = canonicalEnumId(g.modelId, g.display);
    if (canonical && !ambiguous.has(g.modelEnum)) {
      const existing = ids.get(g.modelEnum);
      if (existing && existing !== canonical) {
        ids.delete(g.modelEnum);
        displays.delete(g.modelEnum);
        ambiguous.add(g.modelEnum);
      } else {
        ids.set(g.modelEnum, canonical);
      }
    }
    if (g.display && !ambiguous.has(g.modelEnum) && !displays.has(g.modelEnum)) {
      displays.set(g.modelEnum, g.display);
    }
  }
  cache.set(dbPath, { key, ids, displays });
  dirtyEnumHomes.add(resolve(homeDir));
}

/**
 * Lightweight SQLite pass for uncached historical DBs during `modelNames()`:
 * reads only `gen_metadata.data` in `idx` order without querying `steps` or
 * `trajectory_metadata_blob`, matching `decodeDb`'s immutable torn-read guard.
 */
export async function readEnumNamesOnly(dbPath: string): Promise<{
  key: string;
  ids: Map<string, string>;
  displays: Map<string, string>;
}> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = await fileState(dbPath);
    const liveWal = walBytes(before) > 0;
    const db = await openConversationDb(dbPath, liveWal);
    const ids = new Map<string, string>();
    const ambiguous = new Set<string>();
    const displays = new Map<string, string>();
    try {
      await visitRows<{ data: unknown }>(db, "SELECT data FROM gen_metadata ORDER BY idx", (r) => {
        const bytes = asBytes(r.data);
        if (!bytes) return;
        const gen = one(fields(bytes), 1)?.bytes;
        if (!gen) return;
        const g = fields(gen);
        const meta = new Map<string, string>();
        for (const e of all(g, 20)) {
          const kv = fields(e.bytes);
          meta.set(text(one(kv, 1)), text(one(kv, 2)));
        }
        const modelEnum = meta.get("model_enum") ?? "";
        if (!modelEnum) return;
        const modelId = text(one(g, 19));
        const display = text(one(g, 21));
        const canonical = canonicalEnumId(modelId, display);
        if (canonical && !ambiguous.has(modelEnum)) {
          const existing = ids.get(modelEnum);
          if (existing && existing !== canonical) {
            ids.delete(modelEnum);
            displays.delete(modelEnum);
            ambiguous.add(modelEnum);
          } else {
            ids.set(modelEnum, canonical);
          }
        }
        if (display && !ambiguous.has(modelEnum) && !displays.has(modelEnum)) {
          displays.set(modelEnum, display);
        }
      });
    } finally {
      db.close();
    }
    // A write during the scan must invalidate these names on the next read.
    if (liveWal) return { key: `${before.db}|${before.wal}`, ids, displays };
    const after = await fileState(dbPath);
    if (after.db === before.db && after.wal === before.wal) {
      return { key: `${before.db}|${before.wal}`, ids, displays };
    }
  }
  throw new Error("it changed while being read, twice");
}

async function decodeCached(
  dbPath: string,
  homeDir?: string,
  reader?: ConversationReader
): Promise<DecodedDb> {
  const s = await fileState(dbPath);
  const key = `${s.db}|${s.wal}`;
  const hit = decodedCache.get(dbPath);
  if (hit?.key === key) {
    recordReaderCacheOutcome("antigravity", "hit");
    decodedCache.delete(dbPath);
    decodedCache.set(dbPath, hit);
    return hit.decoded;
  }
  recordReaderCacheOutcome("antigravity", "miss");
  const decoded = reader ? await reader.read(dbPath, false) : await decodeDb(dbPath);
  recordReaderBytes("antigravity", (s.db === "-" ? 0 : Number(s.db.split(":")[0])) + walBytes(s));
  if (homeDir) {
    recordEnumMappingsToCache(homeDir, getHomeEnumCache(homeDir), dbPath, key, decoded);
  }
  decodedCache.set(dbPath, { key, decoded });
  if (decodedCache.size > MAX_DECODED_CACHE_ENTRIES) {
    const oldestKey = decodedCache.keys().next().value;
    if (oldestKey !== undefined) decodedCache.delete(oldestKey);
  }
  return decoded;
}

// ─── Model names ────────────────────────────────────────────────────

/**
 * "Gemini 3.1 Pro (High)" → "gemini-3.1-pro"; "Claude Opus 5.5 (High)" → "claude-opus-5-5".
 * The effort suffix isn't a model, and Kosha keys Claude models with hyphens instead of dots.
 */
function slugFromDisplay(display: string): string {
  const slug = display
    .replace(/\([^)]*\)/g, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-");
  return slug.startsWith("claude-") ? slug.replace(/(\d+)\.(\d+)/g, "$1-$2") : slug;
}

const INTERNAL_ROUTING_ID_RE = /(?:-default|-worker-agy|^gemini-(?:pro|flash)-orchestrator)$/i;
const ORCHESTRATOR_CODENAME_RE =
  /^gemini-(?:pro|flash)-orchestrator-(hydrogen|helium|neon|argon|carbon)$/i;
const DISPLAY_ORCHESTRATOR_CODENAME_RE =
  /^orchestrator\s*\(\s*(hydrogen|helium|neon|argon|carbon)\s*\)$/i;
const DISPLAY_GEMINI_CODENAME_RE =
  /^gemini(?:\s+4)?\s+(hydrogen|helium|neon|argon|carbon)(?:\s*\([^)]*\))?$/i;
const EFFORT_TIER_SUFFIX_RE =
  /(?:-tiered-(?:minimal|low|medium|high|xhigh)|-(?:minimal|low|medium|high|xhigh)|-thinking)$/i;
const VENDOR_DISPLAY_RE = /^(?:gemini\s+\d|gemini\s+(?:pro|flash)|claude\s+|gpt-\d)/i;

function stripEffortSuffixes(modelId: string): string {
  let stripped = modelId;
  while (EFFORT_TIER_SUFFIX_RE.test(stripped)) {
    stripped = stripped.replace(EFFORT_TIER_SUFFIX_RE, "");
  }
  return stripped;
}

function canonicalModelFromDisplay(display: string): string {
  const trimmed = display.trim();
  if (!trimmed) return "";
  const orchMatch = DISPLAY_ORCHESTRATOR_CODENAME_RE.exec(trimmed);
  if (orchMatch) {
    return `gemini-4-${orchMatch[1]!.toLowerCase()}`;
  }
  const codenameMatch = DISPLAY_GEMINI_CODENAME_RE.exec(trimmed);
  if (codenameMatch) {
    return `gemini-4-${codenameMatch[1]!.toLowerCase()}`;
  }
  return VENDOR_DISPLAY_RE.test(trimmed) ? slugFromDisplay(trimmed) : "";
}

/**
 * Normalize Antigravity routing aliases and effort/tier suffixes to their
 * canonical model id for unified reporting and Kosha pricing lookup. Distinct
 * pricing tiers (`-fast`, `-lite`, `-mini`, `-nano`, `-pro`, `-flash`, `-batch`)
 * are preserved intact.
 */
export function canonicalizeAntigravityModel(modelId: string, display: string): string {
  const stripped = stripEffortSuffixes(modelId);
  const orchMatch = ORCHESTRATOR_CODENAME_RE.exec(stripped);
  if (orchMatch) {
    return `gemini-4-${orchMatch[1]!.toLowerCase()}`;
  }
  if (!stripped || INTERNAL_ROUTING_ID_RE.test(stripped)) {
    return canonicalModelFromDisplay(display);
  }
  return stripped;
}

function canonicalEnumId(modelId: string, display: string): string {
  return canonicalizeAntigravityModel(modelId, display);
}

interface ModelNames {
  /** model_enum → the model id another row gave it. */
  ids: Map<string, string>;
  /** model_enum → the display name another row gave it. */
  displays: Map<string, string>;
}

/**
 * The enum → name map across every conversation in both folders, so a row
 * that carries only an alias or nothing is named the same however the scan
 * was filtered. Databases are visited in path order; the first name wins.
 */
async function modelNames(homeDir: string, reader?: ConversationReader): Promise<ModelNames> {
  const homeKey = resolve(homeDir);
  const cache = getHomeEnumCache(homeKey);
  const dbs = listConversationDbs(homeKey);
  const dbSet = new Set(dbs);

  for (const cachedPath of [...cache.keys()]) {
    if (!dbSet.has(cachedPath)) {
      cache.delete(cachedPath);
      dirtyEnumHomes.add(homeKey);
    }
  }

  const states = await mapWithConcurrency(dbs, ENUM_CACHE_STAT_CONCURRENCY, async (dbPath) => {
    try {
      const s = await fileState(dbPath);
      return `${s.db}|${s.wal}`;
    } catch {
      return null;
    }
  });

  const names: ModelNames = { ids: new Map(), displays: new Map() };
  const ambiguousIds = new Set<string>();
  for (let i = 0; i < dbs.length; i++) {
    const dbPath = dbs[i]!;
    const key = states[i];
    if (!key) continue;

    let mapping = cache.get(dbPath);
    if (!mapping || mapping.key !== key) {
      const decodedHit = decodedCache.get(dbPath);
      if (decodedHit?.key === key) {
        recordEnumMappingsToCache(homeKey, cache, dbPath, key, decodedHit.decoded);
        mapping = cache.get(dbPath);
      } else {
        try {
          const read = reader ? await reader.read(dbPath, true) : await readEnumNamesOnly(dbPath);
          mapping = { key: read.key, ids: read.ids, displays: read.displays };
          cache.set(dbPath, mapping);
          dirtyEnumHomes.add(homeKey);
        } catch {
          continue;
        }
      }
    }
    if (!mapping) continue;
    for (const [k, v] of mapping.ids) {
      if (ambiguousIds.has(k)) continue;
      const existing = names.ids.get(k);
      if (!existing) {
        names.ids.set(k, v);
      } else if (existing !== v) {
        names.ids.delete(k);
        names.displays.delete(k);
        ambiguousIds.add(k);
      }
    }
    for (const [k, v] of mapping.displays) {
      if (ambiguousIds.has(k)) continue;
      const existing = names.displays.get(k);
      if (!existing || (!canonicalModelFromDisplay(existing) && canonicalModelFromDisplay(v))) {
        names.displays.set(k, v);
      }
    }
  }

  flushHomeEnumCache(homeKey);
  return names;
}

/**
 * The row's own canonicalized id/display first (preventing shared placeholder
 * enums from cross-poisoning), then the unambiguous canonical id its enum has
 * elsewhere, then a display name (own, then its enum's), then the raw alias.
 */
function modelOf(g: Generation, names: ModelNames): string {
  const own = canonicalizeAntigravityModel(g.modelId, g.display);
  if (own) return own;
  const byEnum = g.modelEnum ? names.ids.get(g.modelEnum) : undefined;
  if (byEnum) return canonicalizeAntigravityModel(byEnum, g.display) || byEnum;
  const display = g.display || (g.modelEnum ? names.displays.get(g.modelEnum) : undefined);
  if (display) {
    const fromDisplay = canonicalModelFromDisplay(display);
    if (fromDisplay) return fromDisplay;
    if (g.modelId && INTERNAL_ROUTING_ID_RE.test(stripEffortSuffixes(g.modelId))) {
      return g.modelId;
    }
    return slugFromDisplay(display);
  }
  return g.modelId || "unknown";
}

// ─── Records ────────────────────────────────────────────────────────

function cleanAgentLabel(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const cleaned = sanitizeDataLabel(value, 256);
  return cleaned.length > 0 ? cleaned : undefined;
}

function recordsOf(
  dbPath: string,
  decoded: DecodedDb,
  names: ModelNames
): { records: TokenRecord[]; undated: number } {
  const cascade = basename(dbPath, ".db");
  const records: TokenRecord[] = [];
  let undated = 0;
  for (const g of decoded.gens) {
    const model = modelOf(g, names);
    const agentId = cleanAgentLabel(g.cascadeId) ?? cleanAgentLabel(cascade);
    const rawParent =
      cleanAgentLabel(g.parentCascadeId) ??
      (g.isSubagent ? cleanAgentLabel(g.rootCascadeId) : undefined);
    const parentAgentId = rawParent && rawParent !== agentId ? rawParent : undefined;
    const agentRole = cleanAgentLabel(g.subagentType);
    g.calls.forEach((usage, n) => {
      if (
        !usage.inputTokens &&
        !usage.outputTokens &&
        !usage.cacheReadTokens &&
        !usage.cacheWriteTokens &&
        !usage.reasoningTokens
      )
        return;
      // Never date a billed call by guesswork (e.g. the file's birth time).
      if (g.timestamp === undefined) {
        undated++;
        return;
      }
      records.push(
        createRecord({
          timestamp: g.timestamp,
          provider: "antigravity",
          model,
          project: decoded.project,
          ...(decoded.cwd ? { cwd: decoded.cwd } : {}),
          ...(g.isSubagent ? { isSubagent: true } : {}),
          ...(agentId ? { agentId } : {}),
          ...(parentAgentId ? { parentAgentId } : {}),
          ...(agentRole ? { agentRole } : {}),
          sourceFile: dbPath,
          ...usage,
          apiCallId: usage.apiCallId || `${cascade}:${g.row}:${n}`,
        })
      );
    });
  }
  return { records, undated };
}

/** Records from one conversation database, one per API call. */
export async function readConversationDb(dbPath: string, homeDir?: string): Promise<TokenRecord[]> {
  const decoded = await decodeCached(dbPath, homeDir);
  const names = homeDir ? await modelNames(homeDir) : { ids: new Map(), displays: new Map() };
  return recordsOf(dbPath, decoded, names).records;
}

/**
 * Whether the conversation shows new activity in [startMs, endMs): a step
 * created then. Opening an old conversation rewrites its file without adding
 * a step, so the coverage check asks this before calling a changed database
 * quiet.
 */
export async function conversationActiveBetween(
  dbPath: string,
  startMs: number,
  endMs: number
): Promise<boolean> {
  try {
    const { stepTimes, gens } = await decodeCached(dbPath);
    const times = [...stepTimes, ...gens.map((g) => g.timestamp ?? 0)];
    return times.some((t) => t >= startMs && t < endMs);
  } catch {
    // Unreadable is worth a look; report it as active so it isn't hidden.
    return true;
  }
}

/** All conversation records, deduped on response id (largest value per bucket). */
export async function scanConversations(
  homeDir: string,
  opts?: ScanFilterOptions
): Promise<{ records: TokenRecord[]; cascades: Set<string> }> {
  const reader = ConversationReader.forScan();
  try {
    return await scanWithReader(homeDir, opts, reader);
  } finally {
    await reader?.close();
  }
}

async function scanWithReader(
  homeDir: string,
  opts?: ScanFilterOptions,
  reader?: ConversationReader
) {
  const cascades = new Set<string>();
  const byId = new Map<string, TokenRecord>();
  let names: ModelNames | null = null;
  const dbs = listConversationDbs(homeDir);
  for (const dbPath of dbs) {
    cascades.add(basename(dbPath, ".db"));
  }

  let activeDbs = dbs;
  if (opts?.modifiedSinceMs !== undefined) {
    const threshold = opts.modifiedSinceMs;
    const modified = await mapWithConcurrency(dbs, ENUM_CACHE_STAT_CONCURRENCY, async (dbPath) => {
      // An empty -wal holds no writes: macOS SQLite leaves one behind.
      let changed = 0;
      for (const f of [dbPath, `${dbPath}-wal`]) {
        try {
          const st = await stat(f);
          if (f === dbPath || st.size > 0) changed = Math.max(changed, st.mtimeMs);
        } catch {
          /* no -wal */
        }
      }
      return changed >= threshold ? dbPath : null;
    });
    activeDbs = modified.filter((p): p is string => p !== null);
  }

  recordReaderSkips("antigravity", dbs.length - activeDbs.length);
  // Visit warm entries before admitting cold misses. With 257+ DBs,
  // scanning in filename order otherwise evicts each entry just before reuse.
  // Restore traversal order before attribution and response ownership.
  const order = new Map(activeDbs.map((path, i) => [path, i]));
  const scheduled = [...activeDbs].sort(
    (a, b) => Number(decodedCache.has(b)) - Number(decodedCache.has(a))
  );
  const decodedResults = await mapWithConcurrency(
    scheduled,
    DECODE_CONCURRENCY,
    async (
      dbPath
    ): Promise<
      | { dbPath: string; decoded: DecodedDb; error?: undefined }
      | { dbPath: string; decoded?: undefined; error: unknown }
    > => {
      try {
        return { dbPath, decoded: await decodeCached(dbPath, homeDir, reader) };
      } catch (error) {
        return { dbPath, error };
      }
    }
  );

  decodedResults.sort((a, b) => order.get(a.dbPath)! - order.get(b.dbPath)!);
  for (const item of decodedResults) {
    if ("error" in item && item.error !== undefined) {
      opts?.onWarning?.(
        `antigravity: skipped ${item.dbPath}: ${
          item.error instanceof Error ? item.error.message : item.error
        }`,
        { file: item.dbPath }
      );
      continue;
    }
    const decoded = item.decoded!;
    const needsEnumNames = decoded.gens.some(
      (g) => !canonicalizeAntigravityModel(g.modelId, g.display)
    );
    if (needsEnumNames) names ??= await modelNames(homeDir, reader);
    const { records, undated } = recordsOf(
      item.dbPath,
      decoded,
      names ?? { ids: new Map(), displays: new Map() }
    );
    if (undated > 0) {
      opts?.onNotice?.(
        `antigravity: ${undated} call(s) in ${item.dbPath} have no time recorded and were not counted`
      );
    }
    for (const r of records) {
      const id = r.apiCallId as string;
      const prev = byId.get(id);
      if (!prev) {
        byId.set(id, r);
        continue;
      }
      // Always promote a non-subagent root record over a subagent duplicate so
      // sourceFile/project/cwd/model belong to the root session regardless of DB
      // filename order; when both share root/subagent status, keep earlier
      // timestamp, resolved model, and populated cwd/project metadata.
      const prevSub = Boolean(prev.isSubagent);
      const nextSub = Boolean(r.isSubagent);
      const useNextBase =
        (prevSub && !nextSub) ||
        (prevSub === nextSub &&
          ((r.timestamp < prev.timestamp && (r.model !== "unknown" || prev.model === "unknown")) ||
            (prev.model === "unknown" && r.model !== "unknown") ||
            (!prev.cwd && Boolean(r.cwd))));
      const base = useNextBase ? r : prev;
      const other = useNextBase ? prev : r;
      if (!prevSub || !nextSub) base.isSubagent = undefined;
      if (other.timestamp < base.timestamp) base.timestamp = other.timestamp;
      if (base.model === "unknown" && other.model !== "unknown") base.model = other.model;
      if (!base.cwd && other.cwd) base.cwd = other.cwd;
      if (base.project === "antigravity" && other.project !== "antigravity") {
        base.project = other.project;
      }
      base.inputTokens = Math.max(base.inputTokens, other.inputTokens);
      base.outputTokens = Math.max(base.outputTokens, other.outputTokens);
      base.cacheReadTokens = Math.max(base.cacheReadTokens, other.cacheReadTokens);
      base.cacheWriteTokens = Math.max(base.cacheWriteTokens, other.cacheWriteTokens);
      base.reasoningTokens = Math.max(base.reasoningTokens, other.reasoningTokens);
      byId.set(id, base);
    }
  }
  flushHomeEnumCache(homeDir);
  return { records: [...byId.values()], cascades };
}
