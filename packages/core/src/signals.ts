/**
 * @sriinnu/tokmeter-core — Statbar signals.
 *
 * Derived metrics for "how am I doing right now" — burn rate, cache health,
 * pace vs. typical, compaction tax, and the live session pointer. Computed
 * from the same TokenRecord[] that drives every other view, but referenced
 * against an explicit `now` so tests can pin time.
 */

import type { DailyAggregate } from "./aggregates.js";
import { type AliasMap, isProjectHidden, resolveProjectName } from "./alias-service.js";
import { summarizeCosts } from "./cost-basis.js";
import { localDateKey, startOfLocalDay } from "./date-utils.js";
import { isUnpricedRecordCandidate } from "./pricing-enrichment.js";
import { computeSubagentShare } from "./subagent-share.js";
import { computeTimeOfDayProfile } from "./time-of-day.js";
import type { StatbarSignals, TokenRecord } from "./types.js";
import { deriveUsage, sumUsage } from "./usage.js";

/** How long we look back when computing burn rate. */
const BURN_WINDOW_MINUTES = 60;

/** A record younger than this counts as "live" for the live-session pill. */
const LIVE_FRESHNESS_SECONDS = 5 * 60;

/** How many past active days inform the pace baseline. */
const PACE_BASELINE_DAYS = 7;

/**
 * Claude Pro/Max billing windows are 5 hours wide. A new block starts at the
 * first Claude record after no activity for >5h; block ends 5h after that.
 * This matches the upstream Anthropic billing model the UI subscriptions are
 * priced against — hitting the cap inside a window forces a wait.
 */
const BILLING_WINDOW_HOURS = 5;
const BILLING_WINDOW_MS = BILLING_WINDOW_HOURS * 3600 * 1000;

/**
 * How far back the billing-window detector scans. We need to see enough
 * history to verify whether the OLDEST candidate `blockStart` actually opened
 * a new block — that requires looking ~5h further back than the block itself.
 * Otherwise the lookback can clip a previous block's tail into a phantom
 * fresh block. 2× the billing window is the smallest safe value.
 */
const BILLING_LOOKBACK_MS = BILLING_WINDOW_MS * 2;

/** Total token count helper — keep parity with aggregator's sumTokens. */
function recordTotal(r: TokenRecord): number {
  return deriveUsage(r).ledgerTotalTokens;
}

/** Count distinct 5h billing blocks in a chronologically-sorted slice. A new
 *  block opens whenever the gap from the current block_start exceeds 5h. */
function countBlocks(sorted: TokenRecord[]): number {
  if (sorted.length === 0) return 0;
  let count = 1;
  let blockStart = sorted[0].timestamp;
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].timestamp - blockStart > BILLING_WINDOW_MS) {
      count++;
      blockStart = sorted[i].timestamp;
    }
  }
  return count;
}

/** Shared by the menu bar's quick read and the full signals report. */
export function activeBillingBlock(records: TokenRecord[], now: number) {
  const oldest = now - BILLING_LOOKBACK_MS - 1;
  const recentClaude = records
    .filter((r) => r.provider === "claude-code" && r.timestamp >= oldest && r.timestamp <= now)
    .sort((a, b) => a.timestamp - b.timestamp);
  if (!recentClaude.length) return null;
  let blockStartIdx = 0;
  let blockStart = recentClaude[0].timestamp;
  for (let i = 1; i < recentClaude.length; i++) {
    if (recentClaude[i].timestamp - blockStart > BILLING_WINDOW_MS) {
      blockStart = recentClaude[i].timestamp;
      blockStartIdx = i;
    }
  }
  const blockEnd = blockStart + BILLING_WINDOW_MS;
  // Swift expects at least one full second remaining for an active block.
  if (blockEnd - now < 1000) return null;
  const elapsedPct = ((now - blockStart) / BILLING_WINDOW_MS) * 100;
  return { recentClaude, blockStartIdx, blockStart, blockEnd, elapsedPct };
}

function totalInputForRecord(record: TokenRecord): number {
  return deriveUsage(record).totalInputTokens;
}

