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
  const id =
    /"id":"(msg_[A-Za-z0-9_-]+)"/.exec(head)?.[1] ?? /"id":"(msg_[A-Za-z0-9_-]+)"/.exec(tail)?.[1];
  const model =
    /"model":"([^"]{1,200})"/.exec(head)?.[1] ?? /"model":"([^"]{1,200})"/.exec(tail)?.[1];
  const stamps = [...tail.matchAll(/"timestamp":"([^"]{1,64})"/g)];
  const timestamp = stamps.at(-1)?.[1] ?? /"timestamp":"([^"]{1,64})"/.exec(head)?.[1];
  if (!usageJson || !id || !timestamp) return null;
  try {
    const usage = JSON.parse(usageJson) as NonNullable<ClaudeMessage["message"]>["usage"];
    return { type: "assistant", timestamp, message: { id, model, usage, content: [] } };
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
    const first = r.timestamp < kept.timestamp ? r : kept;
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

    if (!grown && !directCostChanged && !toolsChanged && !cwdChanged) {
      out[at] = first;
      continue;
    }
    // Never mutate a cached record: copy, take the max, re-price.
    const merged: TokenRecord = {
      ...first,
      ...(first.usage ? { usage: { ...first.usage } } : {}),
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

const SUBAGENT_SEGMENT_RE = /[\\/]subagents[\\/]/;
const SUBAGENT_PARENT_RE = /^(.*)[\\/]subagents[\\/][^\\/]+$/;

export function isSubagentTranscriptPath(filePath: string): boolean {
  return SUBAGENT_SEGMENT_RE.test(filePath);
}

function parentTranscriptFor(filePath: string): string {
  const match = SUBAGENT_PARENT_RE.exec(filePath);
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
    // Depth 5: main sessions live at `<slug>/<sessionId>.jsonl` (depth 2),
    // subagent runs at `<slug>/<sessionId>/subagents/agent-*.jsonl` (depth 4).
    const allFiles = await findFiles(projectsDir, (f) => f.endsWith(".jsonl"), 5);
    const allFilesSet = new Set(allFiles);
    const files =
      opts?.modifiedSinceMs !== undefined
        ? await filterFilesByMtime(allFiles, opts.modifiedSinceMs)
        : allFiles;
    recordReaderSkips(this.providerId, allFiles.length - files.length);
    const includedSet = new Set(files);

    // Group included files by their parent session transcript so each family's
    // fork-subagent dedup happens incrementally during scanStreaming().
    const families = new Map<string, string[]>();
    for (const file of files) {
      const key = isSubagentTranscriptPath(file) ? parentTranscriptFor(file) : file;
      const list = families.get(key);
      if (list) list.push(file);
      else families.set(key, [file]);
    }

    for (const [familyParent, familyFiles] of families) {
      let parentIds: Set<string> | null = null;
      if (!includedSet.has(familyParent) && allFilesSet.has(familyParent)) {
        const parentRecords = await this.parseFile(familyParent, homeDir, opts);
        parentIds = new Set(
          parentRecords.map((r) => r.apiCallId).filter((id): id is string => Boolean(id))
        );
      }

      const familyRecords: TokenRecord[] = [];
      for (const file of familyFiles) {
        const parsed = await this.parseFile(file, homeDir, opts);
        if (parentIds && parentIds.size > 0 && isSubagentTranscriptPath(file)) {
          for (const rec of parsed) {
            if (!rec.apiCallId || !parentIds.has(rec.apiCallId)) familyRecords.push(rec);
          }
        } else {
          for (const item of parsed) familyRecords.push(item);
        }
      }

      const deduped = dedupAcrossFiles(familyRecords);
      if (deduped.length > 0) await onFile(deduped);
    }
  }

  private async parseFile(
    file: string,
    homeDir: string,
    opts?: ScanFilterOptions
  ): Promise<TokenRecord[]> {
    const cacheResult = await getCachedRecords(file, homeDir, this.providerId);

    // Exact cache hit — file unchanged, skip entirely
    if (cacheResult.hit) {
      return cacheResult.records;
    }

    const fallbackProject = extractProjectFromPath(file);
    const isSubagent = isSubagentTranscriptPath(file);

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

    const baseCachedRecords = clonedTail
      ? [...cacheResult.cachedRecords.slice(0, -1), clonedTail]
      : cacheResult.cachedRecords;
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
          mtimeMs: visit.snapshot.mtimeMs,
          sizeBytes: visit.consumedThroughBytes,
        },
        homeDir,
        this.providerId
      );
    } else if (visit) {
      recordReaderBytes(this.providerId, visit.consumedThroughBytes - cacheResult.appendOffset);
    }
    return cacheWouldExceedLimit ? cacheResult.cachedRecords : allFileRecords;
  }
}
