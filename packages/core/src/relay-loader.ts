import { recordReaderFault } from "./parsers/utils/reader-metrics.js";
import { capturedRates, readRateSnapshot } from "./price-snapshots.js";
import { reconcileResponseRecords } from "./response-identity.js";

/**
 * @sriinnu/tokmeter-core — Per-day relay store loader + v2 migration.
 *
 * Owns the cold-start path: load `~/.cache/tokmeter/aggregates/*.json` into
 * a Map, fill any gap between the newest on-disk day and yesterday via a
 * bounded mtime-watermarked raw scan, write the new days back as immutable
 * per-day files. Phase 3.3 of the aggregate cutover.
 */

import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as yieldToIO } from "node:timers/promises";
import {
  aggregateRecordsByDay,
  cloneDay,
  type DailyAggregate,
  isValidRecord,
  recordFingerprint,
  shouldKeepSealedDay,
} from "./aggregates.js";
import {
  DailyAccumulator,
  finalizeDay,
  foldRecordIntoDay,
  listDaysOnDisk,
  loadAggregates,
  migrateMonolithSnapshotIfNeeded,
  readDayFile,
} from "./aggregates-store.js";
import { isBeforeToday, localDateKey, startOfLocalDay, yesterdayDateKey } from "./date-utils.js";
import { attachDayPrices, type DayPrices, pricesForRebuild, priceWithCard } from "./day-prices.js";
import { getParsers } from "./parsers/index.js";
import { settleInferredTimes } from "./parsers/utils.js";
import type { PriceCard } from "./pricing.js";
import { enrichCosts, toErrorMessage } from "./pricing-enrichment.js";
import {
  changeDay,
  keysByDay,
  markRelay,
  recoverAbsentSeals,
  relayIssues,
  relayWarnings,
  rememberReceipts,
} from "./relay-integrity.js";
import {
  inferredTimesNotice,
  providerFault,
  type ScanContext,
  scanRawRecords,
} from "./scan-pipeline.js";
import { carriedRecordsFor, journalDates, withCarried } from "./today-journal.js";
import type {
  ProviderId,
  RelayCatchupProgress,
  ScanFaultDetail,
  ScanMeta,
  ScanWarning,
  TokenRecord,
} from "./types.js";
import { warningsBlockDay } from "./warning-coverage.js";

/** Minimum missing-day gap that switches relay catch-up to streaming fold + batched sealing. */
export const STREAMING_GAP_THRESHOLD_DAYS = 3;

export interface RelayGapInfo {
  maxOnDisk: string;
  yesterday: string;
  trailingStart: string;
  gapStart: string;
  retry: string[];
  missingDaysCount: number;
}

export interface RelayCatchupOptions {
  batchSize?: number;
  shouldAbort?: () => boolean;
  /** Optional serialized commit hook; returns days added/loaded for this batch. */
  commitBatch?: (days: DailyAggregate[]) => Promise<DailyAggregate[]>;
  onBatchSealed?: (
    progress: RelayCatchupProgress,
    sealedDays: DailyAggregate[]
  ) => Promise<void> | void;
}

export interface RelayState {
  aggregates: Map<string, DailyAggregate>;
  historySource: ScanMeta["historySource"];
}

/**
 * Inspect the on-disk relay for missing trailing or retryable days without
 * scanning any session files. Returns null when the relay is empty (requires
 * a full initial build) or already current through yesterday with no retries.
 */
export function inspectRelayGap(
  homeDir: string,
  referenceTimestamp: number,
  preloaded?: {
    aggregates?: Map<string, DailyAggregate>;
    onDisk?: string[];
    issues?: Map<string, string>;
  }
): RelayGapInfo | null {
  const onDisk = preloaded?.onDisk ?? listDaysOnDisk(homeDir);
  const maxOnDisk = onDisk.length > 0 ? onDisk[onDisk.length - 1]! : null;
  if (maxOnDisk === null) return null;
  const yesterday = yesterdayDateKey(referenceTimestamp);
  const aggregates = preloaded?.aggregates ?? new Map<string, DailyAggregate>();
  const issues = preloaded?.issues ?? relayIssues(homeDir);
  const onDiskSet = preloaded?.aggregates ? undefined : new Set(onDisk);
  const retry = [...issues]
    .filter(
      ([d, state]) =>
        d <= yesterday &&
        !(onDiskSet ? onDiskSet.has(d) : aggregates.has(d)) &&
        (state === "pending" || state === "blocked" || state === "failed")
    )
    .map(([d]) => d)
    .sort();
  if (maxOnDisk >= yesterday && retry.length === 0) return null;
  const trailingStart = nextDayKey(maxOnDisk);
  const gapStart = [trailingStart, ...retry].sort()[0]!;
  const retrySet = new Set(retry);
  const hasDay = (d: string) => (onDiskSet ? onDiskSet.has(d) : aggregates.has(d));
  let missingDaysCount = 0;
  let guard = 0;
  for (let d = gapStart; d <= yesterday; d = nextDayKey(d)) {
    if ((d >= trailingStart || retrySet.has(d)) && !hasDay(d)) {
      missingDaysCount += 1;
    }
    guard += 1;
    if (guard > 3660) break;
  }
  if (missingDaysCount === 0) return null;
  return {
    maxOnDisk,
    yesterday,
    trailingStart,
    gapStart,
    retry,
    missingDaysCount,
  };
}

