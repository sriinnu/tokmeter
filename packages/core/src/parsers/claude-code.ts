import { readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { sanitizeDataLabel } from "../display-safety.js";
import { canonicalizeProjectName } from "../project-name.js";
import type { ScanFilterOptions, SessionParser, TokenRecord } from "../types.js";
import { recordReaderSkips } from "./utils/reader-metrics.js";
import {
  createRecord,
  expandHome,
  extractProjectFromPath,
  filterFilesByMtime,
  findFiles,
  getCachedRecords,
  type JsonlVisitResult,
  MAX_JSONL_RECORDS,
  type OversizedLine,
  recordReaderBytes,
  setCachedRecords,
  visitJsonlLines,
} from "./utils.js";

interface ClaudeContentBlock {
  type?: string;
  /** Tool name on `type: "tool_use"` blocks (Bash, Read, Edit, …). */
  name?: string;
}

interface ClaudeMessage {
  type: string;
  subtype?: string;
  /** Actual working directory reported verbatim by Claude Code on the event. */
  cwd?: string;
  /** API request id — shared by every line written for one response. */
  requestId?: string;
  message?: {
    /** API message id — shared by every line written for one response. */
    id?: string;
    model?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
      /** TTL split of cache_creation_input_tokens; 1h writes bill at a higher rate. */
      cache_creation?: {
        ephemeral_5m_input_tokens?: number;
        ephemeral_1h_input_tokens?: number;
      };
    };
    /** Content blocks — assistant turns mix `thinking`, `text`, `tool_use`. */
    content?: ClaudeContentBlock[];
  };
  timestamp?: string;
  costUSD?: number;
  /**
   * Present on `{ type: "system", subtype: "compact_boundary" }` events that
   * Claude Code writes when a session is auto- or manually-compacted. We use
   * its presence as the canonical signal: the assistant message immediately
   * preceding the boundary is the summarization API call — tag it so the
   * bar can break out "% of spend going to compaction".
   */
  compactMetadata?: {
    trigger?: "auto" | "manual";
    success?: boolean;
    preTokens?: number;
    postTokens?: number;
    durationMs?: number;
    error?: string;
  };
}

function compactionTelemetry(metadata: ClaudeMessage["compactMetadata"] = {}) {
  const preTokens = metadata.preTokens;
  const postTokens = metadata.postTokens;
  const compressionRatio =
    typeof preTokens === "number" && preTokens > 0 && typeof postTokens === "number"
      ? Math.max(0, Math.min(1, 1 - postTokens / preTokens))
      : undefined;

  return {
    source: "tool_jsonl" as const,
    trigger: metadata.trigger,
    success: metadata.success,
    durationMs: metadata.durationMs,
    preTokens,
    postTokens,
    compressionRatio,
    error: metadata.error,
  };
}

/** Newest record timestamp in a file's cached records (append-only ⇒ the last). */
function lastTimestamp(records: TokenRecord[]): number | undefined {
  const last = records.at(-1);
  return last ? last.timestamp : undefined;
}

/** The JSON object starting at `start` (a `{`), or null if it doesn't close. */
function balancedObject(text: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

/**
 * Best-effort recovery of an assistant line too long to buffer (a huge tool
 * input). Claude Code writes `message.model` and `message.id` first and
 * `usage`, `type` and `timestamp` last, so the kept head and tail hold every
 * field a record needs. Returns null when any of them is missing — the caller
 * then reports the line as a possible gap instead of guessing.
 */
/**
 * The top-level `type` of a line too long to parse. Claude Code writes it near
 * the end, after `message`, so the LAST role-valued `type` in the tail is the
 * line's own (a pasted transcript inside a tool result sits before it); a
 * writer that puts `type` first has it as the first one in the head.
 */
function oversizedRole(line: OversizedLine): string | undefined {
  const role = /"type":"(assistant|user|system|summary)"/g;
  const inTail = [...line.tail.matchAll(role)].at(-1)?.[1];
  return inTail ?? /"type":"(assistant|user|system|summary)"/.exec(line.head)?.[1];
}

function readJsonString(text: string, startQuote: number): { value: string; next: number } | null {
  if (text[startQuote] !== '"') return null;
  let i = startQuote + 1;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === '"') {
      try {
        return { value: JSON.parse(text.slice(startQuote, i + 1)) as string, next: i + 1 };
      } catch {
        return null;
      }
    }
    i++;
  }
  return null;
}

/**
 * Scan only top-level (`depth === 0`) `"id"` and `"model"` string fields inside
 * `"message":{...}` in an oversized line's head slice, skipping nested objects
 * like `"container":{"id":"cntr_..."}` or `"content":[{"id":"toolu_..."}]`.
 */
