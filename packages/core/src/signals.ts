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
import { modelCostBasis, summarizeCostBasis } from "./cost-basis.js";
import { localDateKey } from "./date-utils.js";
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
    if (sorted[i].timestamp - blockStart > 5 * 3600 * 1000) {
      count++;
      blockStart = sorted[i].timestamp;
    }
  }
  return count;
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
  const candidates = records
    .filter((r) => r.timestamp <= now && totalInputForRecord(r) > 0)
    .sort((a, b) => a.timestamp - b.timestamp);

  if (candidates.length === 0) {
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

  const normalCandidates = candidates.filter((r) => r.kind !== "compaction");
  const latest = normalCandidates[normalCandidates.length - 1] ?? candidates[candidates.length - 1];
  const latestInput = totalInputForRecord(latest);
  const hasSourceFile = Boolean(latest.sourceFile);
  const fallbackKey = `${latest.project}|${latest.provider}|${latest.model}`;

  const sessionRecords = candidates.filter((r) => {
    if (r.kind === "compaction") return false;
    if (hasSourceFile) return r.sourceFile === latest.sourceFile;
    return `${r.project}|${r.provider}|${r.model}` === fallbackKey;
  });
  const activeRecords = sessionRecords.length > 0 ? sessionRecords : [latest];
  const sessionInputs = activeRecords.map(totalInputForRecord).filter((v) => v > 0);
  const firstInputs = sessionInputs.slice(0, Math.min(3, sessionInputs.length));
  const baselineInput = firstInputs.length > 0 ? Math.min(...firstInputs) : latestInput;
  const dragTokens = Math.max(0, latestInput - baselineInput);
  const dragShare = latestInput > 0 ? dragTokens / latestInput : 0;
  const first = activeRecords[0];
  const sessionAgeMinutes = Math.max(0, Math.round((latest.timestamp - first.timestamp) / 60_000));
  const status = contextPressureStatus(dragShare, latestInput, activeRecords.length);
  const source = hasSourceFile ? "sourceFile" : "project_provider_model";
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
    provenance: "estimated",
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

  // ── Today's slice (shared by cache-hit, pace, compaction) ──────────────
  // Numeric epoch-ms bounds beat per-record Date allocations. At 100k records
  // the old `localDateKey(r.timestamp)` path was ~5-10 ms per scan (Date ctor
  // × N). One day boundary computation up front + integer compare per record
  // drops it to a hot loop, ~0.1 ms.
  const nowDateForBounds = new Date(now);
  const todayStartMs = new Date(
    nowDateForBounds.getFullYear(),
    nowDateForBounds.getMonth(),
    nowDateForBounds.getDate(),
    0,
    0,
    0,
    0
  ).getTime();
  const todayRecords: TokenRecord[] = [];
  for (const r of records) {
    if (r.timestamp >= todayStartMs && r.timestamp <= now) {
      todayRecords.push(r);
    }
  }

  // ── Cache hit today ────────────────────────────────────────────────────
  let todayCost = 0;
  let todayTokens = 0;
  for (const r of todayRecords) {
    todayCost += r.cost;
    todayTokens += recordTotal(r);
  }
  const todayUsage = sumUsage(todayRecords);
  const cacheHitToday = {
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
  let actualByNow = 0;
  for (const r of todayRecords) actualByNow += r.cost;
  const paceMultiple =
    typicalByNow > 0.0001 && recentDayCosts.length > 0 ? actualByNow / typicalByNow : null;
  const pace = {
    multiple: paceMultiple,
    typicalCostByNow: typicalByNow,
    actualCostByNow: actualByNow,
    daysOfHistory: recentDayCosts.length,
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
    share: todayCost > 0.0001 ? compactionCost / todayCost : 0,
    events: compactionEvents,
  };

  // ── Subagent share (today) ─────────────────────────────────────────────
  // Claude Code, Codex, Antigravity, Kimi, and DeepSeek harness subagents tag
  // child turns with `isSubagent: true`. Roll up their cost and tokens today
  // so the user can spot runaway nested agent work or swarm fan-outs.
  let subagentCost = 0;
  let subagentTokens = 0;
  let subagentRecordCount = 0;
  let hasUnpricedBillable = false;
  for (const r of todayRecords) {
    if (isUnpricedRecordCandidate(r) && r.usage?.cost !== "calculated") {
      hasUnpricedBillable = true;
    }
    if (!r.isSubagent) continue;
    subagentCost += r.cost;
    subagentTokens += recordTotal(r);
    subagentRecordCount++;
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

  // ── Claude 5-hour billing window ──────────────────────────────────────
  // Walks every record once, collecting Claude Code rows within the lookback.
  // Lookback is 2× the billing window so the gap-walk has enough history to
  // verify that the oldest candidate `blockStart` actually opened a fresh
  // block (i.e., there was a >5h quiet period before it). With only 5h of
  // history visible, a previous block's tail record can get mistaken for a
  // new block start — phantom blocks reported as active long after the real
  // one expired.
  //
  // Records are appended in scan order, not chronological — do NOT early-
  // break on timestamp during the walk.
  let billingWindow: StatbarSignals["billingWindow"] = null;
  const oldestCandidate = now - BILLING_LOOKBACK_MS - 1;
  const recentClaude: TokenRecord[] = [];
  for (const r of records) {
    if (r.provider !== "claude-code") continue;
    if (r.timestamp > now) continue;
    if (r.timestamp < oldestCandidate) continue;
    recentClaude.push(r);
  }
  if (recentClaude.length > 0) {
    // Sort the small slice ascending by timestamp so the gap-walk that
    // finds the current block boundary is robust to scan-order interleaving.
    recentClaude.sort((a, b) => a.timestamp - b.timestamp);
    let blockStart = recentClaude[0].timestamp;
    let blockStartIdx = 0;
    for (let i = 1; i < recentClaude.length; i++) {
      if (recentClaude[i].timestamp - blockStart > BILLING_WINDOW_MS) {
        blockStart = recentClaude[i].timestamp;
        blockStartIdx = i;
      }
    }
    const blockEnd = blockStart + BILLING_WINDOW_MS;
    const remainingMs = Math.max(0, blockEnd - now);
    // Gate on ≥1s — sub-second remaining is effectively expired, and the
    // Swift Codable comment promises "always > 0 when non-null".
    if (remainingMs >= 1000) {
      let cost = 0;
      let tokens = 0;
      for (let i = blockStartIdx; i < recentClaude.length; i++) {
        cost += recentClaude[i].cost;
        tokens += recordTotal(recentClaude[i]);
      }
      // Block number = "Nth block within today's records." Walk todayRecords
      // (not recentClaude — its 10h lookback can be shorter than today, so
      // an early-morning block would get missed). Filter + sort the small
      // today-claude slice; it's bounded by activity so rarely huge.
      const todayClaude = todayRecords
        .filter((r) => r.provider === "claude-code")
        .sort((a, b) => a.timestamp - b.timestamp);
      const todayBlockCount = countBlocks(todayClaude);
      billingWindow = {
        blockNumber: todayBlockCount > 0 ? todayBlockCount : 1,
        blockStart,
        blockEnd,
        remainingSec: Math.floor(remainingMs / 1000),
        elapsedPct: Math.min(100, ((now - blockStart) / BILLING_WINDOW_MS) * 100),
        cost,
        tokens,
        records: recentClaude.length - blockStartIdx,
      };
    }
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
    costBasisToday: summarizeCostBasis(todayRecords),
    modelCostBasisToday: modelCostBasis(todayRecords),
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