function contextPressureStatus(
  dragShare: number,
  currentInputTokens: number,
  turnCount: number
): StatbarSignals["contextPressure"]["status"] {
  if (currentInputTokens <= 0) return "none";
  if (currentInputTokens >= 180_000 || (turnCount >= 3 && dragShare >= 0.85)) return "critical";
  if (currentInputTokens >= 120_000 || (turnCount >= 3 && dragShare >= 0.65)) return "high";
  if (currentInputTokens >= 50_000 || (turnCount >= 3 && dragShare >= 0.35)) return "medium";
  return "low";
}

function estimateContextPressure(
  records: TokenRecord[],
  now: number,
  aliases: AliasMap = {}
): StatbarSignals["contextPressure"] {
  // Prefer a regular turn, preserving the last row on timestamp ties.
  // Sort just that session for its first three input measurements.
  const inputs: TokenRecord[] = [];
  let normal: TokenRecord | undefined;
  let compaction: TokenRecord | undefined;
  for (const r of records) {
    if (!(r.timestamp <= now && totalInputForRecord(r) > 0)) continue;
    if (r.kind === "compaction") {
      if (!compaction || r.timestamp >= compaction.timestamp) compaction = r;
    } else {
      inputs.push(r);
      if (!normal || r.timestamp >= normal.timestamp) normal = r;
    }
  }
  const latest = normal ?? compaction;
  if (!latest) {
    return {
      status: "none",
      dragShare: 0,
      dragTokens: 0,
      currentInputTokens: 0,
      baselineInputTokens: 0,
      turnCount: 0,
      sessionAgeMinutes: 0,
      source: "none",
      provenance: "not_exposed",
      reason: "No request input telemetry was available.",
    };
  }

  const latestInput = totalInputForRecord(latest);
  // Project/model alone cannot tell simultaneous conversations apart.
  const source = latest.threadKey ? "threadKey" : latest.sourceFile ? "sourceFile" : "none";
  const sameSession = (r: TokenRecord) =>
    r.provider === latest.provider &&
    r.model === latest.model &&
    r.project === latest.project &&
    !!r.isSubagent === !!latest.isSubagent &&
    (latest.threadKey
      ? r.threadKey === latest.threadKey
      : !!latest.sourceFile && r.sourceFile === latest.sourceFile && !r.threadKey);
  let reset = -Infinity;
  for (const r of records) {
    if (r.kind === "compaction" && r.timestamp < latest.timestamp && sameSession(r))
      reset = Math.max(reset, r.timestamp);
  }
  const activeRecords =
    normal && source !== "none"
      ? inputs
          .filter((r) => r.timestamp > reset && sameSession(r))
          .sort((a, b) => a.timestamp - b.timestamp)
      : [latest];
  const baselineInput = Math.min(...activeRecords.slice(0, 3).map(totalInputForRecord));
  const dragTokens = Math.max(0, latestInput - baselineInput);
  const dragShare = latestInput > 0 ? dragTokens / latestInput : 0;
  const first = activeRecords[0];
  const sessionAgeMinutes = Math.max(0, Math.round((latest.timestamp - first.timestamp) / 60_000));
  const status = contextPressureStatus(dragShare, latestInput, activeRecords.length);

  const reason =
    activeRecords.length <= 1
      ? "Only one active-session record is available, so Tokmeter cannot see much session growth yet."
      : `Latest request carried ${latestInput.toLocaleString()} total input tokens; early-session baseline was ${baselineInput.toLocaleString()}.`;

  return {
    status,
    dragShare,
    dragTokens,
    currentInputTokens: latestInput,
    baselineInputTokens: baselineInput,
    turnCount: activeRecords.length,
    sessionAgeMinutes,
    source,
    provider: latest.provider,
    model: latest.model,
    project: resolveProjectName(latest.project, aliases),
    provenance: source === "none" ? "not_exposed" : "estimated",
    reason,
  };
}