function topLevelMessageFields(head: string): { id?: string; model?: string } {
  const msgAt = head.indexOf('"message":{');
  if (msgAt < 0) return {};
  const out: { id?: string; model?: string } = {};
  let depth = 0;
  let i = msgAt + '"message":{'.length;
  while (i < head.length) {
    const c = head[i];
    if (c === '"') {
      const parsed = readJsonString(head, i);
      if (!parsed) break;
      i = parsed.next;
      if (depth === 0) {
        let j = i;
        while (j < head.length && (head[j] === " " || head[j] === "\t")) j++;
        if (head[j] === ":") {
          j++;
          while (j < head.length && (head[j] === " " || head[j] === "\t")) j++;
          if (head[j] === '"') {
            const val = readJsonString(head, j);
            if (!val) break;
            if (parsed.value === "id" && out.id === undefined) out.id = val.value;
            else if (parsed.value === "model" && out.model === undefined) out.model = val.value;
            i = val.next;
          } else {
            i = j;
          }
        }
      }
      continue;
    }
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      depth--;
      if (depth < 0) break;
    }
    i++;
  }
  return out;
}

function recoverOversizedAssistant(line: OversizedLine): ClaudeMessage | null {
  const { head, tail } = line;
  if (oversizedRole(line) !== "assistant") return null;
  const usageIn = (text: string, fromEnd: boolean) => {
    const at = fromEnd ? text.lastIndexOf('"usage":{') : text.indexOf('"usage":{');
    return at < 0 ? null : balancedObject(text, at + '"usage":'.length);
  };
  // Claude Code's own key order puts usage after the content (tail); other
  // writers may put it first (head). Prefer the tail, fall back to the head.
  const usageJson = usageIn(tail, true) ?? usageIn(head, false);
  const stamps = [...tail.matchAll(/"timestamp":"([^"]{1,64})"/g)];
  const timestamp = stamps.at(-1)?.[1] ?? /"timestamp":"([^"]{1,64})"/.exec(head)?.[1];
  if (!usageJson || !timestamp) return null;
  try {
    const usage = JSON.parse(usageJson) as NonNullable<ClaudeMessage["message"]>["usage"];
    const msgFields = topLevelMessageFields(head);
    const id =
      (msgFields.id && msgFields.id.length > 0 ? msgFields.id : undefined) ??
      /"id":"(msg_[A-Za-z0-9_-]+)"/.exec(head)?.[1] ??
      /"id":"(msg_[A-Za-z0-9_-]+)"/.exec(tail)?.[1];
    const model =
      msgFields.model ??
      /"model":"([^"]{1,200})"/.exec(head)?.[1] ??
      /"model":"([^"]{1,200})"/.exec(tail)?.[1];
    const hasUsageTokens =
      (usage?.input_tokens ?? 0) +
        (usage?.output_tokens ?? 0) +
        (usage?.cache_read_input_tokens ?? 0) +
        (usage?.cache_creation_input_tokens ?? 0) >
      0;
    if (!id && hasUsageTokens) return null;
    return {
      type: "assistant",
      timestamp,
      message: { ...(id ? { id } : {}), model, usage, content: [] },
    };
  } catch {
    return null;
  }
}

/**
 * One record per API response across a session's whole family of files.
 * `message.id` is the API's own response id, unique by construction, so the
 * same id in two files is the same charge. Claude Code's fork subagents open
 * their transcript with a `fork-context-ref` line followed by a copy of the
 * parent's last assistant message — same id, same usage, a new timestamp — and
 * counting both double-billed one parent turn per fork (47 forks, 14.4M
 * cache-read tokens over a month). Keyed on the id rather than on the
 * fork-context-ref shape, so a future version that copies more context, or
 * any other replay, folds the same way. The earliest copy is kept (the
 * original response, in the day it happened); the max per bucket is taken in
 * case a copy was written from a later line of the same response.
 */
function mergeToolCalls(
  firstTools: string[] | undefined,
  otherTools: string[] | undefined
): { merged: string[] | undefined; changed: boolean } {
  if (!otherTools || otherTools.length === 0) return { merged: firstTools, changed: false };
  if (!firstTools || firstTools.length === 0) return { merged: [...otherTools], changed: true };
  if (
    firstTools.length === otherTools.length &&
    firstTools.every((tool, idx) => tool === otherTools[idx])
  ) {
    return { merged: firstTools, changed: false };
  }
  const otherExtendsFirst =
    otherTools.length > firstTools.length &&
    firstTools.every((tool, idx) => otherTools[idx] === tool);
  if (otherExtendsFirst) {
    return { merged: [...otherTools], changed: true };
  }
  const firstExtendsOther =
    firstTools.length > otherTools.length &&
    otherTools.every((tool, idx) => firstTools[idx] === tool);
  if (firstExtendsOther) {
    return { merged: firstTools, changed: false };
  }
  return { merged: [...firstTools, ...otherTools], changed: true };
}

function cleanOptionalLabel(value: unknown, maxLength = 256): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = sanitizeDataLabel(value, maxLength);
  return cleaned.length > 0 ? cleaned : undefined;
}

