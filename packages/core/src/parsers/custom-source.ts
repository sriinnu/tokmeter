/**
 * @sriinnu/tokmeter-core — Custom source parser.
 *
 * The "point tokmeter at a path and it gets picked up" hatch. Reads the
 * `customSources` entries from ~/.tokmeter/config.json and scans each one for
 * session files written in the canonical usage-line format — one JSON object
 * per API response:
 *
 *   {
 *     "ts": 1791019404212,          // ms since epoch, or an ISO 8601 string
 *     "id": "resp-abc123",          // provider's per-response id (dedup key)
 *     "model": "claude-sonnet-4.6", // resolved model id, for pricing
 *     "project": "/abs/path/cwd",   // or "cwd"; canonicalized to a project
 *     "input_tokens": 1234,         // UNCACHED input (Anthropic-style)
 *     "output_tokens": 567,
 *     "cache_read_tokens": 890,
 *     "cache_write_tokens": 0,
 *     "reasoning_tokens": 0,
 *     "cost": 0.0123,              // optional; USD floor if we can't price
 *     "upstream_issuer": "openai", // optional cross-writer receipt proof
 *     "upstream_account": "...",
 *     "upstream_response_id": "...",
 *     "upstream_attempt_id": "..." // optional; separates retries
 *   }
 *
 * camelCase keys (inputTokens, cacheReadTokens, …) are accepted too, and the
 * token buckets may instead be nested under a `usage` object:
 *
 *   { "ts": …, "id": …, "model": "claude-sonnet-4.6",
 *     "usage": { "input_tokens": 1234, "output_tokens": 567, … } }
 *
 * This is the contract an agent with no native telemetry (Ribhu, Grok,
 * anything you build) emits to show up in tokmeter without shipping a bespoke
 * parser.
 *
 * Ribhu (the agent formerly called Takumi) is the motivating case: it routes
 * through Chitragupta, so the model varies per response. `provider` stays the
 * AGENT ("ribhu") — never the routed vendor — and each line's `model` carries
 * whatever the router actually dispatched to, so kosha prices it. One session
 * can mix models turn-to-turn; each line is independent. If only the router
 * name ("chitragupta") is known, tokens still land and cost pends until kosha
 * knows that name.
 *
 * Records are tagged with the source's `provider` when it is a custom-eligible
 * id (ribhu, chitragupta, grok, custom); anything else falls back to "custom".
 *
 * Chitragupta writes one line per model call it makes itself to
 * ~/.chitragupta/usage. It leaves out CLI-tier calls (those CLIs log their own
 * usage), its kernel bypass (not a model call), and calls from a self-metering
 * caller such as Ribhu, so a routed Ribhu turn is counted once, on Ribhu's side.
 *
 * A line MAY carry the routed vendor as `provider` (Ribhu writes "deepseek",
 * "ollama", …). It never replaces the agent id; it only answers one question:
 * was this served by a local runtime? A local response costs $0 as a fact, so
 * it is marked reported rather than left looking like missing pricing.
 */

import { createHash } from "node:crypto";
import { type CustomSource, loadConfig } from "../config-service.js";
import { canonicalizeProjectName } from "../project-name.js";
import { reconcileResponseRecords } from "../response-identity.js";
import type { ProviderId, ScanFilterOptions, SessionParser, TokenRecord } from "../types.js";
import { createRecord, expandHome, filterFilesByMtime, findFiles, readJsonlFile } from "./utils.js";

/** Provider ids a custom source is allowed to claim. */
export const CUSTOM_ELIGIBLE: ReadonlySet<ProviderId> = new Set<ProviderId>([
  "ribhu",
  "chitragupta",
  "grok",
  "custom",
]);

interface CanonicalUsageLine {
  ts?: number | string;
  id?: string;
  model?: string;
  project?: string;
  cwd?: string;
  cost?: number;
  /** Routed vendor that served the response (not the agent). */
  provider?: string;
  upstream_issuer?: string;
  upstream_account?: string;
  upstream_response_id?: string;
  /** Distinguishes retries when an issuer reuses the response id. */
  upstream_attempt_id?: string;
  /**
   * Token buckets may sit at the top level OR nested under `usage` — most
   * agents (and Takumi, which routes through Chitragupta and writes whatever
   * model the router picked) nest them. Both snake_case and camelCase keys are
   * read, from whichever level carries them.
   */
  usage?: UsageBuckets;
  input_tokens?: number;
  inputTokens?: number;
  output_tokens?: number;
  outputTokens?: number;
  cache_read_tokens?: number;
  cacheReadTokens?: number;
  cache_write_tokens?: number;
  cacheWriteTokens?: number;
  reasoning_tokens?: number;
  reasoningTokens?: number;
}

interface UsageBuckets {
  input_tokens?: number;
  inputTokens?: number;
  output_tokens?: number;
  outputTokens?: number;
  cache_read_tokens?: number;
  cacheReadTokens?: number;
  cache_write_tokens?: number;
  cacheWriteTokens?: number;
  reasoning_tokens?: number;
  reasoningTokens?: number;
}

/** Runtimes that serve models on this machine — no per-token bill. */
const LOCAL_RUNTIMES: ReadonlySet<string> = new Set([
  "ollama",
  "lmstudio",
  "lm-studio",
  "llamacpp",
  "llama.cpp",
  "mlx",
]);

/**
 * True when a local runtime served the model. Ollama also proxies hosted
 * models (`gpt-oss:120b-cloud`, `…:cloud`) that bill against a quota, so a
 * cloud-tagged model is never treated as local.
 */