/**
 * Load whatever sealed days already exist on disk without running any gap-fill
 * scan. Used by today-first cold startup when a multi-day gap is deferred to
 * background streaming catch-up.
 */
export function loadExistingRelay(homeDir: string, warnings: ScanWarning[]): RelayState {
  migrateV2IfNeeded(homeDir);
  const aggregates = loadRelay(homeDir, warnings);
  for (const [d, state] of relayIssues(homeDir)) {
    if (aggregates.has(d) && ["pending", "blocked", "failed"].includes(state)) {
      markRelay(homeDir, d, undefined);
    }
  }
  warnings.push(...relayWarnings(homeDir));
  return {
    aggregates,
    historySource: aggregates.size > 0 ? "snapshot" : "none",
  };
}

/**
 * Give a day its price cards before it's written: `kept` for models that
 * already had one, today's for the rest. Fail-soft — a pricing fault must not
 * stop a day from sealing; it seals without cards and gets implied ones if
 * it's ever rebuilt.
 */
async function withPrices(
  ctx: ScanContext,
  day: DailyAggregate,
  warnings: ScanWarning[],
  kept?: DayPrices
): Promise<void> {
  if (ctx.skipPricing) return;
  try {
    await attachDayPrices(day, ctx.pricing, kept);
    for (const [model, price] of Object.entries(day.prices ?? {})) {
      if (!kept?.[model]) price.estimated = true;
    }
  } catch (error) {
    warnings.push({
      scope: "history",
      message: `Couldn't record the prices for ${day.date}: ${toErrorMessage(error)}`,
    });
  }
}

/** Providers with a fault that may hide records (not notices). */
function faultedProviders(warnings: readonly ScanWarning[]): string[] {
  const out = new Set<string>();
  for (const w of warnings) {
    if (w.scope === "provider" && !w.notice) out.add(w.provider ?? "unknown");
  }
  return [...out].sort();
}

/** Load the relay, reporting repaired and quarantined days as history warnings. */
function loadRelay(
  homeDir: string,
  warnings: ScanWarning[],
  quarantined = new Set<string>()
): Map<string, DailyAggregate> {
  recoverAbsentSeals(homeDir, warnings);
  const days = loadAggregates(homeDir, {
    onWarning: (message) => warnings.push({ scope: "history", message }),
    quarantined,
  });
  for (const date of quarantined) markRelay(homeDir, date, "quarantined");
  return days;
}

/**
 * Stream a multi-day gap through `foldRawIntoDays` (1-file peak RAM) and seal
 * eligible days oldest-first in small batches, stopping cleanly at any
 * faulted day (`heldFrom`) or abort signal so remaining days resume later.
 */