interface ClaudeSubagentMeta {
  agentId?: unknown;
  parentAgentId?: unknown;
  parent_agent_id?: unknown;
  agentName?: unknown;
  agentType?: unknown;
  teamName?: unknown;
  team_name?: unknown;
  teamId?: unknown;
  swarmName?: unknown;
  swarm_name?: unknown;
  swarmId?: unknown;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function applyClaudeAttribution(
  record: TokenRecord,
  attr: ClaudeAgentAttribution
): { record: TokenRecord; changed: boolean } {
  if (
    attr.agentId === record.agentId &&
    attr.parentAgentId === record.parentAgentId &&
    attr.agentName === record.agentName &&
    attr.agentRole === record.agentRole &&
    attr.agentGroup === record.agentGroup
  ) {
    return { record, changed: false };
  }
  const {
    agentId: _prevAgentId,
    parentAgentId: _prevParentAgentId,
    agentName: _prevAgentName,
    agentRole: _prevAgentRole,
    agentGroup: _prevAgentGroup,
    ...rest
  } = record;
  return {
    changed: true,
    record: {
      ...rest,
      ...(attr.agentId !== undefined ? { agentId: attr.agentId } : {}),
      ...(attr.parentAgentId !== undefined ? { parentAgentId: attr.parentAgentId } : {}),
      ...(attr.agentName !== undefined ? { agentName: attr.agentName } : {}),
      ...(attr.agentRole !== undefined ? { agentRole: attr.agentRole } : {}),
      ...(attr.agentGroup !== undefined ? { agentGroup: attr.agentGroup } : {}),
    },
  };
}

interface ClaudeAgentAttribution {
  agentId?: string;
  parentAgentId?: string;
  agentName?: string;
  agentRole?: string;
  agentGroup?: string;
}

async function statSidecarMtimeMs(metaPath: string): Promise<number> {
  try {
    return (await stat(metaPath)).mtimeMs;
  } catch {
    return 0;
  }
}

async function readClaudeSubagentAttribution(
  file: string,
  parentSessionId: string | undefined
): Promise<{ attribution: ClaudeAgentAttribution; sidecarMtimeMs: number }> {
  const stem = basename(file, ".jsonl");
  const metaPath = join(dirname(file), `${stem}.meta.json`);
  const sidecarMtimeMs = await statSidecarMtimeMs(metaPath);
  let meta: ClaudeSubagentMeta | null = null;
  if (sidecarMtimeMs > 0) {
    try {
      const raw = await readFile(metaPath, "utf-8");
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        meta = parsed as ClaudeSubagentMeta;
      }
    } catch {
      meta = null;
    }
  }
  const metaAgentId = cleanOptionalLabel(meta?.agentId);
  const stemLabel = cleanOptionalLabel(stem);
  const agentId =
    metaAgentId && stemLabel === `agent-${metaAgentId}` ? stemLabel : (metaAgentId ?? stemLabel);
  const rawMetaParent = cleanOptionalLabel(meta?.parentAgentId ?? meta?.parent_agent_id);
  let normalizedMetaParent = rawMetaParent;
  if (
    rawMetaParent &&
    rawMetaParent !== parentSessionId &&
    !rawMetaParent.startsWith("agent-") &&
    stem.startsWith("agent-")
  ) {
    const prefixed = `agent-${rawMetaParent}`;
    const siblingExists = (await statSidecarMtimeMs(join(dirname(file), `${prefixed}.jsonl`))) > 0;
    if (siblingExists || !UUID_RE.test(rawMetaParent)) {
      normalizedMetaParent = prefixed;
    }
  }
  const candidateParent = normalizedMetaParent ?? parentSessionId;
  const parentAgentId =
    candidateParent && candidateParent !== agentId ? candidateParent : undefined;
  const agentName = cleanOptionalLabel(meta?.agentName);
  const agentRole = cleanOptionalLabel(meta?.agentType);
  const agentGroup = cleanOptionalLabel(
    meta?.teamName ??
      meta?.team_name ??
      meta?.teamId ??
      meta?.swarmName ??
      meta?.swarm_name ??
      meta?.swarmId
  );
  return {
    sidecarMtimeMs,
    attribution: {
      ...(agentId ? { agentId } : {}),
      ...(parentAgentId ? { parentAgentId } : {}),
      ...(agentName ? { agentName } : {}),
      ...(agentRole ? { agentRole } : {}),
      ...(agentGroup ? { agentGroup } : {}),
    },
  };
}

