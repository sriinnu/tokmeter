import { localDateKey, localDayBounds } from "./date-utils.js";
import type { DayPrices } from "./day-prices.js";
import { recordReaderFault } from "./parsers/utils/reader-metrics.js";
import { saveRecordCacheAsync } from "./parsers/utils/record-cache.js";
import { readRateSnapshot } from "./price-snapshots.js";
import { reconcileResponseRecords } from "./response-identity.js";
/**
 * @sriinnu/tokmeter-core — Parser orchestration + windowed raw scans.
 *
 * The scan pipeline is the layer between TokmeterCore and the provider
 * parsers. It runs every registered parser in parallel, flattens the
 * results, and enriches today's records with pricing. Historical-scope
 * scans get a 14-day mtime watermark; today-scope scans get a local-midnight
 * watermark — both stat-prune the corpus so RSS scales with the window,
 * not lifetime.
 */

import { startOfLocalDay } from "./date-utils.js";
import { CUSTOM_ELIGIBLE } from "./parsers/custom-source.js";
import { getParsers } from "./parsers/index.js";
import { markRecordCacheDirty, settleInferredTimes } from "./parsers/utils.js";
import type { PricingService } from "./pricing.js";
import { enrichCosts, toErrorMessage, type UnpricedTracker } from "./pricing-enrichment.js";
import type {
  ProviderId,
  ScanFaultDetail,
  ScanMeta,
  ScanWarning,
  SessionParser,
  TokenRecord,
} from "./types.js";

export interface ScanContext {
  homeDir: string;
  pricing: PricingService;
  skipPricing: boolean;
  parsers?: SessionParser[];
  sealedPrices?: (date: string) => DayPrices | undefined;
}

/**
 * Which records a scan may (re)price — the frozen-cost gate. A today-scope
 * scan prices ONLY records dated today; before-today records (e.g. a
 * yesterday tail in a still-active file) are FROZEN and never re-priced, so a
 * new model or a price change today can never alter yesterday's or any earlier
 * total. History-scope (first-ever rebuild / gap-fill) prices everything,
 * because those days are being freshly committed and have no frozen cost yet.
 */
export function selectRecordsToPrice(
  records: TokenRecord[],
  warningScope: "history" | "today",
  referenceTimestamp: number
): TokenRecord[] {
  if (warningScope !== "today") return records;
  const todayStart = startOfLocalDay(referenceTimestamp);
  return records.filter((r) => !(r.timestamp < todayStart));
}

/** A per-file parser fault as a provider-scoped, partial scan warning. */
/**
 * Say how many records had no timestamp of their own. They are dated by the
 * line before them, and one that falls on a day already sealed is counted
 * nowhere, so this must not stay silent. A notice: it never blocks a seal.
 */
/**
 * `beforeToday`: how many of them were dated to an earlier day. A scan only
 * adds those to the day still waiting to be sealed, so one whose day is
 * already sealed is counted nowhere, and the notice says so.
 */
export function inferredTimesNotice(
  provider: ProviderId,
  scope: "history" | "today",
  count: number,
  beforeToday = 0
): ScanWarning {
  const past =
    beforeToday > 0
      ? ` ${beforeToday} of them fall on an earlier day and aren't counted if that day is already sealed.`
      : "";
  return {
    scope,
    provider,
    message: `${provider}: ${count} record${count === 1 ? "" : "s"} had no timestamp; dated by the line before, or by when the session file was created.${past}`,
    notice: true,
  };
}

export function providerFault(
  provider: ProviderId,
  message: string,
  detail?: ScanFaultDetail
): ScanWarning {
  recordReaderFault(provider);
  return {
    scope: "provider",
    provider,
    message: `${provider} partial scan: ${message}`,
    partial: true,
    ...(detail?.file ? { file: detail.file } : {}),
    ...(detail?.readThroughMs !== undefined ? { readThroughMs: detail.readThroughMs } : {}),
  };
}