export async function streamCatchUpGap(
  ctx: ScanContext,
  referenceTimestamp: number,
  gap: RelayGapInfo,
  warnings: ScanWarning[],
  aggregates: Map<string, DailyAggregate>,
  opts?: RelayCatchupOptions
): Promise<{ progress: RelayCatchupProgress; aborted: boolean }> {
  const todayKey = localDateKey(referenceTimestamp);
  const floorMs = startOfLocalDay(new Date(`${gap.gapStart}T00:00:00`).getTime());
  const onDiskSet = new Set(listDaysOnDisk(ctx.homeDir));
  const retrySet = new Set(gap.retry);
  const requested = (date: string) => date >= gap.trailingStart || retrySet.has(date);
  const issues = relayIssues(ctx.homeDir);

  const captured = ctx.skipPricing
    ? new Map<string, DayPrices>()
    : capturedRates(ctx.homeDir, gap.gapStart);
  const cardFor = (r: TokenRecord) => captured.get(localDateKey(r.timestamp))?.[r.model]?.card;

  const warnBefore = warnings.length;
  const days = await foldRawIntoDays(ctx, referenceTimestamp, warnings, floorMs, cardFor);
  if (opts?.shouldAbort?.()) {
    return {
      aborted: true,
      progress: {
        active: false,
        sealed: 0,
        total: gap.missingDaysCount,
        gapStart: gap.gapStart,
        through: gap.yesterday,
      },
    };
  }
  const gapWarnings = warnings.slice(warnBefore);

  let heldFrom: string | null = null;
  for (let date = gap.gapStart; date < todayKey; date = nextDayKey(date)) {
    if (warningsBlockDay(gapWarnings, date)) {
      heldFrom = date;
      break;
    }
  }
  if (heldFrom) {
    markRelay(ctx.homeDir, heldFrom, "blocked");
    warnings.push({
      scope: "history",
      message: `Gap fill not persisted from ${heldFrom} on: a file that may hold those days' records could not be fully read.`,
    });
  }

  const batchSize = Math.max(1, opts?.batchSize ?? 3);
  const observed = new Set<string>();
  const eligibleDays: DailyAggregate[] = [];
  const sortedDates = [...days.keys()].sort();
  for (const date of sortedDates) {
    const day = days.get(date);
    if (!day) continue;
    if (date >= todayKey || date < gap.gapStart || !requested(date) || onDiskSet.has(date)) {
      continue;
    }
    observed.add(date);
    if (heldFrom && date >= heldFrom) {
      markRelay(ctx.homeDir, date, "blocked");
      continue;
    }
    eligibleDays.push(day);
  }

  let sealedCount = 0;
  let aborted = false;
  for (let offset = 0; offset < eligibleDays.length; offset += batchSize) {
    if (opts?.shouldAbort?.()) {
      aborted = true;
      break;
    }
    const chunk = eligibleDays.slice(offset, offset + batchSize);
    for (const day of chunk) {
      await withPrices(ctx, day, warnings, captured.get(day.date));
    }
    if (opts?.shouldAbort?.()) {
      aborted = true;
      break;
    }
    let committed: DailyAggregate[] = [];
    if (opts?.commitBatch) {
      committed = await opts.commitBatch(chunk);
      if (opts?.shouldAbort?.()) {
        aborted = true;
        break;
      }
    } else {
      for (const day of chunk) {
        if (opts?.shouldAbort?.()) {
          aborted = true;
          break;
        }
        try {
          let existingOnDisk: DailyAggregate | null = null;
          try {
            existingOnDisk = readDayFile(ctx.homeDir, day.date);
          } catch {
            existingOnDisk = null;
          }
          if (existingOnDisk) {
            aggregates.set(day.date, existingOnDisk);
            committed.push(existingOnDisk);
            continue;
          }
          changeDay(ctx.homeDir, day.date, null, day);
          aggregates.set(day.date, day);
          committed.push(day);
        } catch (error) {
          markRelay(ctx.homeDir, day.date, "failed");
          warnings.push({
            scope: "cache",
            message: `Failed to persist day ${day.date} to relay: ${toErrorMessage(error)}`,
          });
        }
      }
      if (aborted) break;
    }
    sealedCount += committed.length;
    const isLastBatch = offset + batchSize >= eligibleDays.length;
    if (committed.length > 0 || isLastBatch) {
      await opts?.onBatchSealed?.(
        {
          active: !isLastBatch,
          sealed: sealedCount,
          total: gap.missingDaysCount,
          gapStart: gap.gapStart,
          through: gap.yesterday,
        },
        committed
      );
    }
    await yieldToIO();
  }

  if (!aborted) {
    for (const date of retrySet) {
      if (!observed.has(date)) {
        warnings.push({
          scope: "history",
          message: `No raw records left for unresolved relay day ${date}.`,
        });
      }
    }
    if (
      !heldFrom &&
      !observed.has(gap.yesterday) &&
      !issues.has(gap.yesterday) &&
      !onDiskSet.has(gap.yesterday)
    ) {
      markRelay(ctx.homeDir, gap.yesterday, "empty");
    }
    warnings.push(...relayWarnings(ctx.homeDir));
  }

  return {
    aborted,
    progress: {
      active: false,
      sealed: sealedCount,
      total: gap.missingDaysCount,
      gapStart: gap.gapStart,
      through: gap.yesterday,
    },
  };
}

/**
 * Refresh historical aggregates from the per-day relay store.
 *
 * Loads every per-day file present on disk, then fills any gap between
 * the newest on-disk day and yesterday via a bounded mtime-watermarked
 * raw scan. Gaps of `STREAMING_GAP_THRESHOLD_DAYS` or more stream file-by-file
 * via `foldRawIntoDays` so peak memory stays bounded to a single file.
 */
