/**
 * @sriinnu/tokmeter-core — shared SQLite reader for OpenCode and its forks
 * (Kilo CLI).
 *
 * Current OpenCode (drizzle schema) stores one row per message in `message`,
 * with the whole message — role, modelID, providerID, tokens, cost, time,
 * path — as a JSON blob in `data`. Sessions live in `session` (`directory`)
 * and projects in `project` (`worktree`).
 *
 * An earlier schema kept flat columns in a `messages` table (model_id,
 * input_tokens, ...) with an optional `sessions` table. Both are read here;
 * the parsers used to query only the flat one, so on the current schema the
 * query threw and every DB-era message was silently dropped.
 *
 * OpenCode 1.x+ (session v2, migration 2026-10) writes new messages to
 * `session_message` instead: `type` column ("assistant", "user", ...) and a
 * blob whose model sits at `model.{id,providerID}`, sessions in `session_v2`.
 * The migration copied old rows in and `message` gets no new ones, so the two
 * overlap on id (identical usage, checked on a live install) and each also
 * holds rows the other lacks. Both are read and deduped on message id;
 * reading only `message` silently dropped every message since the switch.
 *
 * OpenCode's `tokens.input` is already the UNCACHED prompt: it subtracts
 * cache reads for OpenAI-style providers and leaves Anthropic-style ones as
 * reported, so it maps straight onto inputTokens without adjustment.
 */

import { sanitizeDataLabel } from "../display-safety.js";
import { withServedBy } from "../pricing.js";
import { canonicalizeProjectName } from "../project-name.js";
import type { ProviderId, TokenRecord } from "../types.js";
import { readOpenCodeInWorker } from "./opencode-reader.js";
import {
  cloneRecords,
  createRecord,
  dbFileStateKey,
  openReadonlySqlite,
  type ReadonlySqlite,
  visitRows,
} from "./utils.js";

/**
 * Safety lookback subtracted from `sinceMs` when querying SQLite so a turn
 * that started shortly before midnight/watermark and completed after it is
 * still captured without full-scanning the entire historical table.
 */
export const OPENCODE_SINCE_LOOKBACK_MS = 2 * 60 * 60 * 1000;

function computeQueryFloor(sinceMs?: number): number | undefined {
  if (sinceMs === undefined || !Number.isFinite(sinceMs)) return undefined;
  return Math.max(0, sinceMs - OPENCODE_SINCE_LOOKBACK_MS);
}

/** Open, read, and close an OpenCode / Kilo CLI SQLite database (worker-safe). */
export async function readOpenCodeDbFile(
  path: string,
  provider: ProviderId,
  sinceMs?: number
): Promise<TokenRecord[]> {
  const db = await openReadonlySqlite(path);
  try {
    return await readOpenCodeDb(db, path, provider, sinceMs);
  } finally {
    db.close();
  }
}

/** The JSON message shape, shared by the `message.data` blob and legacy storage files. */
export interface OpenCodeMessageData {
  id?: string;
  sessionID?: string;
  role?: string;
  agent?: string;
  modelID?: string;
  providerID?: string;
  cost?: number;
  tokens?: {
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: { read?: number; write?: number };
  };
  time?: { created?: number };
  path?: { cwd?: string; root?: string };
}

interface MessageRow {
  id: string;
  time_created: number;
  data: string;
  session_id?: string | null;
  parent_id?: string | null;
  agent?: string | null;
  directory?: string | null;
  worktree?: string | null;
}

/**
 * A `session_message.data` blob (session v2): no role/path, model nested.
 * A migrated row may still carry the v1 fields, so those are read as a
 * fallback rather than labelling it "unknown".
 */
interface SessionMessageData extends Omit<OpenCodeMessageData, "role"> {
  model?: { id?: string; providerID?: string };
  cost?: number;
  tokens?: OpenCodeMessageData["tokens"];
  time?: { created?: number };
}

interface SessionMessageRow {
  id: string;
  time_created: number;
  data: string;
  session_id?: string | null;
  parent_id?: string | null;
  agent?: string | null;
  directory?: string | null;
}