export function dedupAcrossFiles(records: TokenRecord[]): TokenRecord[] {
  const byId = new Map<string, number>();
  const out: TokenRecord[] = [];
  for (const r of records) {
    if (!r.apiCallId) {
      out.push(r);
      continue;
    }
    const at = byId.get(r.apiCallId);
    if (at === undefined) {
      byId.set(r.apiCallId, out.length);
      out.push(r);
      continue;
    }
    const kept = out[at]!;
    const keptSub = kept.isSubagent === true;
    const rSub = r.isSubagent === true;
    // Non-subagent root always wins over subagent duplicate regardless of arrival order or timestamp.
    const first = keptSub !== rSub ? (rSub ? kept : r) : r.timestamp < kept.timestamp ? r : kept;
    const other = first === r ? kept : r;
    const grown =
      other.inputTokens > first.inputTokens ||
      other.outputTokens > first.outputTokens ||
      other.cacheReadTokens > first.cacheReadTokens ||
      other.cacheWriteTokens > first.cacheWriteTokens ||
      (other.cacheWrite1hTokens ?? 0) > (first.cacheWrite1hTokens ?? 0);
    const firstDirect = first.usage?.cost === "direct";
    const otherDirect = other.usage?.cost === "direct";
    const directCostChanged = otherDirect && (!firstDirect || other.cost > first.cost);
    const { merged: mergedTools, changed: toolsChanged } = mergeToolCalls(
      first.toolCalls,
      other.toolCalls
    );
    const cwdChanged = !first.cwd && Boolean(other.cwd);

    // Only backfill missing optional agent metadata when both records share
    // subagent status and do not disagree on agentId (never copy subagent
    // parent/role/name/group onto a winning root record).
    const sameHierarchy = Boolean(first.isSubagent) === Boolean(other.isSubagent);
    const compatibleAgentId =
      first.agentId === undefined || other.agentId === undefined || first.agentId === other.agentId;
    const fillAgentMeta = sameHierarchy && compatibleAgentId;
    const agentId = first.agentId ?? (fillAgentMeta ? other.agentId : undefined);
    const parentAgentId = first.parentAgentId ?? (fillAgentMeta ? other.parentAgentId : undefined);
    const agentName = first.agentName ?? (fillAgentMeta ? other.agentName : undefined);
    const agentRole = first.agentRole ?? (fillAgentMeta ? other.agentRole : undefined);
    const agentGroup = first.agentGroup ?? (fillAgentMeta ? other.agentGroup : undefined);
    const agentMetaChanged =
      agentId !== first.agentId ||
      parentAgentId !== first.parentAgentId ||
      agentName !== first.agentName ||
      agentRole !== first.agentRole ||
      agentGroup !== first.agentGroup;

    if (!grown && !directCostChanged && !toolsChanged && !cwdChanged && !agentMetaChanged) {
      out[at] = first;
      continue;
    }
    // Never mutate a cached record: copy, take the max, re-price.
    const merged: TokenRecord = {
      ...first,
      ...(first.usage ? { usage: { ...first.usage } } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      ...(parentAgentId !== undefined ? { parentAgentId } : {}),
      ...(agentName !== undefined ? { agentName } : {}),
      ...(agentRole !== undefined ? { agentRole } : {}),
      ...(agentGroup !== undefined ? { agentGroup } : {}),
      inputTokens: Math.max(first.inputTokens, other.inputTokens),
      outputTokens: Math.max(first.outputTokens, other.outputTokens),
      cacheReadTokens: Math.max(first.cacheReadTokens, other.cacheReadTokens),
      cacheWriteTokens: Math.max(first.cacheWriteTokens, other.cacheWriteTokens),
      ...(mergedTools ? { toolCalls: mergedTools } : {}),
      ...(cwdChanged ? { cwd: other.cwd, project: other.project } : {}),
    };
    const write1h = Math.max(first.cacheWrite1hTokens ?? 0, other.cacheWrite1hTokens ?? 0);
    if (write1h > 0) merged.cacheWrite1hTokens = Math.min(write1h, merged.cacheWriteTokens);
    if (firstDirect || otherDirect) {
      merged.cost = Math.max(firstDirect ? first.cost : 0, otherDirect ? other.cost : 0);
      if (merged.usage) merged.usage.cost = "direct";
    } else if (grown) {
      merged.cost = 0;
    }
    out[at] = merged;
  }
  return out;
}

interface ClaudePrecompactFile {
  sessionId?: string;
  model?: string;
  createdAt?: string;
  precomputedAtUuid?: string;
  preCompactTokens?: number;
  readyDurationMs?: number;
  attempt?: number;
  cwd?: string;
  totalUsage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_creation?: {
      ephemeral_1h_input_tokens?: number;
    };
  };
}

function isPrecompactFilePath(filePath: string): boolean {
  return basename(filePath) === "precompact.json";
}

function familyKeyFor(filePath: string): string {
  if (isPrecompactFilePath(filePath)) return `${dirname(filePath)}.jsonl`;
  if (isSubagentTranscriptPath(filePath)) return rootTranscriptFor(filePath);
  return filePath;
}
const SUBAGENT_SEGMENT_RE = /[\\/]subagents[\\/]/;
const SUBAGENT_PARENT_RE = /^(.*)[\\/]subagents[\\/][^\\/]+$/;
const SUBAGENT_ROOT_RE = /^(.+?)[\\/]subagents[\\/].+$/;

export function isSubagentTranscriptPath(filePath: string): boolean {
  return SUBAGENT_SEGMENT_RE.test(filePath);
}

function parentTranscriptFor(filePath: string): string {
  const match = SUBAGENT_PARENT_RE.exec(filePath);
  return match ? `${match[1]}.jsonl` : filePath;
}

function rootTranscriptFor(filePath: string): string {
  const match = SUBAGENT_ROOT_RE.exec(filePath);
  return match ? `${match[1]}.jsonl` : filePath;
}

export class ClaudeCodeParser implements SessionParser {
  readonly providerId = "claude-code" as const;