export async function refreshFromRelay(
  ctx: ScanContext,
  referenceTimestamp: number,
  warnings: ScanWarning[],
  forceRebuild: boolean,
  opts?: RelayCatchupOptions
): Promise<RelayState> {
  migrateV2IfNeeded(ctx.homeDir);

  if (forceRebuild) return rebuildHistoricalFromScratch(ctx, referenceTimestamp, warnings);

  const aggregates = loadRelay(ctx.homeDir, warnings);
  const onDisk = listDaysOnDisk(ctx.homeDir);
  const maxOnDisk = onDisk.length > 0 ? onDisk[onDisk.length - 1] : null;
  const yesterday = yesterdayDateKey(referenceTimestamp);

  if (maxOnDisk === null) return rebuildHistoricalFromScratch(ctx, referenceTimestamp, warnings);

  // Idle dates need no scan. Explicitly unfinished writes must survive a
  // later day advancing the high-water mark, even across a process restart.
  const issues = relayIssues(ctx.homeDir);
  for (const [d, state] of issues) {
    if (aggregates.has(d) && ["pending", "blocked", "failed"].includes(state))
      markRelay(ctx.homeDir, d, undefined);
  }
  const gap = inspectRelayGap(ctx.homeDir, referenceTimestamp, { aggregates, onDisk, issues });
  if (!gap) {
    warnings.push(...relayWarnings(ctx.homeDir));
    return { aggregates, historySource: "snapshot" };
  }
  if (gap.missingDaysCount >= STREAMING_GAP_THRESHOLD_DAYS) {
    await streamCatchUpGap(ctx, referenceTimestamp, gap, warnings, aggregates, opts);
    return { aggregates, historySource: "extended" };
  }
  const trailingStart = gap.trailingStart;
  const gapStart = gap.gapStart;
  const retry = new Set(gap.retry);
  const floorMs = startOfLocalDay(new Date(`${gapStart}T00:00:00`).getTime());
  const warnBefore = warnings.length;
  const raw = await scanRawRecords(ctx, undefined, "history", warnings, floorMs);
  const todayKey = localDateKey(referenceTimestamp);

  // A provider fault makes a gap day non-authoritative only when the faulting
  // file can hold records of that day. Seal the gap's leading run of days the
  // faults can't touch and stop at the first one they can: sealing past it
  // would leave an interior hole the next gap fill never revisits, so that
  // day and everything after it wait for a scan that reads cleanly.
  const gapWarnings = warnings.slice(warnBefore);
  let heldFrom: string | null = null;
  for (let date = gapStart; date < localDateKey(referenceTimestamp); date = nextDayKey(date)) {
    if (warningsBlockDay(gapWarnings, date)) {
      heldFrom = date;
      break;
    }
  }
  if (heldFrom) {
    warnings.push({
      scope: "history",
      message: `Gap fill not persisted from ${heldFrom} on: a file that may hold those days' records could not be fully read.`,
    });
  }

  // A day the daemon never sealed (it was down at midnight) still has its
  // journal: fold in what was deleted while it ran, or while it was down.
  const carried: TokenRecord[] = [];
  for (let date = gapStart; date < todayKey; date = nextDayKey(date)) {
    for (const item of carriedRecordsFor(ctx.homeDir, date)) carried.push(item);
  }

  const captured = ctx.skipPricing
    ? new Map<string, DayPrices>()
    : capturedRates(ctx.homeDir, gapStart);
  const gapRecords = withCarried(raw, carried);
  for (const record of gapRecords) {
    const card = captured.get(localDateKey(record.timestamp))?.[record.model]?.card;
    if (card && record.costEligible !== false && record.usage?.cost !== "direct")
      priceWithCard(record, card);
  }
  const gapKeys = keysByDay(gapRecords);
  const onDiskSet = new Set(onDisk);
  const requested = (date: string) => date >= trailingStart || retry.has(date);
  const observed = new Set<string>();
  if (heldFrom) markRelay(ctx.homeDir, heldFrom, "blocked");
  for (const day of aggregateRecordsByDay(gapRecords)) {
    // Never seal today; never overwrite an already-sealed (immutable) day.
    // Never seal a day BEFORE the gap either: the mtime watermark admits
    // multi-day session files whose early records predate gapStart, but those
    // records are only the slice living in still-fresh files — sealing an
    // interior-hole day from them freezes a partial day permanently. Interior
    // holes are recovered by an explicit rescan, not the gap fill.
    if (
      day.date >= todayKey ||
      day.date < gapStart ||
      !requested(day.date) ||
      onDiskSet.has(day.date)
    )
      continue;
    observed.add(day.date);
    if (heldFrom && day.date >= heldFrom) {
      markRelay(ctx.homeDir, day.date, "blocked");
      continue;
    }
    await withPrices(ctx, day, warnings, captured.get(day.date));
    try {
      rememberReceipts(day, gapKeys.get(day.date) ?? new Map());
      changeDay(ctx.homeDir, day.date, null, day);
      aggregates.set(day.date, day);
    } catch (error) {
      markRelay(ctx.homeDir, day.date, "failed");
      warnings.push({
        scope: "cache",
        message: `Failed to persist day ${day.date} to relay: ${toErrorMessage(error)}`,
      });
    }
  }
  for (const date of retry) {
    // No remaining source is never proof a previously failed day was empty.
    if (!observed.has(date))
      warnings.push({
        scope: "history",
        message: `No raw records left for unresolved relay day ${date}.`,
      });
  }
  if (!heldFrom && !observed.has(yesterday) && !issues.has(yesterday) && !onDiskSet.has(yesterday))
    markRelay(ctx.homeDir, yesterday, "empty");
  warnings.push(...relayWarnings(ctx.homeDir));
  return { aggregates, historySource: "extended" };
}

/** Next calendar day's key — DST-safe (jump past any 23h/25h day, snap back to
 *  local midnight). */
function nextDayKey(key: string): string {
  const midnight = new Date(`${key}T00:00:00`).getTime();
  return localDateKey(startOfLocalDay(midnight + 26 * 3_600_000));
}

/**
 * Shared streaming fold: re-derive per-day aggregates from RAW files, folding
 * each file's records into shared day accumulators and releasing them, so peak
 * memory is a single file — never the whole corpus (the old "load everything"
 * path peaked multi-GB and drove the machine into a Jetsam/OOM reboot).
 *
 * `floorMs` bounds the work: with it set, only records on/after that instant
 * are folded (a windowed rebuild). Providers that expose `scanStreaming` are
 * driven file-by-file; the rest fall back to scan(). DailyAccumulator.fold
 * applies the exact same dedup + costByHour fold as aggregateRecordsByDay, so
 * the output is byte-identical (relay-accuracy tests guard this).
 */