export function isLocallyServed(routedVendor: string | undefined, model: string): boolean {
  if (!routedVendor || !LOCAL_RUNTIMES.has(routedVendor.toLowerCase())) return false;
  return !/[-:]cloud$/i.test(model);
}

function resolveProvider(source: CustomSource): ProviderId {
  const p = source.provider as ProviderId | undefined;
  return p && CUSTOM_ELIGIBLE.has(p) ? p : "custom";
}

function toMillis(ts: number | string | undefined): number | undefined {
  if (typeof ts === "number" && Number.isFinite(ts)) return ts;
  if (typeof ts === "string") {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Custom sources this parser reads: enabled and in the canonical format. */
function enabledSources(homeDir: string) {
  return loadConfig(homeDir).customSources.filter(
    (s) => s.enabled !== false && s.format === "tokmeter-usage-jsonl"
  );
}

export class CustomSourceParser implements SessionParser {
  // A single parser serves every registered source; individual records carry
  // their own (custom-eligible) provider id.
  readonly providerId = "custom" as const;

  /** Paths this parser reads; restore validates archive paths against them. */
  sessionRoots(homeDir: string): string[] {
    return enabledSources(homeDir).map((s) => expandHome(s.path, homeDir));
  }

  async scan(homeDir: string, opts?: ScanFilterOptions): Promise<TokenRecord[]> {
    const out: TokenRecord[] = [];
    await this.scanStreaming(homeDir, opts, (records) => {
      for (const item of records) out.push(item);
    });
    return reconcileResponseRecords(out);
  }

  async scanStreaming(
    homeDir: string,
    opts: ScanFilterOptions | undefined,
    onFile: (records: TokenRecord[]) => void | Promise<void>
  ): Promise<void> {
    for (const source of enabledSources(homeDir)) {
      const provider = resolveProvider(source);
      const root = expandHome(source.path, homeDir);
      let files = await findFiles(root, (f) => f.endsWith(".jsonl") || f.endsWith(".json"), 6);
      if (opts?.modifiedSinceMs !== undefined) {
        files = await filterFilesByMtime(files, opts.modifiedSinceMs);
      }

      for (const file of files) {
        try {
          const lines = await readJsonlFile<CanonicalUsageLine>(file, (err) =>
            opts?.onWarning?.(
              `${provider}: failed read of ${file}: ${err instanceof Error ? err.message : err}`,
              { file }
            )
          );
          const records = this.parseLines(lines, file, provider);
          if (records.length > 0) await onFile(records);
        } catch (error) {
          opts?.onWarning?.(
            `${provider}: failed read of ${file}: ${error instanceof Error ? error.message : error}`,
            { file }
          );
        }
      }
    }
  }

  private parseLines(
    lines: CanonicalUsageLine[],
    file: string,
    provider: ProviderId
  ): TokenRecord[] {
    const records: TokenRecord[] = [];
    let ordinal = 0;

    for (const line of lines) {
      // Buckets come from the nested `usage` object when present, else the top
      // level — so both `{usage:{input_tokens}}` and `{input_tokens}` work.
      const u: UsageBuckets = line.usage ?? line;
      const input = u.input_tokens ?? u.inputTokens;
      const output = u.output_tokens ?? u.outputTokens;
      const cacheRead = u.cache_read_tokens ?? u.cacheReadTokens ?? 0;
      const cacheWrite = u.cache_write_tokens ?? u.cacheWriteTokens ?? 0;
      const reasoning = u.reasoning_tokens ?? u.reasoningTokens ?? 0;

      // A line with no token fields at all is not a usage record — skip it so
      // a mixed log (prompts + usage) only contributes real spend.
      if (input === undefined && output === undefined && !cacheRead && !cacheWrite && !reasoning) {
        continue;
      }

      const id = line.id ?? `${file}#${ordinal}`;
      ordinal++;

      const where = line.project ?? line.cwd;
      const rec = createRecord({
        timestamp: toMillis(line.ts),
        provider,
        model: line.model || "unknown",
        project: where ? canonicalizeProjectName(where, provider) : provider,
        cwd: line.cwd,
        sourceFile: file,
        apiCallId: line.id ? id : undefined,
        inputTokens: input ?? 0,
        outputTokens: output ?? 0,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        reasoningTokens: reasoning,
      });
      if (
        typeof line.upstream_issuer === "string" &&
        line.upstream_issuer.trim() &&
        typeof line.upstream_account === "string" &&
        line.upstream_account.trim() &&
        typeof line.upstream_response_id === "string" &&
        line.upstream_response_id.trim() &&
        (line.upstream_attempt_id === undefined ||
          (typeof line.upstream_attempt_id === "string" && line.upstream_attempt_id.trim()))
      ) {
        // Persist only an opaque proof. Raw account and receipt identifiers
        // must never reach journals, snapshots, or dashboard source export.
        rec.upstreamReceiptKey = createHash("sha256")
          .update(
            JSON.stringify([
              line.upstream_issuer.trim().toLowerCase(),
              line.upstream_account,
              line.upstream_response_id,
              line.upstream_attempt_id ?? "",
            ])
          )
          .digest("hex");
      }
      if (typeof line.cost === "number" && Number.isFinite(line.cost) && line.cost > 0) {
        rec.cost = line.cost;
        if (rec.usage) rec.usage.cost = "direct";
      } else if (isLocallyServed(line.provider, rec.model) && rec.usage) {
        rec.usage.cost = "direct";
      }
      records.push(rec);
    }

    return reconcileResponseRecords(records);
  }
}