  /** Directories this parser reads; restore validates archive paths against them. */
  sessionRoots(homeDir: string): string[] {
    return [expandHome("~/.claude/projects", homeDir)];
  }

  async scan(homeDir: string, opts?: ScanFilterOptions): Promise<TokenRecord[]> {
    const records: TokenRecord[] = [];
    await this.scanStreaming(homeDir, opts, (batch) => {
      for (const item of batch) records.push(item);
    });
    return dedupAcrossFiles(records);
  }

  async scanStreaming(
    homeDir: string,
    opts: ScanFilterOptions | undefined,
    onFile: (records: TokenRecord[]) => void | Promise<void>
  ): Promise<void> {
    const [projectsDir] = this.sessionRoots(homeDir);
    // Depth 9: main sessions `<slug>/<sessionId>.jsonl` (depth 2),
    // `<slug>/<sessionId>/precompact.json` (depth 3), subagents (depth 4),
    // and nested sub-sub-agents (depth 6+).
    const allFiles = await findFiles(
      projectsDir,
      (f) => f.endsWith(".jsonl") || basename(f) === "precompact.json",
      9
    );
    const allFilesSet = new Set(allFiles);
    const files =
      opts?.modifiedSinceMs !== undefined
        ? await filterFilesByMtime(allFiles, opts.modifiedSinceMs)
        : allFiles;
    recordReaderSkips(this.providerId, allFiles.length - files.length);
    const includedSet = new Set(files);

    // Group included files by their root session transcript so nested
    // sub-sub-agents share a family and fork-dedup against every ancestor,
    // and `<sessionId>/precompact.json` inherits sibling cwd/project context.
    const families = new Map<string, string[]>();
    for (const file of files) {
      const key = familyKeyFor(file);
      const list = families.get(key);
      if (list) list.push(file);
      else families.set(key, [file]);
    }

    for (const [familyKey, familyFiles] of families) {
      const ancestorIdsCache = new Map<string, Set<string>>();
      const loadAncestorIds = async (ancestor: string): Promise<Set<string>> => {
        const cached = ancestorIdsCache.get(ancestor);
        if (cached) return cached;
        const parentRecords = await this.parseFile(ancestor, homeDir, opts);
        const ids = new Set(
          parentRecords.map((r) => r.apiCallId).filter((id): id is string => Boolean(id))
        );
        ancestorIdsCache.set(ancestor, ids);
        return ids;
      };

      const familyRecords: TokenRecord[] = [];
      const precompactFiles: string[] = [];
      let siblingCwd: string | undefined;
      for (const file of familyFiles) {
        if (isPrecompactFilePath(file)) {
          precompactFiles.push(file);
          continue;
        }
        const parsed = await this.parseFile(file, homeDir, opts);
        if (!siblingCwd && file === familyKey) {
          siblingCwd = parsed.find((r) => r.cwd)?.cwd;
        }
        if (!isSubagentTranscriptPath(file)) {
          for (const item of parsed) familyRecords.push(item);
          continue;
        }
        const unmodifiedAncestorIds = new Set<string>();
        let cursor = parentTranscriptFor(file);
        const seenAncestors = new Set<string>();
        while (cursor !== file && !seenAncestors.has(cursor)) {
          seenAncestors.add(cursor);
          if (!includedSet.has(cursor) && allFilesSet.has(cursor)) {
            for (const id of await loadAncestorIds(cursor)) unmodifiedAncestorIds.add(id);
          }
          const next = parentTranscriptFor(cursor);
          if (next === cursor) break;
          cursor = next;
        }
        if (unmodifiedAncestorIds.size > 0) {
          for (const rec of parsed) {
            if (!rec.apiCallId || !unmodifiedAncestorIds.has(rec.apiCallId))
              familyRecords.push(rec);
          }
        } else {
          for (const item of parsed) familyRecords.push(item);
        }
      }

      if (precompactFiles.length > 0 && !siblingCwd && allFilesSet.has(familyKey)) {
        const parentRecords = await this.parseFile(familyKey, homeDir, opts);
        siblingCwd = parentRecords.find((r) => r.cwd)?.cwd;
      }
      for (const file of precompactFiles) {
        const parsed = await this.parsePrecompactFile(file, homeDir, siblingCwd, opts);
        for (const item of parsed) familyRecords.push(item);
      }

      const deduped = dedupAcrossFiles(familyRecords);
      if (deduped.length > 0) await onFile(deduped);
    }
  }