async function foldRawIntoDays(
  ctx: ScanContext,
  referenceTimestamp: number,
  warnings: ScanWarning[],
  floorMs?: number,
  cardFor?: (r: TokenRecord) => PriceCard | undefined
): Promise<Map<string, DailyAggregate>> {
  const todayKey = localDateKey(referenceTimestamp);
  const dayAccs = new Map<string, DailyAccumulator>();
  // Days with a today-journal (the last week) may have had threads deleted
  // before they sealed. Raw no longer has those, so keep these days' raw
  // records to fold the journal's carried ones in after, minus duplicates.
  const journaled = new Set(journalDates(ctx.homeDir).filter((d) => d < todayKey));
  const journaledRaw: TokenRecord[] = [];

  const foldOne = (r: TokenRecord): void => {
    if (floorMs !== undefined && r.timestamp < floorMs) return; // outside the window
    if (!isBeforeToday(r.timestamp, referenceTimestamp)) return; // never seal today
    const key = localDateKey(r.timestamp);
    let acc = dayAccs.get(key);
    if (!acc) {
      acc = new DailyAccumulator(key);
      dayAccs.set(key, acc);
    }
    acc.fold(r);
  };

  let inferredTimes = 0;
  const foldFile = async (scanned: TokenRecord[]): Promise<void> => {
    if (scanned.length === 0) return;
    const { records, inferred } = settleInferredTimes(scanned);
    inferredTimes += inferred;
    if (!ctx.skipPricing) {
      try {
        await enrichCosts(records, ctx.pricing, "history", warnings, undefined, cardFor);
      } catch (error) {
        warnings.push({ scope: "history", message: `Pricing failed: ${toErrorMessage(error)}` });
      }
    }
    for (const r of records) {
      if (journaled.has(localDateKey(r.timestamp))) journaledRaw.push(r);
      else foldOne(r);
    }
  };

  for (const parser of ctx.parsers ?? getParsers(undefined)) {
    // Per-file bounded-read faults surface here for visibility. Callers decide
    // whether the resulting fold may be persisted; full rebuilds abort every
    // write when any provider is incomplete, while recent-window rebuilds also
    // retain their per-day grow-only comparison as a second line of defense.
    const scanOpts = {
      ...(floorMs !== undefined ? { modifiedSinceMs: floorMs } : {}),
      onWarning: (message: string, detail?: ScanFaultDetail) =>
        warnings.push(providerFault(parser.providerId, message, detail)),
      onNotice: (message: string) =>
        warnings.push({
          scope: "history",
          provider: parser.providerId,
          message: `${parser.providerId}: ${message}`,
          notice: true,
        }),
    };
    inferredTimes = 0;
    try {
      if (parser.scanStreaming) {
        await parser.scanStreaming(ctx.homeDir, scanOpts, foldFile);
      } else {
        await foldFile(await parser.scan(ctx.homeDir, scanOpts));
      }
      if (inferredTimes > 0) {
        warnings.push(inferredTimesNotice(parser.providerId, "history", inferredTimes));
      }
    } catch (error) {
      recordReaderFault(parser.providerId);
      warnings.push({
        scope: "provider",
        provider: parser.providerId,
        message: `${parser.providerId} rebuild failed — skipped (${toErrorMessage(error)}).`,
      });
    }
  }

  if (journaled.size > 0) {
    const carried: TokenRecord[] = [];
    for (const date of journaled)
      for (const item of carriedRecordsFor(ctx.homeDir, date)) carried.push(item);
    const extra = withCarried(journaledRaw, carried);
    if (extra.length > 0) {
      if (!ctx.skipPricing) {
        try {
          await enrichCosts(extra, ctx.pricing, "history", warnings, undefined, cardFor);
        } catch (error) {
          warnings.push({ scope: "history", message: `Pricing failed: ${toErrorMessage(error)}` });
        }
      }
      for (const r of extra) foldOne(r);
    }
  }

  const days = new Map<string, DailyAggregate>();
  for (const [date, acc] of dayAccs) {
    if (date >= todayKey) continue;
    const keys = keysByDay(acc.stableResponseRecords()).get(date) ?? new Map();
    const sealed = acc.seal();
    rememberReceipts(sealed, keys);
    days.set(date, sealed);
  }
  return days;
}

/**
 * Full historical rebuild — first-ever cold start, empty relay, or an explicit
 * full rebuild. Re-derives EVERY sealed day from raw and replaces the on-disk
 * relay. Memory-bounded by the streaming fold, but still the heaviest path.
 */
