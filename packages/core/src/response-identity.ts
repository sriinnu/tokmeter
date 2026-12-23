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

/** Keep the greatest observed value of every cumulative usage bucket.
 *
 * When a response appears in both a subagent transcript and its non-subagent
 * root session, the non-subagent root always takes precedence regardless of
 * arrival order or timestamp, preserving the root's attested attribution.
 */
export function mergeResponseMaxima(current: TokenRecord, observed: TokenRecord): TokenRecord {
  const currentSub = current.isSubagent === true;
  const observedSub = observed.isSubagent === true;
  const promoteObserved = currentSub && !observedSub;
  const winner = promoteObserved ? observed : current;
  const loser = promoteObserved ? current : observed;

  const cacheWriteTokens = Math.max(current.cacheWriteTokens, observed.cacheWriteTokens);
  const cacheWrite1hTokens = Math.min(
    cacheWriteTokens,
    Math.max(current.cacheWrite1hTokens ?? 0, observed.cacheWrite1hTokens ?? 0)
  );
  const grewOverWinner =
    loser.inputTokens > winner.inputTokens ||
    loser.outputTokens > winner.outputTokens ||
    loser.cacheReadTokens > winner.cacheReadTokens ||
    loser.cacheWriteTokens > winner.cacheWriteTokens ||
    (loser.cacheWrite1hTokens ?? 0) > (winner.cacheWrite1hTokens ?? 0) ||
    loser.reasoningTokens > winner.reasoningTokens;

  let cost: number;
  if (promoteObserved) {
    cost = grewOverWinner
      ? Math.max(winner.cost, loser.cost)
      : winner.cost > 0 || winner.usage?.cost === "direct"
        ? winner.cost
        : loser.cost;
  } else {
    // Pricing is derived and can change between scans. A byte-for-byte replay
    // must not revise a frozen response merely because it was re-priced.
    cost = grewOverWinner ? Math.max(current.cost, observed.cost) : current.cost;
  }

  // Only backfill missing attested agent metadata when both records share
  // subagent status and do not disagree on agentId (never leak a subagent's
  // parentAgentId/role/name onto a non-subagent root record).
  const sameHierarchySide = Boolean(winner.isSubagent) === Boolean(loser.isSubagent);
  const compatibleAgentId =
    winner.agentId === undefined || loser.agentId === undefined || winner.agentId === loser.agentId;
  const fillAgentMeta = sameHierarchySide && compatibleAgentId;
  const agentId = winner.agentId ?? (fillAgentMeta ? loser.agentId : undefined);
  const parentAgentId = winner.parentAgentId ?? (fillAgentMeta ? loser.parentAgentId : undefined);
  const agentName = winner.agentName ?? (fillAgentMeta ? loser.agentName : undefined);
  const agentRole = winner.agentRole ?? (fillAgentMeta ? loser.agentRole : undefined);
  const agentGroup = winner.agentGroup ?? (fillAgentMeta ? loser.agentGroup : undefined);

  return {
    ...winner,
    ...(agentId !== undefined ? { agentId } : {}),
    ...(parentAgentId !== undefined ? { parentAgentId } : {}),
    ...(agentName !== undefined ? { agentName } : {}),
    ...(agentRole !== undefined ? { agentRole } : {}),
    ...(agentGroup !== undefined ? { agentGroup } : {}),
    inputTokens: Math.max(current.inputTokens, observed.inputTokens),
    outputTokens: Math.max(current.outputTokens, observed.outputTokens),
    cacheReadTokens: Math.max(current.cacheReadTokens, observed.cacheReadTokens),
    cacheWriteTokens,
    ...(cacheWrite1hTokens > 0 ? { cacheWrite1hTokens } : {}),
    reasoningTokens: Math.max(current.reasoningTokens, observed.reasoningTokens),
    cost,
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