interface FlatMessageRow {
  id?: string;
  model_id?: string;
  provider_id?: string | null;
  input_tokens?: number;
  output_tokens?: number;
  reasoning_tokens?: number;
  cache_read?: number;
  cache_write?: number;
  created_at?: number;
  session_id?: string;
}

interface FlatSessionRow {
  id: string;
  title?: string;
  path?: string;
  cwd?: string;
  parent_id?: string | null;
  agent?: string | null;
}

function cleanLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = sanitizeDataLabel(value, 256);
  return cleaned.length > 0 ? cleaned : undefined;
}

function hasTable(db: ReadonlySqlite, name: string): boolean {
  return !!db.get("SELECT name FROM sqlite_master WHERE type='table' AND name=?", name);
}

function hasColumn(db: ReadonlySqlite, table: string, column: string): boolean {
  return db.all<{ name: string }>(`PRAGMA table_info(${table})`).some((c) => c.name === column);
}

/**
 * Maps one OpenCode JSON message to a TokenRecord, or null when it is not an
 * assistant response with usage. `fallback.cwd` covers messages without
 * `path` (user-side rows never have it; older assistant rows may not).
 * `legacyJson` tags records from the per-message JSON store.
 */
export function openCodeMessageToRecord(
  msg: OpenCodeMessageData | null | undefined,
  provider: ProviderId,
  sourceFile: string,
  fallback: {
    id?: string;
    timestamp?: number;
    cwd?: string | null;
    legacyJson?: boolean;
    sessionId?: string | null;
    parentSessionId?: string | null;
    agentRole?: string | null;
  } = {}
): TokenRecord | null {
  // A row whose JSON is not an object (e.g. "null") must skip, not throw —
  // a throw here would drop every other record in the database.
  if (!msg || typeof msg !== "object") return null;
  if (msg.role !== "assistant" || !msg.tokens || typeof msg.tokens !== "object") return null;

  const cwd = msg.path?.cwd || fallback.cwd || undefined;
  const agentId = cleanLabel(fallback.sessionId ?? msg.sessionID);
  // Note: NEVER read msg.parentID — in OpenCode messages that is a message ID (msg_...).
  // Only session.parent_id / session_v2.parent_id / storage/session parentID denote subagents.
  const rawParent = cleanLabel(fallback.parentSessionId);
  const parentAgentId = rawParent && rawParent !== agentId ? rawParent : undefined;
  const isSubagent = Boolean(parentAgentId);
  const agentRole = cleanLabel(msg.agent ?? fallback.agentRole);
  const t = msg.tokens;
  const rec = createRecord({
    timestamp: msg.time?.created ?? fallback.timestamp,
    provider,
    // The same model costs very differently per route (DeepSeek on Ollama
    // Cloud is half Alibaba's rate), so the record names who served it and
    // pricing looks up that provider's own rate (see splitServedBy).
    model: withServedBy(msg.modelID || "unknown", msg.providerID),
    project: cwd ? canonicalizeProjectName(cwd, provider) : provider,
    cwd,
    sourceFile,
    apiCallId: msg.id || fallback.id,
    ...(agentId ? { agentId } : {}),
    ...(parentAgentId ? { parentAgentId } : {}),
    ...(isSubagent ? { isSubagent: true } : {}),
    ...(agentRole ? { agentRole } : {}),
    // In the database, one file holds every session: name the message so a
    // deleted session's usage can be kept (today-journal.ts). The JSON store
    // has a file per message, which is carried as a file.
    ...(!fallback.legacyJson && (msg.id || fallback.id)
      ? { threadKey: msg.id || fallback.id }
      : {}),
    inputTokens: t.input ?? 0,
    outputTokens: t.output ?? 0,
    reasoningTokens: t.reasoning ?? 0,
    cacheReadTokens: t.cache?.read ?? 0,
    cacheWriteTokens: t.cache?.write ?? 0,
    ...(fallback.legacyJson ? { usage: { source: "tool_json" as const } } : {}),
  });
  // OpenCode prices each response itself (from its models.dev catalog), so a
  // non-zero figure is tool-reported, like Claude Code's costUSD or Cursor's
  // CSV. Marked "direct" so enrichment keeps it and a reprice never swaps it
  // for a kosha estimate — one response must carry one cost.
  if (typeof msg.cost === "number" && msg.cost > 0) {
    rec.cost = msg.cost;
    if (rec.usage) rec.usage.cost = "direct";
  }
  // A free-tier model's $0 is a fact, not missing pricing — mark it reported
  // so enrichment leaves it alone and the UI shows $0.00, not "Unavailable".
  // Only the explicit free variants (OpenCode Zen `-free`, OpenRouter `:free`;
  // OpenCode's own catalog lists them at $0 on every rate): a coding-plan $0
  // is a subscription, which tokmeter prices at API-equivalent rates.
  else if (msg.cost === 0 && isFreeTierModel(msg.modelID ?? "") && rec.usage)
    rec.usage.cost = "direct";
  return rec;
}