async function rebuildHistoricalFromScratch(
  ctx: ScanContext,
  referenceTimestamp: number,
  warnings: ScanWarning[]
): Promise<RelayState> {
  const quarantined = new Set<string>();
  const existing = loadRelay(ctx.homeDir, warnings, quarantined);
  // Each sealed day rebuilds at its own prices, as in the window rebuild.
  const kept = await keptPrices(ctx, existing, warnings);
  const cardFor = (r: TokenRecord) => kept.get(localDateKey(r.timestamp))?.[r.model]?.card;
  const warnBefore = warnings.length;
  const days = await foldRawIntoDays(ctx, referenceTimestamp, warnings, undefined, cardFor);
  const rebuildWarnings = warnings.slice(warnBefore);
  // Start from everything sealed. Raw ages out in weeks, so most sealed days
  // have nothing left to rebuild from: the relay is their only copy. This
  // used to start from an empty map and overwrite every rebuilt day, so a
  // full rescan dropped those days from history and shrank any day whose raw
  // had partly aged out.
  const aggregates = new Map(existing);
  const held: string[] = [];
  const keptSealed: string[] = [];
  for (const [date, day] of days) {
    if (quarantined.has(date)) continue; // unreadable sealed file: never overwrite it here
    // Persist every day the scan covered completely. A day a faulting file may
    // hold keeps whatever is sealed for it (or stays unsealed). This used to
    // refuse the whole rebuild on any partial read — so on a corpus with one
    // unreadable file a fresh install never got history, and redid the full
    // rebuild on every start.
    if (warningsBlockDay(rebuildWarnings, date)) {
      if (!existing.has(date)) markRelay(ctx.homeDir, date, "blocked");
      held.push(date);
      continue;
    }
    // Grow-only, like the window rebuild without force: a full rescan is the
    // wrong tool to shrink a sealed day — that takes an explicit forced
    // window rebuild after a backup.
    const sealed = existing.get(date);
    if (sealed && shouldKeepSealedDay(sealed, day, { force: false })) {
      keptSealed.push(date);
      continue;
    }
    await withPrices(ctx, day, warnings, kept.get(date));
    try {
      changeDay(ctx.homeDir, date, sealed, day);
      aggregates.set(date, day);
    } catch (error) {
      warnings.push({
        scope: "cache",
        message: `Failed to persist day ${date} to relay: ${toErrorMessage(error)}`,
      });
    }
  }
  const faulted = faultedProviders(rebuildWarnings);
  if (held.length === 0 && faulted.length > 0) {
    warnings.push({
      scope: "history",
      message: `Full rebuild: ${faulted.join(", ")} scan incomplete; not persisted for any day it may touch.`,
    });
  }
  if (held.length > 0) {
    warnings.push({
      scope: "history",
      message: `Full rebuild not persisted for ${held.length} day(s) (${listDays(held)}): a file that may hold their records could not be fully read. Every other day was rebuilt.`,
    });
  }
  if (keptSealed.length > 0) {
    warnings.push({
      scope: "history",
      message: `Full rebuild kept ${keptSealed.length} sealed day(s) (${listDays(keptSealed)}) whose rebuild carried less data — usually raw that has aged out. Sealed days only grow; a forced window rebuild is the way to shrink one.`,
    });
  }
  return { aggregates, historySource: days.size > 0 ? "rebuilt" : "none" };
}

function listDays(days: string[]): string {
  return `${days.slice(0, 5).join(", ")}${days.length > 5 ? ", …" : ""}`;
}

/**
 * The cards each sealed day on/after `floorKey` rebuilds with — the ones it
 * sealed with, or implied ones for a day sealed before cards existed — so a
 * rebuild changes a day's cost only when its tokens change, never because
 * kosha's rates moved since.
 */
async function keptPrices(
  ctx: ScanContext,
  aggregates: Map<string, DailyAggregate>,
  warnings: ScanWarning[],
  floorKey?: string
): Promise<Map<string, DayPrices>> {
  if (ctx.skipPricing) return new Map();
  const kept = capturedRates(ctx.homeDir, floorKey);
  // Load kosha before implying cards. scanRawRecords inits pricing, but it runs
  // after this, and on a fresh core (`tokmeter backfill`) nothing had loaded
  // kosha's runtime yet: no aliases, no fuzzy matches, so a sealed model such
  // as ribhu's "fable" got no card and a forced rebuild billed it $0.
  try {
    await ctx.pricing.init();
  } catch {
    /* scanRawRecords reports a pricing init failure */
  }
  for (const [date, day] of aggregates) {
    if (floorKey !== undefined && date < floorKey) continue;
    try {
      kept.set(date, { ...kept.get(date), ...(await pricesForRebuild(day, ctx.pricing)) });
    } catch (error) {
      warnings.push({
        scope: "history",
        message: `Couldn't read the prices ${date} sealed at — its rebuild uses today's: ${toErrorMessage(error)}`,
      });
    }
  }
  return kept;
}

/**
 * Bounded window rebuild — what the Hub's "Deep Rescan" runs. Re-derives ONLY
 * the last `windowDays` of sealed days from raw and overwrites just those files,
 * leaving older days untouched. This is the right-sized operation: it backfills
 * pace's costByHour (which only reads the last few days) and corrects any recent
 * day sealed by buggy code, WITHOUT the multi-GB full-history parse that OOM'd
 * the box. Older days' curves are never read by pace, so re-deriving them is
 * pure waste — we skip it.
 *
 * Sealed days are only REPLACED when the rebuild carries at least as much
 * data — day total and every provider bucket (see shouldKeepSealedDay). A
 * shrunken rebuild means missing data: raw JSONL cleaned up, a truncated
 * per-file read (now surfaced via onWarning), or a provider crash. This is
 * the guard whose absence let the 2026-07-12 deep rescan shrink a sealed
 * 2026-06-12. `force` overrides for an explicit "replace it anyway" rescan.
 */