  private async parsePrecompactFile(
    file: string,
    homeDir: string,
    siblingCwd: string | undefined,
    opts?: ScanFilterOptions
  ): Promise<TokenRecord[]> {
    const cacheResult = await getCachedRecords(file, homeDir, this.providerId);
    if (cacheResult.hit) {
      if (siblingCwd && cacheResult.records.some((r) => !r.cwd)) {
        const updated = cacheResult.records.map((r) =>
          r.cwd
            ? r
            : {
                ...r,
                cwd: siblingCwd,
                project: canonicalizeProjectName(siblingCwd, extractProjectFromPath(file)),
              }
        );
        await setCachedRecords(file, updated, cacheResult.entryStat, homeDir, this.providerId);
        return updated;
      }
      return cacheResult.records;
    }

    try {
      const [raw, st] = await Promise.all([readFile(file, "utf-8"), stat(file)]);
      const parsed = JSON.parse(raw) as ClaudePrecompactFile | null;
      const records: TokenRecord[] = [];
      const u = parsed?.totalUsage;
      if (parsed && typeof parsed === "object" && u && typeof u === "object") {
        // Anthropic output_tokens already includes thinking_tokens; never add them again.
        const inputTokens = typeof u.input_tokens === "number" ? u.input_tokens : 0;
        const outputTokens = typeof u.output_tokens === "number" ? u.output_tokens : 0;
        const cacheReadTokens =
          typeof u.cache_read_input_tokens === "number" ? u.cache_read_input_tokens : 0;
        const cacheWriteTokens =
          typeof u.cache_creation_input_tokens === "number" ? u.cache_creation_input_tokens : 0;
        if (inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0 || cacheWriteTokens > 0) {
          const raw1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
          const write1h = Math.max(0, Math.min(raw1h, cacheWriteTokens));
          const fallbackProject = extractProjectFromPath(file);
          const resolvedCwd = cleanOptionalLabel(parsed.cwd, 4096) ?? siblingCwd;
          const project = resolvedCwd
            ? canonicalizeProjectName(resolvedCwd, fallbackProject)
            : fallbackProject;
          const sessionId = cleanOptionalLabel(parsed.sessionId);
          const stamp =
            cleanOptionalLabel(parsed.precomputedAtUuid) ??
            cleanOptionalLabel(parsed.createdAt) ??
            "0";
          const attempt =
            typeof parsed.attempt === "number" && Number.isFinite(parsed.attempt)
              ? parsed.attempt
              : 0;
          const apiCallId = `precompact:${sessionId ?? "unknown"}:${stamp}:${attempt}`;
          const parsedTs = parsed.createdAt ? new Date(parsed.createdAt).getTime() : NaN;
          const timestamp = Number.isFinite(parsedTs) ? parsedTs : st.mtimeMs;
          const compaction = {
            source: "tool_json" as const,
            ...(typeof parsed.readyDurationMs === "number"
              ? { durationMs: parsed.readyDurationMs }
              : {}),
            ...(typeof parsed.preCompactTokens === "number"
              ? { preTokens: parsed.preCompactTokens }
              : {}),
          };
          records.push(
            createRecord({
              timestamp,
              provider: "claude-code",
              model: cleanOptionalLabel(parsed.model) ?? "unknown",
              project,
              ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
              sourceFile: file,
              apiCallId,
              threadKey: apiCallId,
              kind: "compaction",
              compaction,
              ...(sessionId ? { agentId: sessionId } : {}),
              inputTokens,
              outputTokens,
              cacheReadTokens,
              cacheWriteTokens,
              ...(write1h > 0 ? { cacheWrite1hTokens: write1h } : {}),
              cost: 0,
              usage: { source: "tool_json", cost: "calculated" },
            })
          );
        }
      }
      recordReaderBytes(this.providerId, st.size);
      await setCachedRecords(
        file,
        records,
        {
          mtimeMs: st.mtimeMs,
          sizeBytes: st.size,
          dev: st.dev,
          ino: st.ino,
          ctimeMs: st.ctimeMs,
        },
        homeDir,
        this.providerId
      );
      return records;
    } catch (error) {
      opts?.onWarning?.(
        `failed read of ${file}: ${error instanceof Error ? error.message : error}`,
        { file }
      );
      return [];
    }
  }