export function isFreeTierModel(model: string): boolean {
  return /[-:]free$/i.test(model);
}

/** Keep only the last stable DB read. The scan pipeline mutates prices and provenance. */
export class OpenCodeDatabase {
  private last?: {
    path: string;
    key: string;
    sinceMs?: number;
    records: TokenRecord[];
  };

  constructor(private readonly provider: ProviderId) {}

  async read(path: string, opts?: { sinceMs?: number }): Promise<TokenRecord[]> {
    const sinceMs = opts?.sinceMs;
    const key = await dbFileStateKey(path);
    if (key && this.last?.path === path && this.last.key === key && this.last.sinceMs === sinceMs) {
      return cloneRecords(this.last.records);
    }

    this.last = undefined;
    const records =
      (await readOpenCodeInWorker(path, this.provider, sinceMs)) ??
      (await readOpenCodeDbFile(path, this.provider, sinceMs));
    if (key && key === (await dbFileStateKey(path))) {
      this.last = { path, key, sinceMs, records };
      return cloneRecords(records);
    }
    return records;
  }

  /**
   * True when the database contains an assistant usage row in `[startMs, endMs)`.
   * Returns `true` if the database cannot be opened or has an unrecognized schema
   * so genuine upstream migrations still surface a coverage warning.
   */
  async activeBetween(path: string, startMs: number, endMs: number): Promise<boolean> {
    let db: ReadonlySqlite;
    try {
      db = await openReadonlySqlite(path);
    } catch {
      return true;
    }
    try {
      const hasV2 =
        hasTable(db, "session_message") &&
        ["data", "type", "session_id", "time_created"].every((c) =>
          hasColumn(db, "session_message", c)
        );
      const hasV1 = hasTable(db, "message") && hasColumn(db, "message", "data");
      const hasFlat = hasTable(db, "messages");
      if (!hasV2 && !hasV1 && !hasFlat) return true;

      if (hasV2) {
        const row = db.get<{ hit: number }>(
          "SELECT 1 AS hit FROM session_message WHERE type = 'assistant' AND time_created >= ? AND time_created < ? LIMIT 1",
          startMs,
          endMs
        );
        if (row) return true;
      }
      if (hasV1) {
        const rows = db.all<{ data: string }>(
          "SELECT data FROM message WHERE time_created >= ? AND time_created < ?",
          startMs,
          endMs
        );
        for (const r of rows) {
          try {
            const msg = JSON.parse(r.data) as OpenCodeMessageData | null;
            if (msg?.role === "assistant" && msg.tokens && typeof msg.tokens === "object") {
              return true;
            }
          } catch {
            return true;
          }
        }
      }
      if (hasFlat) {
        const row = db.get<{ hit: number }>(
          "SELECT 1 AS hit FROM messages WHERE role = 'assistant' AND created_at >= ? AND created_at < ? LIMIT 1",
          startMs,
          endMs
        );
        if (row) return true;
      }
      return false;
    } finally {
      db.close();
    }
  }
}

