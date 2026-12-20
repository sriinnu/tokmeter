import type { ProviderId, TokenRecord } from "./types.js";

/** Providers whose apiCallId is an upstream response id, rather than a local ordinal. */
const TRUSTED_RESPONSE_ID_PROVIDERS: ReadonlySet<ProviderId> = new Set([
  "claude-code",
  "codex",
  "antigravity",
  "opencode",
  "kilo-cli",
  "kimi",
  "copilot-cli",
  "deepseek-harness",
  "muse",
  "ribhu",
  "chitragupta",
  "grok",
  "custom",
]);

/** Identity for one upstream API response, scoped to its issuer. */
export function stableResponseKey(record: TokenRecord): string | undefined {
  if (
    typeof record.upstreamReceiptKey === "string" &&
    /^[a-f0-9]{64}$/.test(record.upstreamReceiptKey)
  ) {
    return `receipt\u0000${record.upstreamReceiptKey}`;
  }
  if (
    typeof record.apiCallId !== "string" ||
    record.apiCallId.length === 0 ||
    !TRUSTED_RESPONSE_ID_PROVIDERS.has(record.provider)
  ) {
    return undefined;
  }
  return `${record.provider}\u0000${record.apiCallId}`;
}

/** Keep the greatest observed value of every cumulative usage bucket. */
export function mergeResponseMaxima(current: TokenRecord, observed: TokenRecord): TokenRecord {
  const cacheWriteTokens = Math.max(current.cacheWriteTokens, observed.cacheWriteTokens);
  const cacheWrite1hTokens = Math.min(
    cacheWriteTokens,
    Math.max(current.cacheWrite1hTokens ?? 0, observed.cacheWrite1hTokens ?? 0)
  );
  const grew =
    observed.inputTokens > current.inputTokens ||
    observed.outputTokens > current.outputTokens ||
    observed.cacheReadTokens > current.cacheReadTokens ||
    observed.cacheWriteTokens > current.cacheWriteTokens ||
    (observed.cacheWrite1hTokens ?? 0) > (current.cacheWrite1hTokens ?? 0) ||
    observed.reasoningTokens > current.reasoningTokens;
  return {
    ...current,
    inputTokens: Math.max(current.inputTokens, observed.inputTokens),
    outputTokens: Math.max(current.outputTokens, observed.outputTokens),
    cacheReadTokens: Math.max(current.cacheReadTokens, observed.cacheReadTokens),
    cacheWriteTokens,
    ...(cacheWrite1hTokens > 0 ? { cacheWrite1hTokens } : {}),
    reasoningTokens: Math.max(current.reasoningTokens, observed.reasoningTokens),
    // Pricing is derived and can change between scans. A byte-for-byte replay
    // must not revise a frozen response merely because it was re-priced.
    cost: grew ? Math.max(current.cost, observed.cost) : current.cost,
  };
}

/** Reconcile trusted ids while preserving first-seen order and attribution. */
export function reconcileResponseRecords(records: readonly TokenRecord[]): TokenRecord[] {
  const output: TokenRecord[] = [];
  const positions = new Map<string, number>();
  for (const record of records) {
    const key = stableResponseKey(record);
    if (!key) {
      output.push(record);
      continue;
    }
    const position = positions.get(key);
    if (position === undefined) {
      positions.set(key, output.length);
      output.push(record);
    } else {
      output[position] = mergeResponseMaxima(output[position]!, record);
    }
  }
  return output;
}