  private async parseFile(
    file: string,
    homeDir: string,
    opts?: ScanFilterOptions
  ): Promise<TokenRecord[]> {
    const cacheResult = await getCachedRecords(file, homeDir, this.providerId);

    const isSubagent = isSubagentTranscriptPath(file);
    const subagentMatch = isSubagent ? SUBAGENT_PARENT_RE.exec(file) : null;
    const parentSessionId = subagentMatch
      ? cleanOptionalLabel(basename(subagentMatch[1]!))
      : undefined;

    // Exact cache hit — file unchanged, skip re-parsing JSONL; for subagent
    // transcripts, refresh attribution only when sibling .meta.json mtime
    // changes (including creation or deletion).
    if (cacheResult.hit) {
      if (isSubagent && cacheResult.records.length > 0) {
        const metaPath = join(dirname(file), `${basename(file, ".jsonl")}.meta.json`);
        const metaMtimeMs = await statSidecarMtimeMs(metaPath);
        if (
          cacheResult.sidecarMtimeMs === undefined ||
          metaMtimeMs !== cacheResult.sidecarMtimeMs
        ) {
          const { attribution: freshAttr, sidecarMtimeMs } = await readClaudeSubagentAttribution(
            file,
            parentSessionId
          );
          let changed = false;
          const updated = cacheResult.records.map((r) => {
            const applied = applyClaudeAttribution(r, freshAttr);
            if (applied.changed) changed = true;
            return applied.record;
          });
          await setCachedRecords(
            file,
            changed ? updated : cacheResult.records,
            cacheResult.entryStat,
            homeDir,
            this.providerId,
            sidecarMtimeMs
          );
          return changed ? updated : cacheResult.records;
        }
      }
      return cacheResult.records;
    }

    const fallbackProject = extractProjectFromPath(file);
    let agentSidecarMtimeMs: number | undefined;
    let agentAttribution: ClaudeAgentAttribution;
    if (isSubagent) {
      const subagentMeta = await readClaudeSubagentAttribution(file, parentSessionId);
      agentAttribution = subagentMeta.attribution;
      agentSidecarMtimeMs = subagentMeta.sidecarMtimeMs;
    } else {
      const id = cleanOptionalLabel(basename(file, ".jsonl"));
      agentAttribution = id ? { agentId: id } : {};
    }

    const newRecords: TokenRecord[] = [];
    // Dedup: one record per API response. Claude Code writes an assistant
    // turn as one line per content block (thinking, text, each tool_use),
    // every line carrying the same message.id, requestId and usage — a turn
    // with 8 parallel tool calls is 8 lines for ONE charge. Keying on
    // timestamp (each line has its own) counted such a turn 8×. Seed from
    // the cached tail so a turn whose lines straddle two append scans is
    // still folded into one record.
    const cachedTail = cacheResult.cachedRecords[cacheResult.cachedRecords.length - 1] ?? null;
    let lastUsageKey = cachedTail?.kind === "compaction" ? "" : (cachedTail?.apiCallId ?? "");
    let lastAssistantRecord: TokenRecord | null =
      cachedTail && cachedTail.kind === "compaction" ? null : cachedTail;
    let clonedTail: TokenRecord | null = null;
    let lastSeenCwd: string | undefined = cachedTail?.cwd;

    const ensureMutableTail = (): TokenRecord | null => {
      if (!lastAssistantRecord) return null;
      if (lastAssistantRecord === cachedTail) {
        clonedTail = {
          ...cachedTail,
          ...(cachedTail.usage ? { usage: { ...cachedTail.usage } } : {}),
          ...(cachedTail.toolCalls ? { toolCalls: [...cachedTail.toolCalls] } : {}),
        };
        lastAssistantRecord = clonedTail;
      }
      return lastAssistantRecord;
    };

    const handle = (msg: ClaudeMessage): void => {
      const msgCwd = typeof msg.cwd === "string" && msg.cwd.trim() ? msg.cwd.trim() : undefined;
      if (msgCwd) lastSeenCwd = msgCwd;

      if (msg.type === "system" && msg.subtype === "compact_boundary") {
        const rec = ensureMutableTail();
        if (rec) {
          rec.kind = "compaction";
          rec.compaction = compactionTelemetry(msg.compactMetadata);
          lastAssistantRecord = null;
        }
        lastUsageKey = "";
        return;
      }
      if (msg.type !== "assistant" || !msg.message?.usage) return;

      const usage = msg.message.usage;
      const toolCalls: string[] = [];
      for (const block of msg.message.content ?? []) {
        if (block.type === "tool_use" && block.name) {
          toolCalls.push(block.name);
        }
      }

      const apiCallId = msg.message.id || undefined;
      const usageKey =
        apiCallId ??
        (msg.timestamp
          ? `${msg.timestamp}:${usage.input_tokens ?? 0}:${usage.output_tokens ?? 0}:${usage.cache_read_input_tokens ?? 0}`
          : "");
      const write1h = Math.min(
        usage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
        usage.cache_creation_input_tokens ?? 0
      );
      if (usageKey && usageKey === lastUsageKey) {
        const rec = ensureMutableTail();
        if (rec) {
          const grow = (cur: number, next: number) => Math.max(cur, next);
          const before = `${rec.inputTokens}|${rec.outputTokens}|${rec.cacheReadTokens}|${rec.cacheWriteTokens}|${rec.cacheWrite1hTokens ?? 0}`;
          rec.inputTokens = grow(rec.inputTokens, usage.input_tokens ?? 0);
          rec.outputTokens = grow(rec.outputTokens, usage.output_tokens ?? 0);
          rec.cacheReadTokens = grow(rec.cacheReadTokens, usage.cache_read_input_tokens ?? 0);
          rec.cacheWriteTokens = grow(rec.cacheWriteTokens, usage.cache_creation_input_tokens ?? 0);
          if (write1h > (rec.cacheWrite1hTokens ?? 0)) rec.cacheWrite1hTokens = write1h;
          const after = `${rec.inputTokens}|${rec.outputTokens}|${rec.cacheReadTokens}|${rec.cacheWriteTokens}|${rec.cacheWrite1hTokens ?? 0}`;
          if (typeof msg.costUSD === "number") {
            if (rec.usage?.cost === "direct") {
              rec.cost = Math.max(rec.cost, msg.costUSD);
            } else {
              rec.cost = msg.costUSD;
              if (rec.usage) rec.usage.cost = "direct";
            }
          } else if (after !== before && rec.usage?.cost !== "direct") {
            rec.cost = 0;
          }
          if (toolCalls.length > 0) {
            rec.toolCalls = [...(rec.toolCalls ?? []), ...toolCalls];
          }
          if (msgCwd && !rec.cwd) {
            rec.cwd = msgCwd;
            rec.project = canonicalizeProjectName(msgCwd, fallbackProject);
          }
        }
        return;
      }
      if (usageKey) lastUsageKey = usageKey;

      const resolvedCwd = msgCwd ?? lastSeenCwd;
      const project = resolvedCwd
        ? canonicalizeProjectName(resolvedCwd, fallbackProject)
        : fallbackProject;

      const record = createRecord({
        timestamp: msg.timestamp ? new Date(msg.timestamp).getTime() : undefined,
        provider: "claude-code",
        model: msg.message.model || "unknown",
        project,
        ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
        sourceFile: file,
        inputTokens: usage.input_tokens ?? 0,
        outputTokens: usage.output_tokens ?? 0,
        cacheReadTokens: usage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
        ...(write1h > 0 ? { cacheWrite1hTokens: write1h } : {}),
        cost: msg.costUSD ?? 0,
        usage: typeof msg.costUSD === "number" ? { cost: "direct" } : { cost: "calculated" },
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        isSubagent: isSubagent ? true : undefined,
        ...agentAttribution,
        apiCallId,
      });
      newRecords.push(record);
      lastAssistantRecord = record;
    };

    let readFailed = false;
    let malformedLines = 0;
    let malformedUsageLines = 0;
    let unrecoveredOversized = 0;
    const onLine = (line: string) => {
      if (
        !line.includes('"assistant"') &&
        !line.includes("compact_boundary") &&
        !line.includes('"cwd"')
      ) {
        return;
      }
      let msg: ClaudeMessage;
      try {
        msg = JSON.parse(line) as ClaudeMessage;
      } catch {
        malformedLines++;
        if (line.includes('"usage"')) malformedUsageLines++;
        return;
      }
      handle(msg);
    };
    const onOversized = (line: OversizedLine) => {
      const recovered = recoverOversizedAssistant(line);
      if (recovered) handle(recovered);
      else if (oversizedRole(line) === "assistant") unrecoveredOversized++;
    };
    let visit: JsonlVisitResult | null = null;
    try {
      visit = await visitJsonlLines(file, cacheResult.appendOffset, onLine, { onOversized });
    } catch (error) {
      readFailed = true;
      opts?.onWarning?.(
        `failed read of ${file}: ${error instanceof Error ? error.message : error}`,
        { file, readThroughMs: lastTimestamp(cacheResult.cachedRecords) }
      );
    }
    if (visit?.inFlightTail) {
      opts?.onWarning?.(`a line in ${file} is still being written`, {
        file,
        readThroughMs: lastTimestamp([...cacheResult.cachedRecords, ...newRecords]),
      });
    }
    if (visit && visit.oversizedLines > 0) {
      const lost = unrecoveredOversized;
      const message = `skipped ${visit.oversizedLines} oversized line(s) in ${file}${lost > 0 ? ` (${lost} assistant line(s) without recoverable usage)` : ""}`;
      if (lost > 0) opts?.onWarning?.(message, { file });
      else opts?.onNotice?.(message);
      if (lost > 0) readFailed = true;
    }
    if (malformedUsageLines > 0) {
      readFailed = true;
      opts?.onWarning?.(
        `skipped ${malformedLines} malformed line(s) in ${file}, ${malformedUsageLines} of them carrying usage`,
        { file }
      );
    } else if (malformedLines > 0) {
      opts?.onNotice?.(`skipped ${malformedLines} malformed line(s) in ${file}`);
    }

    const rawBaseCached = clonedTail
      ? [...cacheResult.cachedRecords.slice(0, -1), clonedTail]
      : cacheResult.cachedRecords;
    // Keep prior turns aligned when an append scan reads an updated .meta.json
    // so advancing sidecarMtimeMs never pins stale attribution onto earlier rows.
    const baseCachedRecords =
      isSubagent && rawBaseCached.length > 0
        ? rawBaseCached.map((r) => applyClaudeAttribution(r, agentAttribution).record)
        : rawBaseCached;
    const allFileRecords = [...baseCachedRecords, ...newRecords];
    const cacheWouldExceedLimit = allFileRecords.length > MAX_JSONL_RECORDS;
    if (cacheWouldExceedLimit) {
      readFailed = true;
      opts?.onWarning?.(
        `failed read of ${file}: cached record limit (${MAX_JSONL_RECORDS}) exceeded`,
        { file }
      );
    }
    if (!readFailed && visit) {
      recordReaderBytes(this.providerId, visit.consumedThroughBytes - cacheResult.appendOffset);
      await setCachedRecords(
        file,
        allFileRecords,
        {
          ...visit.snapshot,
          sizeBytes: visit.consumedThroughBytes,
        },
        homeDir,
        this.providerId,
        agentSidecarMtimeMs
      );
    } else if (visit) {
      recordReaderBytes(this.providerId, visit.consumedThroughBytes - cacheResult.appendOffset);
    }
    return cacheWouldExceedLimit ? cacheResult.cachedRecords : allFileRecords;
  }
}