function summarizeProjectContextToday(
  todayRecords: TokenRecord[],
  now: number,
  aliases: AliasMap = {}
): StatbarSignals["projectContextToday"] {
  const byProject = new Map<string, TokenRecord[]>();
  for (const record of todayRecords) {
    if (isProjectHidden(record.project, aliases)) continue;
    const display = resolveProjectName(record.project, aliases);
    const cur = byProject.get(display);
    if (cur) cur.push(record);
    else byProject.set(display, [record]);
  }

  return [...byProject.entries()]
    .map(([project, projectRecords]) => {
      const usage = sumUsage(projectRecords);
      const pressure = estimateContextPressure(projectRecords, now, aliases);
      let lastUsed = 0;
      for (const record of projectRecords) {
        if (record.timestamp > lastUsed) lastUsed = record.timestamp;
      }
      return {
        project,
        cacheHitRate: usage.cacheHitRate,
        missRate: usage.cacheMissRate,
        freshInputShare: usage.freshInputShare,
        cacheWriteShare: usage.cacheWriteShare,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        inputTokens: usage.uncachedInputTokens,
        freshInputTokens: usage.freshInputTokens,
        totalInputTokens: usage.totalInputTokens,
        contextStatus: pressure.status,
        dragShare: pressure.dragShare,
        dragTokens: pressure.dragTokens,
        turnCount: pressure.turnCount,
        lastUsed,
      };
    })
    .filter((project) => project.totalInputTokens > 0)
    .sort((a, b) => {
      const pressureA = a.freshInputTokens + a.dragTokens;
      const pressureB = b.freshInputTokens + b.dragTokens;
      if (pressureA !== pressureB) return pressureB - pressureA;
      return b.lastUsed - a.lastUsed;
    })
    .slice(0, 5);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/** The status line needs just pace and subagent share. Share the same pass with the full panel. */
export function computeStatuslineSignals(
  records: TokenRecord[],
  now: number,
  recentAggregates: DailyAggregate[]
) {
  const todayStart = startOfLocalDay(now);
  const todayRecords: TokenRecord[] = [];
  let todayCost = 0;
  let todayTokens = 0;
  let subagentCost = 0;
  let subagentTokens = 0;
  let subagentRecordCount = 0;
  let hasUnpricedBillable = false;
  for (const r of records) {
    if (!(r.timestamp >= todayStart && r.timestamp <= now)) continue;
    todayRecords.push(r);
    const tokens = recordTotal(r);
    todayCost += r.cost;
    todayTokens += tokens;
    if (!hasUnpricedBillable && isUnpricedRecordCandidate(r) && r.usage?.cost !== "calculated") {
      hasUnpricedBillable = true;
    }
    if (r.isSubagent) {
      subagentCost += r.cost;
      subagentTokens += tokens;
      subagentRecordCount++;
    }
  }

  const subagentResult = computeSubagentShare({
    totalCost: todayCost,
    totalTokens: todayTokens,
    subagentCost,
    subagentTokens,
    subagentRecords: subagentRecordCount,
    hasUnpricedBillable,
  });
  const subagentToday = {
    cost: subagentCost,
    tokens: subagentTokens,
    records: subagentRecordCount,
    share: subagentResult?.share ?? 0,
    ...(subagentResult ? { shareBasis: subagentResult.basis } : {}),
  };

  // ── Pace vs. typical ───────────────────────────────────────────────────
  // "Typical spend by this time of day" over the last N past days, compared to
  // today's actual. The per-day intraday curve comes straight from the sealed
  // relay aggregates (costByHour) — NO raw history is re-read. Days sealed
  // before costByHour existed are skipped (never counted as $0, which would
  // drag the median down); pace fills in as fresh days seal with a curve.
  const nowDate = new Date(now);
  const currentHour = nowDate.getHours();
  const minuteFractionOfHour = nowDate.getMinutes() / 60;
  const todayKey = localDateKey(now);
  // Cost accrued on a day up to the same wall-clock moment as `now`: whole
  // hours before the current hour, plus a prorated slice of the current hour.
  const costByNow = (curve: number[]): number => {
    let c = 0;
    for (let h = 0; h < currentHour; h++) c += curve[h] ?? 0;
    c += (curve[currentHour] ?? 0) * minuteFractionOfHour;
    return c;
  };
  const recentDayCosts = recentAggregates
    .filter((d) => d.date < todayKey && Array.isArray(d.costByHour))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)) // newest first
    .map((d) => costByNow(d.costByHour as number[]))
    // A day with zero spend BEFORE this wall-clock time isn't a baseline
    // sample (the user simply hadn't started yet) — counting it as $0 would
    // drag the median down. Mirror the old "exclude days with no pre-now
    // activity" behavior. Take the N most recent days that DID have activity.
    .filter((c) => c > 0)
    .slice(0, PACE_BASELINE_DAYS);
  const typicalByNow = median(recentDayCosts);
  const paceMultiple =
    typicalByNow > 0.0001 && recentDayCosts.length > 0 ? todayCost / typicalByNow : null;
  const pace = {
    multiple: paceMultiple,
    typicalCostByNow: typicalByNow,
    actualCostByNow: todayCost,
    daysOfHistory: recentDayCosts.length,
  };

  return { todayRecords, pace, subagentToday };
}