function windowFloorMs(referenceTimestamp: number, windowDays: number): number {
  const d = new Date(referenceTimestamp);
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - windowDays);
  return startOfLocalDay(d.getTime());
}

export async function rebuildRecentWindow(
  ctx: ScanContext,
  referenceTimestamp: number,
  warnings: ScanWarning[],
  windowDays: number,
  force = false
): Promise<RelayState> {
  migrateV2IfNeeded(ctx.homeDir);
  const floorMs = windowFloorMs(referenceTimestamp, windowDays);
  const floorKey = localDateKey(floorMs);
  const quarantined = new Set<string>();
  const aggregates = loadRelay(ctx.homeDir, warnings, quarantined);
  // Each sealed day in the window rebuilds at its OWN prices.
  const kept = await keptPrices(ctx, aggregates, warnings, floorKey);
  const cardFor = (r: TokenRecord) => kept.get(localDateKey(r.timestamp))?.[r.model]?.card;
  const warnBefore = warnings.length;
  const rebuilt = await foldRawIntoDays(ctx, referenceTimestamp, warnings, floorMs, cardFor);
  const rebuildWarnings = warnings.slice(warnBefore);
  // Start from what's already sealed, overwrite ONLY the window's days.
  for (const [date, day] of rebuilt) {
    const existing = aggregates.get(date);
    // `force` consents to an intentional parser-driven shrink, never to a
    // broken read: a day a faulting file may hold is left as sealed, since a
    // new provider bucket for it may itself be partial.
    if (warningsBlockDay(rebuildWarnings, date)) {
      if (!existing) markRelay(ctx.homeDir, date, "blocked");
      warnings.push({
        scope: "history",
        message: `Rebuild of ${date} not persisted: a file that may hold its records could not be fully read.`,
      });
      continue;
    }
    if (quarantined.has(date) && !force) {
      // Unreadable, not absent: it may still be the only copy of that day.
      warnings.push({
        scope: "history",
        message: `Kept sealed day ${date} — its file could not be read, so a rebuild may not replace it without force.`,
      });
      continue;
    }
    if (existing && shouldKeepSealedDay(existing, day, { force })) {
      warnings.push({
        scope: "history",
        message: `Kept sealed day ${date} — rebuild carried less data (rebuilt ${day.totalTokens} vs sealed ${existing.totalTokens} tokens).`,
      });
      continue;
    }
    await withPrices(ctx, day, warnings, kept.get(date));
    try {
      changeDay(ctx.homeDir, date, existing, day, { force });
      aggregates.set(date, day);
    } catch (error) {
      warnings.push({
        scope: "cache",
        message: `Failed to persist day ${date} to relay: ${toErrorMessage(error)}`,
      });
    }
  }
  return { aggregates, historySource: "rebuilt" };
}

/**
 * Surgical, provider-scoped additive backfill. Re-derives ONE provider's raw
 * over the last `windowDays` sealed days and ADDS its contribution to each day
 * — it never re-derives or touches the other providers already sealed in that
 * day. This is the tool for picking up a NEWLY ADDED parser (or a freshly
 * registered custom source) on a machine where the full deep rescan can't:
 * when a day's OTHER providers' raw has aged out (e.g. codex pruned by a
 * compaction job), re-deriving the whole day shrinks it and the grow-only guard
 * rejects it, so the new provider never lands. Adding only the new provider's
 * slice sidesteps that entirely and is grow-only by construction.
 *
 * Today is never touched (the live scan owns it). It is bounded by the NEW
 * provider's own raw retention — a day whose provider raw has aged out simply
 * contributes nothing. It is idempotent: a day that already carries this
 * provider is skipped, so a re-run never double-counts (re-deriving an
 * already-present provider would need a subtract we deliberately don't do;
 * correcting one is a full-day rebuild, not this additive path).
 */