/** Top-level parser fan-out: runs every parser, optional mtime watermark. */
export async function scanRawRecords(
  ctx: ScanContext,
  providers: ProviderId[] | undefined,
  warningScope: "history" | "today",
  warnings: ScanWarning[],
  modifiedSinceMs?: number,
  unpricedTracker?: UnpricedTracker
): Promise<TokenRecord[]> {
  if (!ctx.skipPricing) {
    try {
      await ctx.pricing.init();
    } catch (error) {
      warnings.push({
        scope: warningScope,
        message: `Pricing initialization failed — continuing without pricing (${toErrorMessage(error)}).`,
      });
    }
  }

  const parserIds = providers?.length
    ? [...new Set(providers.map((p): ProviderId => (CUSTOM_ELIGIBLE.has(p) ? "custom" : p)))]
    : undefined;
  const parsers = ctx.parsers
    ? parserIds?.length
      ? ctx.parsers.filter((p) => parserIds.includes(p.providerId))
      : ctx.parsers
    : getParsers(parserIds);
  const results = await Promise.all(
    parsers.map(async (parser) => {
      try {
        const scanned = await parser.scan(ctx.homeDir, {
          ...(modifiedSinceMs !== undefined ? { modifiedSinceMs } : {}),
          // Per-file bounded-read faults surface as provider warnings so every
          // persistence path can refuse to seal an incomplete provider scan.
          onWarning: (message, detail) =>
            warnings.push(providerFault(parser.providerId, message, detail)),
          onNotice: (message) =>
            warnings.push({
              scope: warningScope,
              provider: parser.providerId,
              message: `${parser.providerId}: ${message}`,
              notice: true,
            }),
        });
        const settled = settleInferredTimes(scanned);
        if (settled.inferred > 0) {
          const today = new Date();
          today.setHours(0, 0, 0, 0);
          const beforeToday = settled.records.filter(
            (r) => r.timestampInferred && r.timestamp < today.getTime()
          ).length;
          warnings.push(
            inferredTimesNotice(parser.providerId, warningScope, settled.inferred, beforeToday)
          );
        }
        return settled.records;
      } catch (error) {
        recordReaderFault(parser.providerId);
        warnings.push({
          scope: "provider",
          provider: parser.providerId,
          message: `${parser.providerId} scan failed — skipped (${toErrorMessage(error)}).`,
        });
        return [] as TokenRecord[];
      }
    })
  );

  const requested = providers?.length ? new Set(providers) : null;
  const flat = reconcileResponseRecords(results.flat());
  const records = requested ? flat.filter((r) => requested.has(r.provider)) : flat;

  if (records.length > 0 && !ctx.skipPricing) {
    // Today-scope enrichment is gated to records actually dated today.
    // A today-active file (e.g. a long-running Claude session whose JSONL
    // is appended to today) can ALSO contain records from yesterday that
    // appeared earlier in the same file. Those historical records are
    // FROZEN — their cost must not be touched here, even if they currently
    // sit at $0 (model wasn't in kosha that day). Without this gate, the
    // first today-scope scan would silently price every yesterday-tail
    // record at today's rates and write the new cost back through the
    // record cache, breaking the snapshot's frozen-cost invariant on the
    // next history extension.
    //
    // History-scope (rebuild / gap fill) prices everything as before —
    // those records are being freshly committed to the snapshot and need
    // an initial cost.
    const referenceTimestamp = Date.now();
    const recordsToPrice = selectRecordsToPrice(records, warningScope, referenceTimestamp);
    if (recordsToPrice.length > 0) {
      const historic = new Map<string, DayPrices | undefined>();
      const today = localDateKey(referenceTimestamp);
      const todayBounds = localDayBounds(today);
      const enriched = await enrichCosts(
        recordsToPrice,
        ctx.pricing,
        warningScope,
        warnings,
        unpricedTracker,
        warningScope === "history"
          ? (r) => {
              if (todayBounds && r.timestamp >= todayBounds[0] && r.timestamp < todayBounds[1]) {
                return;
              }
              const date = localDateKey(r.timestamp);
              if (date >= today) return;
              if (!historic.has(date))
                historic.set(date, ctx.sealedPrices?.(date) ?? readRateSnapshot(ctx.homeDir, date));
              return historic.get(date)?.[r.model]?.card;
            }
          : undefined
      );
      if (enriched > 0) markRecordCacheDirty(ctx.homeDir);
    }
  }

  await saveRecordCacheAsync(ctx.homeDir, { force: warningScope === "history" });
  return records;
}

/** Today's records — mtime-pruned to today's active files, filtered to today's timestamps. */
export async function scanTodayRecords(
  ctx: ScanContext,
  providers: ProviderId[] | undefined,
  referenceTimestamp: number,
  warnings: ScanWarning[]
): Promise<TokenRecord[]> {
  const { today } = await scanTodayRecordsWithStragglers(
    ctx,
    providers,
    referenceTimestamp,
    warnings
  );
  return today;
}

/**
 * Today's active-file scan, partitioned into today's records and any
 * before-today "straggler" records physically present in the freshly-read
 * files. A session running nonstop across midnight appends a line dated
 * yesterday (e.g. 23:59:50) that the next post-midnight scan reads because the
 * same file also got a today write — without capturing these, the rollover
 * seal (which freezes yesterday from the stale in-memory accumulator) would
 * lose them permanently. The rollover folds stragglers into yesterday before
 * sealing; the accumulator's fingerprint dedup makes an already-counted
 * record a no-op, so this never double-counts. Stragglers are returned
 * as-parsed and NOT re-priced here, preserving the frozen-cost invariant.
 */
export async function scanTodayRecordsWithStragglers(
  ctx: ScanContext,
  providers: ProviderId[] | undefined,
  referenceTimestamp: number,
  warnings: ScanWarning[],
  /**
   * mtime floor for the file scan; defaults to today's local midnight. The
   * tick that crosses midnight passes an earlier one so files last written
   * between the previous tick and midnight are read before the day seals.
   */
  modifiedSinceMs: number = startOfLocalDay(referenceTimestamp),
  unpricedTracker?: UnpricedTracker
): Promise<{ today: TokenRecord[]; stragglers: TokenRecord[] }> {
  const rawRecords = await scanRawRecords(
    ctx,
    providers,
    "today",
    warnings,
    modifiedSinceMs,
    unpricedTracker
  );
  const today: TokenRecord[] = [];
  const stragglers: TokenRecord[] = [];
  const todayStart = startOfLocalDay(referenceTimestamp);
  for (const record of rawRecords) {
    if (record.timestamp < todayStart) stragglers.push(record);
    else today.push(record);
  }
  return { today, stragglers };
}

/** Unbounded historical scan — used only for first-ever cold start / explicit rescan. */
export async function scanHistoricalRecords(
  ctx: ScanContext,
  providers: ProviderId[] | undefined,
  referenceTimestamp: number,
  warnings: ScanWarning[]
): Promise<TokenRecord[]> {
  const rawRecords = await scanRawRecords(ctx, providers, "history", warnings);
  const todayStart = startOfLocalDay(referenceTimestamp);
  return rawRecords.filter((record) => record.timestamp < todayStart);
}

export function resolveTodayState(
  records: TokenRecord[],
  todayWarnings: ScanWarning[],
  isTodayOnlyScan: boolean
): ScanMeta["todayState"] {
  if (!todayWarnings.some((warning) => !warning.notice)) return "live";
  if (records.length > 0 || isTodayOnlyScan) return "degraded";
  return "snapshot-only";
}