/**
 * Build the full StatbarSignals payload from a record set. The `records`
 * array can be in any order — we don't mutate it. `now` is in epoch ms.
 */
export function computeStatbarSignals(
  records: TokenRecord[],
  now: number,
  recentAggregates: DailyAggregate[] = [],
  aliases: AliasMap = {}
): StatbarSignals {
  // ── Burn rate ──────────────────────────────────────────────────────────
  const burnWindowMs = BURN_WINDOW_MINUTES * 60_000;
  const burnSince = now - burnWindowMs;
  let burnCost = 0;
  let burnTokens = 0;
  let burnRecords = 0;
  for (const r of records) {
    if (r.timestamp < burnSince || r.timestamp > now) continue;
    burnCost += r.cost;
    burnTokens += recordTotal(r);
    burnRecords++;
  }
  // Scale to per-hour. Window is exactly 60 min so this is just the raw sum,
  // but keeping the multiplier explicit so changing BURN_WINDOW_MINUTES still
  // gives sensible numbers.
  const hoursInWindow = BURN_WINDOW_MINUTES / 60;
  const burnRate = {
    costPerHour: hoursInWindow > 0 ? burnCost / hoursInWindow : 0,
    tokensPerHour: hoursInWindow > 0 ? burnTokens / hoursInWindow : 0,
    windowMinutes: BURN_WINDOW_MINUTES,
    recordsInWindow: burnRecords,
  };

  const { todayRecords, pace, subagentToday } = computeStatuslineSignals(
    records,
    now,
    recentAggregates
  );
  const todayUsage = sumUsage(todayRecords);
  const cacheHitToday = {
    hasCacheTelemetry: todayUsage.hasCacheTelemetry,
    rate: todayUsage.cacheReadShare,
    canonicalRate: todayUsage.cacheHitRate,
    readShare: todayUsage.cacheReadShare,
    missRate: todayUsage.cacheMissRate,
    freshInputShare: todayUsage.freshInputShare,
    cacheWriteShare: todayUsage.cacheWriteShare,
    cacheReadTokens: todayUsage.cacheReadTokens,
    cacheWriteTokens: todayUsage.cacheWriteTokens,
    inputTokens: todayUsage.uncachedInputTokens,
    freshInputTokens: todayUsage.freshInputTokens,
    totalInputTokens: todayUsage.totalInputTokens,
  };

  // ── Compaction tax (today) ─────────────────────────────────────────────
  let compactionCost = 0;
  let compactionTokens = 0;
  let compactionEvents = 0;
  for (const r of todayRecords) {
    if (r.kind !== "compaction") continue;
    compactionCost += r.cost;
    compactionTokens += recordTotal(r);
    compactionEvents++;
  }
  const compactionToday = {
    cost: compactionCost,
    tokens: compactionTokens,
    share: pace.actualCostByNow > 0.0001 ? compactionCost / pace.actualCostByNow : 0,
    events: compactionEvents,
  };

  // ── Reasoning share (today) ────────────────────────────────────────────
  // The ledger separates visible output and reasoning. Add both buckets to
  // reconstruct total generated output. Surfacing the share tells the user "your effort:low or
  // explicit-model choice is making this much of your output invisible
  // thinking" — actionable for routing decisions on routine tasks.
  let reasoningTokens = 0;
  let reasoningOutputTokens = 0;
  let reasoningRecords = 0;
  for (const r of todayRecords) {
    // SQLite fallback totals have no output breakdown and must not dilute
    // this ratio by presenting a thread's entire usage as generated output.
    if (r.costEligible === false) continue;
    reasoningOutputTokens += r.outputTokens + r.reasoningTokens;
    if (r.reasoningTokens > 0) {
      reasoningTokens += r.reasoningTokens;
      reasoningRecords++;
    }
  }
  const reasoningToday = {
    tokens: reasoningTokens,
    outputTokens: reasoningOutputTokens,
    share: reasoningOutputTokens > 0 ? Math.min(1, reasoningTokens / reasoningOutputTokens) : 0,
    records: reasoningRecords,
  };

  // ── Tool-call cost breakdown (today) ──────────────────────────────────
  // Today only Claude Code populates toolCalls — its JSONL exposes every
  // tool_use block by name. When one turn fires multiple tools in parallel,
  // we split the turn's cost evenly. Imperfect (the model doesn't tell us
  // how many output tokens each tool's arg JSON cost), but the right call
  // without per-tool accounting from the upstream API.
  const toolCostMap = new Map<string, { cost: number; calls: number }>();
  let toolTotalCost = 0;
  let toolCallCount = 0;
  let turnsWithTools = 0;
  for (const r of todayRecords) {
    const tools = r.toolCalls;
    if (!tools || tools.length === 0) continue;
    turnsWithTools++;
    // Floor at 0 in case a record ever carries a credit/refund adjustment —
    // negative cost would flip sort order and place the "biggest" tool at
    // the bottom. Not a current path; defensive belt-and-suspenders.
    const positiveCost = Math.max(0, r.cost);
    toolTotalCost += positiveCost;
    const share = positiveCost / tools.length;
    for (const tool of tools) {
      toolCallCount++;
      const cur = toolCostMap.get(tool);
      if (cur) {
        cur.cost += share;
        cur.calls += 1;
      } else {
        toolCostMap.set(tool, { cost: share, calls: 1 });
      }
    }
  }
  const byTool = [...toolCostMap.entries()]
    .map(([tool, v]) => ({
      tool,
      cost: v.cost,
      share: toolTotalCost > 0.0001 ? v.cost / toolTotalCost : 0,
      calls: v.calls,
    }))
    .sort((a, b) => b.cost - a.cost);
  const toolCallsToday = {
    byTool,
    totalCost: toolTotalCost,
    callCount: toolCallCount,
    turnsWithTools,
  };

  const block = activeBillingBlock(records, now);
  let billingWindow: StatbarSignals["billingWindow"] = null;
  if (block) {
    const { recentClaude, blockStartIdx, blockStart, blockEnd, elapsedPct } = block;
    let cost = 0;
    let tokens = 0;
    for (let i = blockStartIdx; i < recentClaude.length; i++) {
      cost += recentClaude[i].cost;
      tokens += recordTotal(recentClaude[i]);
    }
    // Today's block number can include blocks older than the 10-hour lookback.
    const todayClaude = todayRecords
      .filter((r) => r.provider === "claude-code")
      .sort((a, b) => a.timestamp - b.timestamp);
    billingWindow = {
      blockNumber: Math.max(1, countBlocks(todayClaude)),
      blockStart,
      blockEnd,
      remainingSec: Math.floor((blockEnd - now) / 1000),
      elapsedPct,
      cost,
      tokens,
      records: recentClaude.length - blockStartIdx,
    };
  }

  // ── Live session ───────────────────────────────────────────────────────
  // The most recent record across the whole record set. If it's within the
  // freshness window, expose it as the "live" pointer; otherwise null.
  let mostRecent: TokenRecord | null = null;
  for (const r of records) {
    if (r.timestamp > now) continue; // ignore future timestamps (clock skew)
    if (!mostRecent || r.timestamp > mostRecent.timestamp) {
      mostRecent = r;
    }
  }
  let liveSession: StatbarSignals["liveSession"] = null;
  if (mostRecent) {
    const ageSeconds = Math.max(0, Math.floor((now - mostRecent.timestamp) / 1000));
    if (ageSeconds <= LIVE_FRESHNESS_SECONDS) {
      liveSession = {
        provider: mostRecent.provider,
        model: mostRecent.model,
        project: resolveProjectName(mostRecent.project, aliases),
        ageSeconds,
        lastRecordCost: mostRecent.cost,
      };
    }
  }

  return {
    ...summarizeCosts(todayRecords),
    burnRate,
    cacheHitToday,
    contextPressure: estimateContextPressure(records, now, aliases),
    projectContextToday: summarizeProjectContextToday(todayRecords, now, aliases),
    pace,
    compactionToday,
    subagentToday,
    reasoningToday,
    toolCallsToday,
    billingWindow,
    liveSession,
    // Same sealed relay curves pace reads; today is excluded inside.
    timeOfDay: computeTimeOfDayProfile(recentAggregates, now),
  };
}