export async function backfillProviderIntoRelay(
  ctx: ScanContext,
  providerId: ProviderId,
  referenceTimestamp: number,
  warnings: ScanWarning[],
  windowDays: number
): Promise<RelayState> {
  migrateV2IfNeeded(ctx.homeDir);
  const floorMs = windowFloorMs(referenceTimestamp, windowDays);
  const todayKey = localDateKey(referenceTimestamp);
  const floorKey = localDateKey(floorMs);

  // scanRawRecords maps custom-eligible ids (chitragupta/grok/custom) to
  // CustomSourceParser and filters back to the requested providerId; ribhu is
  // now handled directly by RibhuParser.
  const warnBefore = warnings.length;
  const raw = await scanRawRecords(ctx, [providerId], "history", warnings, floorMs);
  const backfillWarnings = warnings.slice(warnBefore);

  // Keep only this provider's records that fall in the sealed window: on/after
  // the floor day and strictly before today (a multi-day file can carry records
  // outside the window; today belongs to the live scan). Validity + fingerprint
  // dedup mirror the cold fold paths (aggregateRecordsByDay / DailyAccumulator)
  // so a malformed or duplicated line can never poison an immutable sealed day.
  const byDate = new Map<string, TokenRecord[]>();
  const seenFingerprints = new Set<string>();
  for (const r of reconcileResponseRecords(raw)) {
    if (r.provider !== providerId) continue;
    if (!isValidRecord(r)) continue;
    const date = localDateKey(r.timestamp);
    if (date < floorKey || date >= todayKey) continue;
    const fp = recordFingerprint(r);
    if (seenFingerprints.has(fp)) continue;
    seenFingerprints.add(fp);
    (byDate.get(date) ?? byDate.set(date, []).get(date)!).push(r);
  }

  const quarantined = new Set<string>();
  const aggregates = loadRelay(ctx.homeDir, warnings, quarantined);
  let added = 0;
  let skipped = 0;
  for (const [date, records] of byDate) {
    if (quarantined.has(date)) {
      skipped++;
      continue; // unreadable sealed file: never overwrite the only copy
    }
    if (warningsBlockDay(backfillWarnings, date)) {
      // Additive and idempotent per day: adding a partial slice would make a
      // later re-run skip the day as "already backfilled". Leave it for one.
      warnings.push({
        scope: "history",
        message: `Provider backfill (${providerId}) for ${date} was not persisted: a file that may hold its records could not be fully read.`,
      });
      skipped++;
      continue;
    }
    const existing = aggregates.get(date);
    if (existing) {
      if (existing.providers[providerId]) {
        skipped++;
        continue; // already backfilled — additive re-run would double-count
      }
      // Clone so a failed writeDayFile never leaves mutated state in `aggregates`.
      // Bill the added provider at this day's prices where the day has a card
      // for the model (another provider used it that day); today's otherwise.
      const next = cloneDay(existing);
      const kept = { ...readRateSnapshot(ctx.homeDir, date), ...next.prices };
      for (const r of records) {
        const card = kept?.[r.model]?.card;
        if (card && r.costEligible !== false && r.usage?.cost !== "direct") priceWithCard(r, card);
        foldRecordIntoDay(next, r);
      }
      finalizeDay(next); // recompute totalTokens rollups after the fold
      await withPrices(ctx, next, warnings, kept);
      try {
        rememberReceipts(next, keysByDay(records).get(date) ?? new Map());
        changeDay(ctx.homeDir, date, existing, next, { additive: true });
        aggregates.set(date, next);
        added++;
      } catch (error) {
        warnings.push({
          scope: "cache",
          message: `Failed to persist day ${date} to relay: ${toErrorMessage(error)}`,
        });
      }
    } else {
      // No sealed day for this date yet — this provider is the only activity.
      const saved = ctx.skipPricing ? undefined : readRateSnapshot(ctx.homeDir, date);
      for (const r of records) {
        const card = saved?.[r.model]?.card;
        if (card && r.costEligible !== false && r.usage?.cost !== "direct") priceWithCard(r, card);
      }
      const fresh = aggregateRecordsByDay(records)[0];
      if (!fresh) continue;
      await withPrices(ctx, fresh, warnings, saved);
      try {
        rememberReceipts(fresh, keysByDay(records).get(date) ?? new Map());
        changeDay(ctx.homeDir, date, null, fresh);
        aggregates.set(date, fresh);
        added++;
      } catch (error) {
        warnings.push({
          scope: "cache",
          message: `Failed to persist day ${date} to relay: ${toErrorMessage(error)}`,
        });
      }
    }
  }

  if (faultedProviders(backfillWarnings).length > 0) {
    warnings.push({
      scope: "history",
      message: `Provider backfill (${providerId}): scan incomplete; not persisted for any day it may touch.`,
    });
  }
  warnings.push({
    scope: "history",
    message: `Provider backfill (${providerId}): added ${added} day(s), skipped ${skipped} already-present day(s), window ${windowDays}d.`,
  });
  return { aggregates, historySource: "rebuilt" };
}

/**
 * One-shot v2 monolith → per-day relay migration. Idempotent: when per-day
 * files already exist OR no legacy file is present, returns immediately.
 * After a successful migration we rename the legacy file to `.legacy` so
 * future cold starts read the relay only.
 */
function migrateV2IfNeeded(homeDir: string): void {
  const v2Path = join(homeDir, ".cache/tokmeter/history-snapshot.json");
  const result = migrateMonolithSnapshotIfNeeded(homeDir, v2Path, () => {
    if (!existsSync(v2Path)) return null;
    try {
      const parsed = JSON.parse(readFileSync(v2Path, "utf-8"));
      if (parsed?.version === 3 && Array.isArray(parsed.days)) return { days: parsed.days };
      if (Array.isArray(parsed?.records)) return { records: parsed.records };
    } catch {
      return null;
    }
    return null;
  });
  if (!result.migrated) return;
  try {
    if (existsSync(v2Path)) renameSync(v2Path, `${v2Path}.legacy`);
  } catch {
    // Best-effort — leftover legacy file is harmless once the relay is live.
  }
}