async function readOpenCodeDb(
  db: ReadonlySqlite,
  dbPath: string,
  provider: ProviderId,
  sinceMs?: number
): Promise<TokenRecord[]> {
  const queryFloor = computeQueryFloor(sinceMs);
  const hasV2 =
    hasTable(db, "session_message") &&
    ["data", "type", "session_id", "time_created"].every((c) =>
      hasColumn(db, "session_message", c)
    );
  const hasV1 = hasTable(db, "message") && hasColumn(db, "message", "data");
  if (hasV1 || hasV2) {
    const records: TokenRecord[] = [];
    const seen = new Set<string>();
    const add = (rec: TokenRecord) => {
      if (rec.apiCallId) {
        if (seen.has(rec.apiCallId)) return;
        seen.add(rec.apiCallId);
      }
      records.push(rec);
    };
    if (hasV2) await readSessionMessages(db, dbPath, provider, add, queryFloor);
    if (hasV1) await readJsonMessages(db, dbPath, provider, add, queryFloor);
    return records;
  }
  if (hasTable(db, "messages")) {
    return readFlatMessages(db, dbPath, provider, queryFloor);
  }
  throw new Error(`${provider}: unrecognised database schema`);
}

function parseBlob<T>(provider: ProviderId, id: string, data: string): T {
  try {
    return JSON.parse(data) as T;
  } catch (error) {
    throw new Error(
      `Malformed ${provider} message ${id}: ${error instanceof Error ? error.message : error}`
    );
  }
}

async function readSessionMessages(
  db: ReadonlySqlite,
  dbPath: string,
  provider: ProviderId,
  add: (record: TokenRecord) => void,
  queryFloor?: number
): Promise<void> {
  const joinSession = hasTable(db, "session_v2");
  const hasParentId = joinSession && hasColumn(db, "session_v2", "parent_id");
  const hasAgent = joinSession && hasColumn(db, "session_v2", "agent");
  const whereFloor = queryFloor !== undefined ? " AND m.time_created >= ?" : "";
  const params: unknown[] = queryFloor !== undefined ? [queryFloor] : [];
  const sql = `SELECT m.id, m.time_created, m.data, m.session_id${joinSession ? ", s.directory" : ""}${hasParentId ? ", s.parent_id" : ""}${hasAgent ? ", s.agent" : ""}
       FROM session_message m
       ${joinSession ? "LEFT JOIN session_v2 s ON s.id = m.session_id" : ""}
      WHERE m.type = 'assistant'${whereFloor}`;
  await visitRows<SessionMessageRow>(
    db,
    sql,
    (row) => {
      const msg = parseBlob<SessionMessageData | null>(provider, row.id, row.data);
      if (!msg || typeof msg !== "object") return;
      const rec = openCodeMessageToRecord(
        {
          id: row.id,
          role: "assistant",
          agent: msg.agent,
          modelID: msg.model?.id ?? msg.modelID,
          providerID: msg.model?.providerID ?? msg.providerID,
          path: msg.path,
          cost: msg.cost,
          tokens: msg.tokens,
          time: msg.time,
        },
        provider,
        dbPath,
        {
          id: row.id,
          timestamp: row.time_created,
          cwd: row.directory,
          sessionId: row.session_id,
          parentSessionId: row.parent_id,
          agentRole: row.agent,
        }
      );
      if (rec) add(rec);
    },
    ...params
  );
}

async function readJsonMessages(
  db: ReadonlySqlite,
  dbPath: string,
  provider: ProviderId,
  add: (record: TokenRecord) => void,
  queryFloor?: number
): Promise<void> {
  const joinSession = hasTable(db, "session");
  const joinProject = joinSession && hasTable(db, "project");
  const hasSessionId = hasColumn(db, "message", "session_id");
  const hasParentId = joinSession && hasColumn(db, "session", "parent_id");
  const hasAgent = joinSession && hasColumn(db, "session", "agent");
  const hasTimeCreated = hasColumn(db, "message", "time_created");
  const hasTimeUpdated = hasColumn(db, "message", "time_updated");
  let whereFloor = "";
  const params: unknown[] = [];
  if (queryFloor !== undefined && hasTimeCreated) {
    if (hasTimeUpdated) {
      whereFloor = " WHERE m.time_created >= ? OR m.time_updated >= ?";
      params.push(queryFloor, queryFloor);
    } else {
      whereFloor = " WHERE m.time_created >= ?";
      params.push(queryFloor);
    }
  }
  const sql = `SELECT m.id, m.time_created, m.data${hasSessionId ? ", m.session_id" : ""}${joinSession ? ", s.directory" : ""}${hasParentId ? ", s.parent_id" : ""}${hasAgent ? ", s.agent" : ""}${joinProject ? ", p.worktree" : ""}
       FROM message m
       ${joinSession && hasSessionId ? "LEFT JOIN session s ON s.id = m.session_id" : ""}
       ${joinProject && hasSessionId ? "LEFT JOIN project p ON p.id = s.project_id" : ""}${whereFloor}`;
  await visitRows<MessageRow>(
    db,
    sql,
    (row) => {
      const msg = parseBlob<OpenCodeMessageData>(provider, row.id, row.data);
      const rec = openCodeMessageToRecord(msg, provider, dbPath, {
        id: row.id,
        timestamp: row.time_created,
        cwd: row.directory || row.worktree,
        sessionId: row.session_id,
        parentSessionId: row.parent_id,
        agentRole: row.agent,
      });
      if (rec) add(rec);
    },
    ...params
  );
}

async function readFlatMessages(
  db: ReadonlySqlite,
  dbPath: string,
  provider: ProviderId,
  queryFloor?: number
): Promise<TokenRecord[]> {
  const sessionProjects = new Map<string, string>();
  const sessionParents = new Map<string, string>();
  const sessionAgents = new Map<string, string>();
  if (hasTable(db, "sessions")) {
    const hasParentId = hasColumn(db, "sessions", "parent_id");
    const hasAgent = hasColumn(db, "sessions", "agent");
    await visitRows<FlatSessionRow>(
      db,
      `SELECT id, title, path, cwd${hasParentId ? ", parent_id" : ""}${hasAgent ? ", agent" : ""} FROM sessions`,
      (s) => {
        const project = s.path || s.cwd || s.title;
        if (project) sessionProjects.set(s.id, canonicalizeProjectName(project, provider));
        const parent = cleanLabel(s.parent_id);
        if (parent && parent !== s.id) sessionParents.set(s.id, parent);
        const agent = cleanLabel(s.agent);
        if (agent) sessionAgents.set(s.id, agent);
      }
    );
  }

  const idColumn = hasColumn(db, "messages", "id") ? "id, " : "";
  const providerColumn = hasColumn(db, "messages", "provider_id") ? "provider_id, " : "";
  const hasCreatedAt = hasColumn(db, "messages", "created_at");
  const whereFloor = queryFloor !== undefined && hasCreatedAt ? " AND created_at >= ?" : "";
  const params: unknown[] = queryFloor !== undefined && hasCreatedAt ? [queryFloor] : [];
  const sql = `SELECT ${idColumn}${providerColumn}model_id, input_tokens, output_tokens, reasoning_tokens, cache_read, cache_write, created_at, session_id
       FROM messages WHERE role = 'assistant'${whereFloor}`;
  const records: TokenRecord[] = [];
  await visitRows<FlatMessageRow>(
    db,
    sql,
    (row) => {
      const agentId = cleanLabel(row.session_id);
      const parentAgentId = row.session_id ? sessionParents.get(row.session_id) : undefined;
      const agentRole = row.session_id ? sessionAgents.get(row.session_id) : undefined;
      records.push(
        createRecord({
          timestamp: row.created_at ?? undefined,
          provider,
          model: withServedBy(row.model_id || "unknown", row.provider_id),
          project: (row.session_id && sessionProjects.get(row.session_id)) || provider,
          sourceFile: dbPath,
          apiCallId: row.id,
          ...(agentId ? { agentId } : {}),
          ...(parentAgentId ? { parentAgentId, isSubagent: true } : {}),
          ...(agentRole ? { agentRole } : {}),
          ...(row.id ? { threadKey: row.id } : {}),
          inputTokens: row.input_tokens ?? 0,
          outputTokens: row.output_tokens ?? 0,
          reasoningTokens: row.reasoning_tokens ?? 0,
          cacheReadTokens: row.cache_read ?? 0,
          cacheWriteTokens: row.cache_write ?? 0,
        })
      );
    },
    ...params
  );
  return records;
}
