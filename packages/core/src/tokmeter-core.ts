import { type AgentMissionPayload, computeAgentMission } from "./agents.js";
import { cacheEconomics } from "./cache-economics.js";
import {
  flushRecordCacheWrites,
  preloadRecordCache,
  saveRecordCacheAsync,
} from "./parsers/utils/record-cache.js";
import { readRateSnapshot, saveRateSnapshot } from "./price-snapshots.js";
import {
  addLateReceipts,
  changeDay,
  keysByDay,
  lateDates,
  losesKnownUsage,
  markRelay,
  rememberReceipts,
  storeProof,
} from "./relay-integrity.js";
import { reconcileResponseRecords } from "./response-identity.js";
/**
 * @sriinnu/tokmeter-core — Main TokmeterCore class.
 *
 * Public API for scanning, aggregating, and querying token usage.
 * Consumable by CLI, TUI, web app, macOS bar, and external projects.
 */

import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, sep } from "node:path";
import { setImmediate as yieldToIO } from "node:timers/promises";
import {
  computeAllProjectsFromState,
  computeDailyBreakdownFromState,
  computeModelCostsFromState,
  computeProjectSummaryFromState,
  computeProviderBreakdownFromState,
  computeRawProjectNamesFromState,
  computeStatsFromRecords,
  computeStatsFromState,
  iterateAllDays,
} from "./aggregate-consumers.js";
import { aggregateRecordsByDay, type DailyAggregate, mergeDailyAggregate } from "./aggregates.js";
import {
  DailyAccumulator,
  dayFileMtime,
  loadAggregates,
  readDayFile,
  sealRolledOverDay,
} from "./aggregates-store.js";
import { filterByDate, filterByProject, filterByProvider } from "./aggregator.js";
import { type AliasMap, loadAliases } from "./alias-service.js";
import {
  type CoverageReport,
  findUnreadFiles,
  summarizeCoverage,
  writeCoverageReport,
} from "./coverage-check.js";
import {
  type CrossToolComparison,
  computeCrossToolComparison,
  projectModelCosts,
} from "./cross-tool.js";
import { localDateKey, localDayBounds, startOfLocalDay, yesterdayDateKey } from "./date-utils.js";
import { attachDayPrices, type DayPrices, priceCardsFor } from "./day-prices.js";
import { computeHubActivity, type HubActivity, type HubActivityScope } from "./hub-activity.js";
import { writeKoshaWishlist } from "./kosha-wishlist.js";
import { computeModelRates, type ModelRatesResponse } from "./model-rates.js";
import { createParsers } from "./parsers/index.js";
import {
  getCachedKoshaMtime,
  getCachedOverridesMtime,
  markRecordCacheDirty,
  saveRecordCacheToDisk,
  setCachedKoshaMtime,
  setCachedOverridesMtime,
} from "./parsers/utils.js";
import { hasPendingRestores, takePendingRestores } from "./pending-restore.js";
import { maybeBackgroundRefresh, PricingService, todayPricingStale } from "./pricing.js";
import {
  collectUnpricedRecords,
  enrichCosts,
  markPricingSkipped,
  resetCalculatedCosts,
  toErrorMessage,
  type UnpricedTracker,
} from "./pricing-enrichment.js";
import {
  backfillProviderIntoRelay,
  inspectRelayGap,
  loadExistingRelay,
  type RelayGapInfo,
  rebuildRecentWindow,
  refreshFromRelay,
  STREAMING_GAP_THRESHOLD_DAYS,
  streamCatchUpGap,
} from "./relay-loader.js";
import {
  resolveTodayState,
  type ScanContext,
  scanHistoricalRecords,
  scanRawRecords,
  scanTodayRecords,
  scanTodayRecordsWithStragglers,
} from "./scan-pipeline.js";
import { activeBillingBlock, computeStatbarSignals, computeStatuslineSignals } from "./signals.js";
import { saveSummaryCache } from "./summary-cache.js";
import { createSummaryQuery } from "./summary-query.js";
import { peekTodayJournalRecords, TodayJournal } from "./today-journal.js";
import type {
  DailyEntry,
  ModelSummary,
  ProjectSummary,
  ProviderId,
  RelayCatchupProgress,
  ScanMeta,
  ScanOptions,
  ScanWarning,
  SessionParser,
  StatbarSignals,
  TokenRecord,
  TokmeterConfig,
  TokmeterStats,
  TokmeterSummary,
} from "./types.js";
import { warningsBlockDay } from "./warning-coverage.js";

/** Longest signal lookback. Bounds daemon RSS by record count, not lifetime. */
const RECENT_RECORDS_WINDOW_DAYS = 14;

const EMPTY_SCAN_META: ScanMeta = {
  stableThrough: null,
  historySource: "none",
  todayState: "snapshot-only",
  lastScanAt: 0,
  warnings: [],
  unpricedModels: [],
  unpricedRecords: 0,
};

export class TokmeterCore {
  // Rolling 14-day window — feeds signals.ts; replaces lifetime records[].
  private recentRecords: TokenRecord[] = [];
  // Per-day historical aggregates keyed by YYYY-MM-DD; days strictly before today.
  private aggregates: Map<string, DailyAggregate> = new Map();
  // Live accumulator for today; null before the first scan completes.
  private todayAccumulator: DailyAccumulator | null = null;
  // When the tick that last fed the accumulator started reading files. Every
  // record written since then lives in a file modified since then.
  private lastTickStartedAt: number | null = null;
  // The cards the accumulator's day was last priced with. Kosha rewrites its
  // registry several times a day (every CLI, MCP server and the 00:05 cron
  // can refresh it), so by the midnight tick the registry has usually moved
  // on from the one that priced the outgoing day — see pricesForSeal.
  private lastPricedCards: { date: string; prices: DayPrices } | null = null;
  // Past days whose seal waits on a scan that reads them cleanly: a provider
  // fault that may hide their records held it. Each keeps the accumulator it
  // ran on, the straggler floor of its rollover tick and the cards it was
  // priced with, and stays readable from memory while today runs live.
  private heldSeals = new Map<
    string,
    { acc: DailyAccumulator; floor: number; prices: DayPrices | undefined }
  >();
  // Last records of files that vanished today, so the day only grows.
  private readonly todayJournal: TodayJournal;
  private readonly parsers: SessionParser[] = createParsers();
  private pricing: PricingService;
  private homeDir: string;
  private skipPricing: boolean;
  private scanMeta: ScanMeta = EMPTY_SCAN_META;
  private aliases: AliasMap | null = null;
  private scanChain: Promise<unknown> = Promise.resolve();
  private hasCompletedLiveScan = false;
  private hydratedOnly = false;
  private pendingRelayGap: RelayGapInfo | null = null;

  constructor(config?: TokmeterConfig) {
    this.homeDir = config?.homeDir || homedir();
    this.skipPricing = config?.skipPricing ?? false;
    this.pricing = new PricingService(config?.cacheDir, this.homeDir);
    this.todayJournal = new TodayJournal(this.homeDir);
  }

  /**
   * Populate aggregates and today's accumulator purely from persisted on-disk
   * caches (relay day files + today's journal snapshot), without running any
   * provider parsers. Lets the daemon answer queries immediately at startup
   * while the first live scan warms in the background.
   */
  hydrateFromDiskCache(now: number = Date.now()): boolean {
    const warnings: ScanWarning[] = [];
    let aggregates: Map<string, DailyAggregate>;
    try {
      aggregates = loadAggregates(this.homeDir, {
        onWarning: (message) => warnings.push({ scope: "history", message }),
      });
    } catch {
      return false;
    }
    const todayKey = localDateKey(now);
    aggregates.delete(todayKey);
    const todayRecords = peekTodayJournalRecords(this.homeDir, todayKey);
    if (aggregates.size === 0 && todayRecords.length === 0) return false;

    this.aggregates = aggregates;
    this.recentRecords = todayRecords;
    const [todayAgg] = aggregateRecordsByDay(todayRecords);
    const acc = new DailyAccumulator(todayKey);
    if (todayAgg && todayAgg.date === todayKey) acc.hydrate(todayAgg);
    this.todayAccumulator = acc;
    this.hasCompletedLiveScan = false;
    this.hydratedOnly = true;
    this.heldSeals.clear();
    this.lastPricedCards = null;
    this.lastTickStartedAt = null;
    const dates = [...aggregates.keys()].sort();
    this.scanMeta = {
      stableThrough: dates.length > 0 ? dates[dates.length - 1]! : null,
      historySource: "snapshot",
      todayState: "snapshot-only",
      lastScanAt: 0,
      warnings,
      unpricedModels: [],
      unpricedRecords: 0,
    };
    return true;
  }

  getHomeDir(): string {
    return this.homeDir;
  }

  /** Return the rolling in-memory window of recent raw records (no copy). */
  getRecentRecords(): TokenRecord[] {
    return this.recentRecords;
  }

  /** Force-flush any dirty in-memory record cache entries for this core to disk. */
  flushRecordCache(): void {
    saveRecordCacheToDisk(this.homeDir, { force: true });
  }

  /** Await any in-flight async cache writes, then force-flush dirty entries. */
  async flushRecordCacheAsync(): Promise<void> {
    await flushRecordCacheWrites();
    saveRecordCacheToDisk(this.homeDir, { force: true });
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.scanChain.then(fn, fn);
    this.scanChain = next.catch(() => {});
    return next;
  }

  getAliases(): AliasMap {
    if (!this.aliases) this.aliases = loadAliases(this.homeDir);
    return this.aliases;
  }

  /** Force a reload from disk — call after CLI mutations write the file. */
  reloadAliases(): void {
    this.aliases = loadAliases(this.homeDir);
  }

  private ctx(): ScanContext {
    return {
      homeDir: this.homeDir,
      pricing: this.pricing,
      skipPricing: this.skipPricing,
      parsers: this.parsers,
      sealedPrices: (date) => this.aggregates.get(date)?.prices,
    };
  }

  /**
   * Scan session files and refresh instance state.
   *
   * Default: relay load + bounded recent-window + today scan → 14d window.
   * Explicit-range (`since`/`until`/...): ad-hoc bounded raw scan for the
   * requested window; instance state still refreshes.
   */
  scan(options?: ScanOptions): Promise<TokenRecord[]> {
    return this.runSerialized(() => this.scanUnlocked(options));
  }

  getPendingRelayGap(): RelayGapInfo | null {
    return this.pendingRelayGap
      ? { ...this.pendingRelayGap, retry: [...this.pendingRelayGap.retry] }
      : null;
  }

  private computeStableThrough(
    referenceTimestamp: number,
    activeGap: RelayGapInfo | null
  ): string | null {
    if (activeGap === null) return yesterdayDateKey(referenceTimestamp);
    const beforeGap = yesterdayDateKey(new Date(`${activeGap.gapStart}T12:00:00`).getTime());
    for (const date of this.aggregates.keys()) {
      if (date <= beforeGap) return beforeGap;
    }
    return null;
  }

  /**
   * Stream any deferred multi-day relay gap into disk aggregates in small
   * batches without holding `runSerialized` during the file-by-file fold, so
   * `refreshToday()` keeps updating today's live numbers uninterrupted.
   */
  async catchUpRelayGap(opts?: {
    batchSize?: number;
    shouldAbort?: () => boolean;
    onBatchSealed?: (progress: RelayCatchupProgress) => Promise<void> | void;
  }): Promise<RelayCatchupProgress | null> {
    const referenceTimestamp = Date.now();
    const gap = this.pendingRelayGap ?? inspectRelayGap(this.homeDir, referenceTimestamp);
    if (!gap) {
      this.pendingRelayGap = null;
      return null;
    }
    const catchupWarnings: ScanWarning[] = [];
    const stagedAggregates = new Map<string, DailyAggregate>();
    const result = await streamCatchUpGap(
      this.ctx(),
      referenceTimestamp,
      gap,
      catchupWarnings,
      stagedAggregates,
      {
        batchSize: opts?.batchSize ?? 3,
        shouldAbort: opts?.shouldAbort,
        commitBatch: async (chunk) =>
          this.runSerialized(async () => {
            if (opts?.shouldAbort?.()) return [];
            const now = Date.now();
            const todayKey = localDateKey(now);
            const committed: DailyAggregate[] = [];
            for (const day of chunk) {
              if (day.date >= todayKey) continue;
              if (this.aggregates.has(day.date)) continue;
              if (dayFileMtime(this.homeDir, day.date) !== null) {
                try {
                  const onDisk = readDayFile(this.homeDir, day.date);
                  if (onDisk) this.aggregates.set(day.date, onDisk);
                } catch {
                  /* keep quarantined file untouched */
                }
                continue;
              }
              try {
                changeDay(this.homeDir, day.date, null, day);
                this.aggregates.set(day.date, day);
                committed.push(day);
              } catch (error) {
                markRelay(this.homeDir, day.date, "failed");
                catchupWarnings.push({
                  scope: "cache",
                  message: `Failed to persist day ${day.date} to relay: ${toErrorMessage(error)}`,
                });
              }
            }
            const remaining = inspectRelayGap(this.homeDir, now, {
              aggregates: this.aggregates,
            });
            this.pendingRelayGap = remaining;
            this.scanMeta = {
              ...this.scanMeta,
              historySource: "extended",
              stableThrough: this.computeStableThrough(now, remaining),
            };
            return committed;
          }),
        onBatchSealed: async (progress) => {
          await opts?.onBatchSealed?.(progress);
        },
      }
    );
    await this.runSerialized(async () => {
      const seen = new Set(
        this.scanMeta.warnings.map((w) => `${w.scope}:${w.provider ?? ""}:${w.message}`)
      );
      const mergedWarnings = [...this.scanMeta.warnings];
      for (const w of catchupWarnings) {
        const key = `${w.scope}:${w.provider ?? ""}:${w.message}`;
        if (!seen.has(key)) {
          seen.add(key);
          mergedWarnings.push(w);
        }
      }
      if (!result.aborted) {
        const now = Date.now();
        const remaining = inspectRelayGap(this.homeDir, now, {
          aggregates: this.aggregates,
        });
        // Clear pendingRelayGap even if some days stayed blocked or aged out so
        // routine 12s refreshToday ticks never re-run a full-corpus catch-up.
        // Next full scan / restart / rescan re-inspects the remaining gap, and
        // stableThrough stays pinned before it.
        this.pendingRelayGap = null;
        this.scanMeta = {
          ...this.scanMeta,
          warnings: mergedWarnings,
          stableThrough: this.computeStableThrough(now, remaining),
        };
        const cacheWarns = saveSummaryCache(this.homeDir, this.getSummary());
        if (cacheWarns.length > 0) {
          this.scanMeta = {
            ...this.scanMeta,
            warnings: [...this.scanMeta.warnings, ...cacheWarns],
          };
        }
      } else if (catchupWarnings.length > 0) {
        this.scanMeta = { ...this.scanMeta, warnings: mergedWarnings };
      }
    });
    return result.progress;
  }

  private async scanUnlocked(options?: ScanOptions): Promise<TokenRecord[]> {
    this.reloadAliases();
    await preloadRecordCache(this.homeDir);
    const referenceTimestamp = Date.now();
    const historyWarnings: ScanWarning[] = [];
    const todayWarnings: ScanWarning[] = [];
    const isTodayOnlyScan =
      options?.today === true &&
      !options?.since &&
      !options?.until &&
      !options?.week &&
      !options?.month &&
      !options?.year;

    if (!this.skipPricing) {
      try {
        await this.pricing.init();
        maybeBackgroundRefresh({
          homeDir: this.homeDir,
          cacheDir: this.pricing.getCacheDir(),
        });
      } catch {
        /* enrichCosts will re-warn if pricing stays unavailable */
      }
    }
    const currentKoshaMtime = this.pricing.getRegistryMtime();
    const currentOverridesMtime = this.pricing.getOverridesMtime();
    // A kosha refresh OR a pricing-overrides edit reprices today. Without the
    // overrides half, the Rates panel showed a new override at once while
    // today's already-priced records kept the old kosha price until midnight.
    const koshaChanged =
      !this.skipPricing &&
      todayPricingStale(
        { registryMtime: currentKoshaMtime, overridesMtime: currentOverridesMtime },
        {
          registryMtime: getCachedKoshaMtime(this.homeDir),
          overridesMtime: getCachedOverridesMtime(this.homeDir),
        }
      );

    let historySource: ScanMeta["historySource"] = "snapshot";
    if (!isTodayOnlyScan) {
      await this.consumePendingRestores(referenceTimestamp, historyWarnings);
      const deferredGap =
        options?.deferLargeRelayGap && !options.rescanHistory
          ? inspectRelayGap(this.homeDir, referenceTimestamp)
          : null;
      if (deferredGap && deferredGap.missingDaysCount >= STREAMING_GAP_THRESHOLD_DAYS) {
        const loaded = loadExistingRelay(this.homeDir, historyWarnings);
        this.aggregates = loaded.aggregates;
        historySource = loaded.historySource;
        this.pendingRelayGap = deferredGap;
      } else {
        const relay = await refreshFromRelay(
          this.ctx(),
          referenceTimestamp,
          historyWarnings,
          Boolean(options?.rescanHistory)
        );
        this.aggregates = relay.aggregates;
        historySource = relay.historySource;
        this.pendingRelayGap = null;
      }
    }

    const scannedToday = await scanTodayRecordsWithStragglers(
      this.ctx(),
      options?.providers,
      referenceTimestamp,
      todayWarnings,
      this.stragglerFloor(referenceTimestamp)
    );
    // A provider-filtered scan would make every other file look deleted, so it
    // only reads the journal.
    const todayRecords = options?.providers?.length
      ? this.todayJournal.withCarriedFor(scannedToday.today, options.providers, referenceTimestamp)
      : this.todayJournal.reconcile(
          scannedToday.today,
          referenceTimestamp,
          scannedToday.stragglers
        );

    // Historical days are frozen on disk; only today reprices here.
    const unpricedTracker = { models: new Set<string>(), records: 0 };
    if (todayRecords.length > 0 && !this.skipPricing) {
      let enriched = 0;
      if (koshaChanged) {
        const repriced = todayRecords.map((r) => ({
          ...r,
          ...(r.usage ? { usage: { ...r.usage } } : {}),
        }));
        resetCalculatedCosts(repriced);
        enriched = await enrichCosts(
          repriced,
          this.pricing,
          "today",
          todayWarnings,
          unpricedTracker
        );
        for (let i = 0; i < todayRecords.length; i++) {
          todayRecords[i]!.cost = repriced[i]!.cost;
          if (repriced[i]!.usage !== undefined) todayRecords[i]!.usage = repriced[i]!.usage;
        }
      } else {
        enriched = await enrichCosts(
          todayRecords,
          this.pricing,
          "today",
          todayWarnings,
          unpricedTracker
        );
      }
      if (enriched > 0) markRecordCacheDirty(this.homeDir);
      const latestKoshaMtime = this.pricing.getRegistryMtime();
      if (latestKoshaMtime > 0) setCachedKoshaMtime(latestKoshaMtime, this.homeDir);
      setCachedOverridesMtime(this.pricing.getOverridesMtime(), this.homeDir);
      await saveRecordCacheAsync(this.homeDir, { force: true });
    }

    // recentRecords accumulates FORWARD — it is never re-derived from a raw
    // history scan. The invariant: a scan reads today's live files + the sealed
    // relay, nothing else. Past days for the bar's totals/chart come from the
    // relay aggregates; pace's intraday baseline comes from their costByHour.
    // The only thing recentRecords still feeds is today's burn/cache signals and
    // the rollover seal's straggler dedup — both satisfied by carrying the prior
    // window's before-today records + today. On cold start this.recentRecords is
    // empty, so it's today-only (and no seal runs — refreshTodayAccumulator only
    // seals when a prior accumulator exists, i.e. the daemon crossed midnight).
    const todayStart = startOfLocalDay(referenceTimestamp);
    const carriedRecent = this.hasCompletedLiveScan
      ? this.recentRecords.filter((r) => r.timestamp < todayStart)
      : [];
    // A provider-filtered scan only saw those providers. Keep everyone else's
    // today as it was, or a filtered scan just before midnight would leave
    // the rollover seal a partial day.
    const filtered = options?.providers?.length ? new Set(options.providers) : null;
    const stateToday = filtered
      ? [
          ...this.recentRecords.filter(
            (r) => !(r.timestamp < todayStart) && !filtered.has(r.provider)
          ),
          ...todayRecords,
        ]
      : todayRecords;
    const sealPrices = await this.pricesForSeal(
      referenceTimestamp,
      scannedToday.stragglers,
      koshaChanged
    );
    const nextRecent = this.sliceRecent([...carriedRecent, ...stateToday], referenceTimestamp);
    await this.refreshTodayAccumulator(
      stateToday,
      referenceTimestamp,
      scannedToday.stragglers,
      sealPrices,
      (date) => !options?.providers?.length && !warningsBlockDay(todayWarnings, date),
      todayWarnings,
      nextRecent
    );
    todayWarnings.push(...this.heldSealWarnings());
    if (!options?.providers?.length) this.lastTickStartedAt = referenceTimestamp;

    const hasExplicitRange = Boolean(
      options?.since || options?.until || options?.week || options?.month || options?.year
    );
    let returned: TokenRecord[];
    if (hasExplicitRange && !isTodayOnlyScan) {
      let mtimeFloor = 0;
      if (options?.since) {
        const parsed = /^\d{4}-\d{2}-\d{2}$/.test(options.since)
          ? new Date(`${options.since}T00:00:00`).getTime()
          : new Date(options.since).getTime();
        if (Number.isFinite(parsed) && parsed > 0) mtimeFloor = parsed;
      }
      const adHoc = await scanRawRecords(
        this.ctx(),
        options?.providers,
        "history",
        historyWarnings,
        mtimeFloor
      );
      returned = adHoc;
      if (options?.providers?.length) returned = filterByProvider(returned, options.providers);
      if (options?.project) returned = filterByProject(returned, options.project);
      returned = filterByDate(returned, options ?? {});
      if (this.skipPricing) markPricingSkipped(returned);
    } else {
      returned = this.recentRecords;
      if (options?.providers?.length) returned = filterByProvider(returned, options.providers);
      if (options?.project) returned = filterByProject(returned, options.project);
      if (isTodayOnlyScan) returned = filterByDate(returned, options ?? {});
      if (this.skipPricing) markPricingSkipped(returned);
    }

    const activeGap = isTodayOnlyScan
      ? null
      : (this.pendingRelayGap ??
        inspectRelayGap(this.homeDir, referenceTimestamp, { aggregates: this.aggregates }));
    this.scanMeta = {
      stableThrough: isTodayOnlyScan
        ? null
        : this.computeStableThrough(referenceTimestamp, activeGap),
      historySource: isTodayOnlyScan ? "none" : historySource,
      todayState: resolveTodayState(returned, todayWarnings, isTodayOnlyScan),
      lastScanAt: Date.now(),
      warnings: [...historyWarnings, ...todayWarnings],
      unpricedModels: [...unpricedTracker.models].sort(),
      unpricedRecords: unpricedTracker.records,
    };

    if (!isTodayOnlyScan && !options?.providers?.length) {
      this.hasCompletedLiveScan = true;
      this.hydratedOnly = false;
    }

    await this.capturePricedCards();
    writeKoshaWishlist(this.homeDir, unpricedTracker, returned);
    const summaryCacheWarnings = saveSummaryCache(this.homeDir, this.getSummary());
    if (summaryCacheWarnings.length > 0) {
      this.scanMeta = {
        ...this.scanMeta,
        warnings: [...this.scanMeta.warnings, ...summaryCacheWarnings],
      };
    }

    return returned;
  }

  /**
   * Warm-path refresh: today-only scan + splice into the rolling window.
   * The daemon's hot path. Falls back to a full {@link scan} on cold start
   * or when the core was only hydrated from disk cache so far.
   */
  refreshToday(now: number = Date.now()): Promise<TokenRecord[]> {
    return this.runSerialized(() =>
      !this.hasCompletedLiveScan || this.todayAccumulator === null
        ? this.scanUnlocked()
        : this.refreshTodayUnlocked(now)
    );
  }

  private async refreshTodayUnlocked(now: number): Promise<TokenRecord[]> {
    const todayWarnings: ScanWarning[] = [];
    let koshaChanged = false;
    if (!this.skipPricing) {
      // The daemon lives on this path (a full scan runs only at start), so
      // without this a long-running daemon never refreshed kosha unless the
      // macOS launchd job was installed, and prices went stale on Linux and
      // Windows. Fresh registry or a recent attempt → no-op.
      maybeBackgroundRefresh({
        homeDir: this.homeDir,
        cacheDir: this.pricing.getCacheDir(),
      });
      try {
        await this.pricing.init();
      } catch {
        /* enrichCosts re-warns if pricing stays unavailable */
      }
      const mtime = this.pricing.getRegistryMtime();
      koshaChanged = todayPricingStale(
        { registryMtime: mtime, overridesMtime: this.pricing.getOverridesMtime() },
        {
          registryMtime: getCachedKoshaMtime(this.homeDir),
          overridesMtime: getCachedOverridesMtime(this.homeDir),
        }
      );
    }

    await this.consumePendingRestores(now, todayWarnings);

    const unpricedTracker: UnpricedTracker = { models: new Set<string>(), records: 0 };
    const scanned = await scanTodayRecordsWithStragglers(
      this.ctx(),
      undefined,
      now,
      todayWarnings,
      this.stragglerFloor(now),
      this.skipPricing ? undefined : unpricedTracker
    );
    // Let pending HTTP reads use the last published totals between CPU-heavy stages.
    await yieldToIO();
    const stragglers = scanned.stragglers;
    // Grow-only: a file archived or deleted today keeps its records until the seal.
    const today = this.todayJournal.reconcile(scanned.today, now, stragglers);

    if (this.skipPricing) {
      markPricingSkipped(today);
    } else if (koshaChanged && today.length > 0) {
      const repriced = today.map((r) => ({
        ...r,
        ...(r.usage ? { usage: { ...r.usage } } : {}),
      }));
      resetCalculatedCosts(repriced);
      const enriched = await enrichCosts(
        repriced,
        this.pricing,
        "today",
        todayWarnings,
        unpricedTracker
      );
      for (let i = 0; i < today.length; i++) {
        today[i]!.cost = repriced[i]!.cost;
        if (repriced[i]!.usage !== undefined) today[i]!.usage = repriced[i]!.usage;
      }
      if (enriched > 0) markRecordCacheDirty(this.homeDir);
      const mtime = this.pricing.getRegistryMtime();
      if (mtime > 0) setCachedKoshaMtime(mtime, this.homeDir);
      setCachedOverridesMtime(this.pricing.getOverridesMtime(), this.homeDir);
      await saveRecordCacheAsync(this.homeDir, { force: true });
    }

    const todayUnpriced: UnpricedTracker = this.skipPricing
      ? { models: new Set<string>(), records: 0 }
      : collectUnpricedRecords(today, this.pricing);

    const sealPrices = await this.pricesForSeal(now, stragglers, koshaChanged);
    const todayStart = startOfLocalDay(now);
    const recentHistory = this.recentRecords.filter((r) => r.timestamp < todayStart);
    const nextRecent = this.sliceRecent([...recentHistory, ...today], now);
    await yieldToIO();
    // Only a fault that can hide a past day's records may hold its seal; any
    // other fault (a broken file not written since before that day, or whose
    // unread tail is newer) used to stall the rollover indefinitely.
    const sealed = await this.refreshTodayAccumulator(
      today,
      now,
      stragglers,
      sealPrices,
      (date) => !warningsBlockDay(todayWarnings, date),
      todayWarnings,
      nextRecent
    );
    todayWarnings.push(...this.heldSealWarnings());
    this.lastTickStartedAt = now;
    if (sealed.length > 0) {
      // Off the tick: the walk is async and budgeted, and a failure must never
      // touch the seal that just happened.
      const held = [...this.recentRecords, ...stragglers];
      const readFiles = held.map((r) => r.sourceFile ?? "");
      for (const date of sealed) void this.checkSealedDayCoverage(date, readFiles, held);
    }

    this.scanMeta = {
      ...this.scanMeta,
      todayState: resolveTodayState(this.recentRecords, todayWarnings, false),
      lastScanAt: Date.now(),
      // Drop the previous tick's today AND provider warnings before merging —
      // this tick's todayWarnings carries both kinds afresh. Without the
      // provider filter, a persistently unreadable file added one identical
      // warning per 12s tick, growing scanMeta.warnings (and every
      // /api/summary payload) without bound.
      warnings: [
        ...this.scanMeta.warnings.filter((w) => w.scope !== "today" && w.scope !== "provider"),
        ...todayWarnings,
      ],
      unpricedModels: [...todayUnpriced.models].sort(),
      unpricedRecords: todayUnpriced.records,
    };

    await this.capturePricedCards();
    writeKoshaWishlist(this.homeDir, todayUnpriced, today);
    // No saveSummaryCache here: that's an offline fallback, not per-tick —
    // serializing recentRecords every 12s would spike RSS by hundreds of MB.
    return this.recentRecords;
  }

  /** Remember the cards today's records are priced with, for the next seal. */
  private async capturePricedCards(): Promise<void> {
    const acc = this.todayAccumulator;
    if (this.skipPricing || !acc || acc.isEmpty()) return;
    try {
      const models = Object.keys(acc.toAggregate().models);
      const prices = await priceCardsFor(models, this.pricing);
      if (
        this.lastPricedCards?.date === acc.date &&
        JSON.stringify(this.lastPricedCards.prices) === JSON.stringify(prices)
      )
        return;
      saveRateSnapshot(this.homeDir, acc.date, prices);
      this.lastPricedCards = { date: acc.date, prices };
    } catch {
      this.scanMeta.warnings.push({
        scope: "cache",
        message:
          "Could not persist rates for " + acc.date + ". Keeping the previous price snapshot.",
      });
    }
  }

  /**
   * mtime floor for this tick's file scan. Normally today's local midnight.
   * On the tick that crosses midnight it reaches back to when the previous
   * tick started (never before the outgoing day began): a record written
   * after that tick but before midnight sits in a file that may not be
   * touched again after midnight, and a midnight floor never read it — the
   * seal then froze the day without it. Measured on real data: 6 of 7 nights
   * lost the Codex records of the last minutes before midnight (e.g. 4
   * records, 36,240 input tokens on 2026-10-28) because the bar polls every
   * 300 s and the first post-midnight tick sealed at 00:00:04.
   */
  private stragglerFloor(now: number): number {
    // Never treat disk-hydrated state as a live previous tick for rollover stragglers.
    if (this.hydratedOnly) return startOfLocalDay(now);
    // A held day is re-read from its own rollover floor on every tick until it
    // seals, so the records that tick found still reach the seal.
    let floor = startOfLocalDay(now);
    for (const held of this.heldSeals.values()) floor = Math.min(floor, held.floor);
    const prev = this.todayAccumulator;
    if (!prev || prev.date >= localDateKey(now)) return floor;
    const outgoingStart = startOfLocalDay(new Date(`${prev.date}T00:00:00`).getTime());
    const lastTick = this.lastTickStartedAt ?? outgoingStart;
    return Math.min(floor, Math.max(outgoingStart, Math.min(lastTick, startOfLocalDay(now))));
  }

  /** One notice per held day, so a surface can say why it isn't sealed yet. */
  private heldSealWarnings(): ScanWarning[] {
    return [...this.heldSeals.keys()].map((date) => ({
      scope: "today" as const,
      notice: true,
      message: `${date} is not sealed yet: a provider fault may hide some of its records. It is kept in memory and seals on the first tick that reads it cleanly.`,
    }));
  }

  private sliceRecent(records: TokenRecord[], referenceTimestamp: number): TokenRecord[] {
    const cutoff = referenceTimestamp - RECENT_RECORDS_WINDOW_DAYS * 86_400_000;
    const out: TokenRecord[] = [];
    for (const r of records) if (r.timestamp >= cutoff) out.push(r);
    return out;
  }

  /**
   * The cards to seal the outgoing day with, when this tick crosses midnight.
   * They must be the cards its records were priced with, which is the current
   * registry unless kosha changed this very tick (a wake after midnight runs
   * the 00:05 refresh and the seal together). Then nobody can vouch for them:
   * the day seals without cards and a later rebuild implies them from its cost.
   */
  private async pricesForSeal(
    referenceTimestamp: number,
    stragglers: TokenRecord[],
    koshaChanged: boolean
  ): Promise<DayPrices | undefined> {
    if (this.hydratedOnly) return undefined;
    const prev = this.todayAccumulator;
    if (!prev || this.skipPricing) return undefined;
    if (prev.date >= localDateKey(referenceTimestamp)) return undefined;
    if (this.lastPricedCards?.date === prev.date) return this.lastPricedCards.prices;
    if (koshaChanged) {
      // The registry moved since the outgoing day was last priced, so the
      // current cards can't vouch for its costs — but the cards captured at
      // that last pricing can. Returning nothing here sealed EVERY rollover
      // since cards were introduced without them (2026-10-21 → 10-28 all
      // card-less): kosha rewrites registry.json during the day, so by the
      // midnight tick it had nearly always changed.
      return this.lastPricedCards?.date === prev.date ? this.lastPricedCards.prices : undefined;
    }
    const models = new Set(Object.keys(prev.toAggregate().models));
    const prevBounds = localDayBounds(prev.date);
    for (const r of [...this.recentRecords, ...stragglers]) {
      const inPrev = prevBounds
        ? r.timestamp >= prevBounds[0] && r.timestamp < prevBounds[1]
        : localDateKey(r.timestamp) === prev.date;
      if (inPrev) models.add(r.model);
    }
    try {
      return await priceCardsFor(models, this.pricing);
    } catch {
      return undefined; // seal without cards rather than not seal
    }
  }

  /** Returns the days this call sealed to disk. */
  private async refreshTodayAccumulator(
    todayRecords: TokenRecord[],
    referenceTimestamp: number,
    stragglers: TokenRecord[] = [],
    sealPrices: DayPrices | undefined,
    canSeal: (date: string) => boolean,
    warnings: ScanWarning[] = [],
    nextRecent?: TokenRecord[]
  ): Promise<string[]> {
    const todayKey = localDateKey(referenceTimestamp);

    // Seal-on-rollover. If the daemon ran across midnight, the outgoing
    // accumulator holds a now-complete past day — freeze it into the relay so
    // the day survives even if its raw JSONL is later deleted, instead of
    // waiting for a cold-start gap-fill that re-reads the JSONL.
    const prev = this.todayAccumulator;
    if (
      this.hasCompletedLiveScan &&
      prev &&
      prev.date < todayKey &&
      !this.heldSeals.has(prev.date)
    ) {
      this.heldSeals.set(prev.date, {
        acc: prev,
        floor: this.stragglerFloor(referenceTimestamp),
        prices: sealPrices,
      });
    }

    const sealedNow: string[] = [];
    const dates = [...this.heldSeals.keys()].sort();
    for (const date of dates) {
      const held = this.heldSeals.get(date);
      if (!held) continue;
      if (date >= todayKey) {
        // The clock stepped back past it: the live accumulator owns the day.
        this.heldSeals.delete(date);
        continue;
      }
      if (dayFileMtime(this.homeDir, date) !== null) {
        // Sealed meanwhile by a gap fill or another process: the file wins.
        // A file that can't be read is left out of the totals and kept as-is,
        // as the relay loader does; throwing here would fail every tick.
        this.heldSeals.delete(date);
        try {
          const onDisk = readDayFile(this.homeDir, date);
          if (onDisk) this.aggregates.set(date, onDisk);
        } catch {
          this.aggregates.delete(date);
        }
        continue;
      }
      // Re-derive the day from a DEDUPED aggregation of its records rather
      // than folding stragglers into the accumulator. It is built via
      // hydrate(), which clears the fingerprint set — so folding a straggler
      // that was already counted before midnight would double-count it into
      // the immutable sealed day. Instead, aggregate the union of the
      // last-seen recent records + freshly-scanned stragglers for that day;
      // aggregateRecordsByDay dedups by fingerprint, so an already-counted
      // record collapses (no double-count) while a genuinely late record is
      // still captured (no loss). Falls back to the accumulator's own totals
      // if no records for the day are in memory.
      //
      // Late stragglers arrive unpriced because selectRecordsToPrice() freezes
      // before-today records on today scans. Shallow-clone and price them using
      // the outgoing day's held price cards first (then current pricing for any
      // brand-new model) while keeping recentRecords first so already-priced
      // pre-midnight records retain their frozen costs.
      const dateBounds = localDayBounds(date);
      const inDate = (r: TokenRecord) =>
        dateBounds
          ? r.timestamp >= dateBounds[0] && r.timestamp < dateBounds[1]
          : localDateKey(r.timestamp) === date;
      const recentForDate = this.recentRecords.filter(inDate);
      const stragglersForDate = stragglers
        .filter(inDate)
        .map((r) => ({ ...r, ...(r.usage ? { usage: { ...r.usage } } : {}) }));
      if (stragglersForDate.length > 0) {
        if (this.skipPricing) {
          markPricingSkipped(stragglersForDate);
        } else {
          await enrichCosts(
            stragglersForDate,
            this.pricing,
            "today",
            warnings,
            undefined,
            (r) => held.prices?.[r.model]?.card
          );
          if (held.prices) {
            const missingModels = new Set<string>();
            for (const r of stragglersForDate) {
              if (r.cost > 0 && r.usage?.cost === "calculated" && !held.prices[r.model]) {
                missingModels.add(r.model);
              }
            }
            if (missingModels.size > 0) {
              try {
                const extra = await priceCardsFor(missingModels, this.pricing);
                for (const price of Object.values(extra)) price.estimated = true;
                held.prices = { ...held.prices, ...extra };
              } catch {
                /* keep existing held cards; straggler cost is already calculated */
              }
            }
          }
        }
      }
      const records = reconcileResponseRecords([...recentForDate, ...stragglersForDate]);
      const derived = aggregateRecordsByDay(records).find((d) => d.date === date);
      const ran = held.acc.toAggregate();
      const day = new DailyAccumulator(date);
      // Grow-only: a day held past the recent window keeps only its late
      // records in memory, and those alone would seal it short.
      const useDerived =
        derived && derived.totalTokens >= ran.totalTokens && !losesKnownUsage(ran, derived);
      day.hydrate(useDerived ? derived : ran);
      if (derived && !useDerived && losesKnownUsage(derived, ran)) {
        markRelay(this.homeDir, date, "conflict");
        warnings.push({
          scope: "history",
          message: `Incompatible rollover records for ${date}. Kept the prior day in memory for reconciliation.`,
        });
        this.aggregates.set(date, ran);
        continue;
      }
      if (!canSeal(date)) {
        markRelay(this.homeDir, date, "blocked");
        // A fault may hide some of this day's records. Holding the seal used
        // to hold today too: the accumulator stayed on the outgoing day, so
        // "today" read yesterday's numbers and today's usage went uncounted
        // (2026-10-30: a Copilot scan crash kept 10-29 as today until 09:23).
        // Keep the day readable from memory and let today run.
        this.aggregates.set(date, day.toAggregate());
        continue;
      }
      let sealed: DailyAggregate | null;
      try {
        if (!day.isEmpty()) markRelay(this.homeDir, date, "pending");
        const written = sealRolledOverDay(this.homeDir, day, todayKey, held.prices);
        sealed = written ?? readDayFile(this.homeDir, date);
        if (written && useDerived)
          storeProof(this.homeDir, written, keysByDay(records).get(date) ?? new Map());
        markRelay(this.homeDir, date, undefined);
      } catch (error) {
        this.aggregates.set(date, day.toAggregate());
        warnings.push({
          scope: "cache",
          message: `Could not seal ${date}, will retry: ${toErrorMessage(error)}`,
        });
        continue;
      }
      if (sealed) {
        this.aggregates.set(sealed.date, sealed);
        sealedNow.push(sealed.date);
      } else {
        this.aggregates.delete(date); // an empty day has nothing to seal
      }
      this.heldSeals.delete(date);
    }

    for (const date of lateDates(this.homeDir, this.aggregates, stragglers)) {
      if (this.heldSeals.has(date)) continue;
      try {
        const existing = this.aggregates.get(date);
        const updated =
          existing && canSeal(date)
            ? addLateReceipts(this.homeDir, existing, stragglers, this.skipPricing)
            : undefined;
        if (updated) {
          this.aggregates.set(date, updated);
          warnings.push({
            scope: "history",
            notice: true,
            message: `Added ${updated.recordCount - existing!.recordCount} confirmed late responses for ${date}. Original retained.`,
          });
          continue;
        }
        markRelay(this.homeDir, date, "late");
      } catch (error) {
        warnings.push({
          scope: "cache",
          message: `Retained ${date} after a reconciliation failure: ${toErrorMessage(error)}`,
        });
        continue;
      }
      warnings.push({
        scope: "today",
        notice: true,
        message: `Late usage detected for ${date}. Sealed totals preserved for review.`,
      });
    }
    // Never let a day live in BOTH the sealed-aggregates map and the live
    // accumulator: if the wall clock steps backward across midnight (NTP step,
    // VM snapshot restore, suspend/resume, manual set) todayKey can equal a
    // day already sealed into `aggregates`, and the read layer would count it
    // twice. Evict the map entry — the live accumulator becomes the single
    // owner of today, and it is re-hydrated from a fresh scan just below.
    this.aggregates.delete(todayKey);

    const [todayAgg] = aggregateRecordsByDay(todayRecords);
    const acc = new DailyAccumulator(todayKey);
    if (todayAgg && todayAgg.date === todayKey) acc.hydrate(todayAgg);
    if (nextRecent) this.recentRecords = nextRecent;
    this.todayAccumulator = acc;
    return sealedNow;
  }

  // ─── Read API — delegators to aggregate-consumers + signals ──────────────

  getCacheEconomics(records: readonly TokenRecord[]) {
    return cacheEconomics(records, (r) => {
      const date = localDateKey(r.timestamp);
      return (
        this.lastPricedCards?.date === date
          ? this.lastPricedCards.prices
          : this.aggregates.get(date)?.prices
      )?.[r.model];
    });
  }

  getDailyAggregates(): DailyAggregate[] {
    return [...this.aggregates.values()].sort((a, b) =>
      a.date < b.date ? -1 : a.date > b.date ? 1 : 0
    );
  }

  /**
   * Drop cleaned session files/dirs from in-memory today state and refresh
   * any shrunk or deleted historical relay days from disk.
   */
  pruneAfterCleanup(deletedPaths: string[], affectedPastDates: string[] = []): void {
    this.todayJournal.prunePaths(deletedPaths);
    if (deletedPaths.length > 0) {
      const deleted = deletedPaths.map((p) => resolve(p));
      const isDeleted = (sourceFile: string | undefined) => {
        if (!sourceFile) return false;
        const rs = resolve(sourceFile);
        return deleted.some((d) => rs === d || rs.startsWith(`${d}${sep}`));
      };
      this.recentRecords = this.recentRecords.filter((r) => !isDeleted(r.sourceFile));
      this.todayAccumulator = null;
    }
    for (const date of affectedPastDates) {
      try {
        const onDisk = readDayFile(this.homeDir, date);
        if (onDisk) this.aggregates.set(date, onDisk);
        else this.aggregates.delete(date);
      } catch {
        this.aggregates.delete(date);
      }
    }
  }

  private async consumePendingRestores(
    referenceTimestamp: number,
    warnings: ScanWarning[]
  ): Promise<void> {
    if (!hasPendingRestores(this.homeDir)) return;
    const batches = takePendingRestores(this.homeDir);
    if (batches.length === 0) return;

    const addVariants = (set: Set<string>, p: string) => {
      const resolved = resolve(p);
      set.add(resolved);
      if (existsSync(resolved)) {
        try {
          set.add(realpathSync(resolved));
        } catch {
          /* ignore */
        }
      }
    };

    const restoredSet = new Set<string>();
    const createdByRestore = new Set<string>();
    const preExisting = new Set<string>();

    for (const batch of batches) {
      const batchExisted = new Set<string>();
      for (const ep of batch.existedBefore) addVariants(batchExisted, ep);
      for (const rp of batch.restoredPaths) {
        addVariants(restoredSet, rp);
        const variants = [resolve(rp)];
        if (existsSync(variants[0]!)) {
          try {
            variants.push(realpathSync(variants[0]!));
          } catch {
            /* ignore */
          }
        }
        const wasPreExisting = variants.some((v) => batchExisted.has(v));
        const alreadyCreated = variants.some((v) => createdByRestore.has(v));
        if (!alreadyCreated) {
          for (const v of variants) {
            if (wasPreExisting) preExisting.add(v);
            else createdByRestore.add(v);
          }
        }
      }
    }

    const matchesSet = (sourceFile: string | undefined, set: ReadonlySet<string>) => {
      if (!sourceFile) return false;
      if (set.has(resolve(sourceFile))) return true;
      if (existsSync(sourceFile)) {
        try {
          return set.has(realpathSync(sourceFile));
        } catch {
          return false;
        }
      }
      return false;
    };

    // Scan with skipPricing: true so cached scan-cache costs & direct tool costs
    // stay intact without repricing existing history at today's rates.
    const allRaw = await scanRawRecords(
      { ...this.ctx(), skipPricing: true },
      undefined,
      "history",
      warnings
    );

    const todayKey = localDateKey(referenceTimestamp);
    const affectedDates = new Set<string>();
    for (const r of allRaw) {
      if (!matchesSet(r.sourceFile, restoredSet)) continue;
      const date = localDateKey(r.timestamp);
      if (date < todayKey) affectedDates.add(date);
    }
    if (affectedDates.size === 0) return;

    if (!this.skipPricing) {
      try {
        await this.pricing.init();
      } catch {
        /* enrichCosts warns cleanly below if pricing is unavailable */
      }
    }

    for (const date of [...affectedDates].sort()) {
      let existing: DailyAggregate | null = null;
      try {
        existing = readDayFile(this.homeDir, date);
      } catch {
        continue; // never overwrite a quarantined day file
      }

      const retainedRates = existing?.prices ?? readRateSnapshot(this.homeDir, date);
      const dateBounds = localDayBounds(date);
      const diskForDate = allRaw
        .filter((r) =>
          dateBounds
            ? r.timestamp >= dateBounds[0] && r.timestamp < dateBounds[1]
            : localDateKey(r.timestamp) === date
        )
        .map((r) => ({ ...r, ...(r.usage ? { usage: { ...r.usage } } : {}) }));

      if (!this.skipPricing && diskForDate.length > 0) {
        await enrichCosts(
          diskForDate,
          this.pricing,
          "history",
          warnings,
          undefined,
          (r) => retainedRates?.[r.model]?.card
        );
      } else if (this.skipPricing) {
        markPricingSkipped(diskForDate);
      }

      const [fromDisk] = aggregateRecordsByDay(diskForDate);
      if (!fromDisk) continue;

      const hasAgedOutProvider =
        existing !== null &&
        Object.keys(existing.providers).some((provider) => !fromDisk.providers[provider]);

      if (!hasAgedOutProvider) {
        if (!this.skipPricing) {
          try {
            await attachDayPrices(fromDisk, this.pricing, retainedRates);
          } catch {
            if (existing?.prices) fromDisk.prices = existing.prices;
          }
        }
        rememberReceipts(fromDisk, keysByDay(diskForDate).get(date) ?? new Map());
        changeDay(this.homeDir, date, existing, fromDisk);
        this.aggregates.set(date, fromDisk);
      } else if (existing) {
        const newlyAdded = diskForDate.filter(
          (r) =>
            matchesSet(r.sourceFile, restoredSet) &&
            (matchesSet(r.sourceFile, createdByRestore) || !matchesSet(r.sourceFile, preExisting))
        );
        const [deltaNew] = aggregateRecordsByDay(newlyAdded);
        if (!deltaNew) continue;
        if (!this.skipPricing) {
          try {
            await attachDayPrices(deltaNew, this.pricing, existing.prices);
          } catch {
            /* best effort */
          }
        }
        const merged = mergeDailyAggregate(existing, deltaNew);
        rememberReceipts(merged, keysByDay(newlyAdded).get(date) ?? new Map());
        changeDay(this.homeDir, date, existing, merged, { additive: true });
        this.aggregates.set(date, merged);
      }
    }
  }

  /**
   * Deep rescan, bounded. Re-derives the last `windowDays` sealed days from raw
   * and overwrites just those relay files — backfilling pace's costByHour and
   * correcting any recently mis-sealed day — WITHOUT the full-history parse that
   * can exhaust memory. Older days (which pace never reads) are left as-is.
   * Streaming + windowed, so peak memory stays bounded. Today is untouched.
   */
  rebuildRecentDays(windowDays: number, now: number = Date.now(), force = false): Promise<void> {
    return this.runSerialized(async () => {
      const warnings: ScanWarning[] = [];
      const relay = await rebuildRecentWindow(this.ctx(), now, warnings, windowDays, force);
      this.aggregates = relay.aggregates;
      const remaining = inspectRelayGap(this.homeDir, now, { aggregates: this.aggregates });
      this.pendingRelayGap = remaining;
      this.scanMeta = {
        ...this.scanMeta,
        stableThrough: this.computeStableThrough(now, remaining),
        lastScanAt: Date.now(),
        // The rebuild emits history AND provider warnings — replace both kinds
        // rather than stacking a fresh copy per rescan.
        warnings: [
          ...this.scanMeta.warnings.filter((w) => w.scope !== "history" && w.scope !== "provider"),
          ...warnings,
        ],
      };
    });
  }

  /**
   * After a day seals: which files changed that day, look like they carry
   * usage, and fed no record? `readFiles` are the sourceFiles of the records
   * the daemon already holds, so this re-parses nothing. The report is kept
   * on disk and summarized as a history warning.
   */
  private async checkSealedDayCoverage(
    date: string,
    readFiles: string[],
    records: TokenRecord[]
  ): Promise<void> {
    try {
      const report = await findUnreadFiles({
        homeDir: this.homeDir,
        date,
        readFiles,
        records,
        parsers: this.parsers,
        budgetMs: 10_000,
      });
      await writeCoverageReport(this.homeDir, report);
      this.noteCoverage(report);
    } catch {
      /* best-effort: never let the check disturb the daemon */
    }
  }

  private noteCoverage(report: CoverageReport): void {
    const message = summarizeCoverage(report, this.homeDir);
    const prefix = `${report.date} may be missing usage`;
    this.scanMeta = {
      ...this.scanMeta,
      warnings: [
        ...this.scanMeta.warnings.filter((w) => !w.message.startsWith(prefix)),
        ...(message ? [{ scope: "history" as const, message }] : []),
      ],
    };
  }

  /**
   * Coverage check for any day, without the daemon: parse every file changed
   * since that day began (pricing skipped, nothing sealed or written to the
   * relay), then look for usage files no record came from. What
   * `tokmeter coverage` runs.
   */
  async checkCoverage(date: string): Promise<CoverageReport> {
    const warnings: ScanWarning[] = [];
    const since = startOfLocalDay(new Date(`${date}T12:00:00`).getTime());
    const records = await scanRawRecords(
      { ...this.ctx(), skipPricing: true },
      undefined,
      "history",
      warnings,
      since
    );
    const report = await findUnreadFiles({
      homeDir: this.homeDir,
      date,
      readFiles: records.map((r) => r.sourceFile ?? ""),
      records,
      parsers: this.parsers,
      budgetMs: 60_000,
    });
    await writeCoverageReport(this.homeDir, report);
    return report;
  }

  /**
   * Surgical backfill of ONE provider over the last `windowDays` sealed days.
   * Adds only that provider's slice to each day, leaving every other provider
   * untouched — the safe way to pick up a newly added parser or a freshly
   * registered custom source on a machine where a full deep rescan would shrink
   * days whose other providers' raw has aged out. Today is never touched.
   */
  backfillProvider(
    providerId: ProviderId,
    windowDays: number,
    now: number = Date.now()
  ): Promise<void> {
    return this.runSerialized(async () => {
      const warnings: ScanWarning[] = [];
      const relay = await backfillProviderIntoRelay(
        this.ctx(),
        providerId,
        now,
        warnings,
        windowDays
      );
      this.aggregates = relay.aggregates;
      this.scanMeta = {
        ...this.scanMeta,
        lastScanAt: Date.now(),
        warnings: [
          ...this.scanMeta.warnings.filter((w) => w.scope !== "history" && w.scope !== "provider"),
          ...warnings,
        ],
      };
    });
  }

  getTodayAggregate(todayDate?: string): DailyAggregate | null {
    if (!this.todayAccumulator) return null;
    if (todayDate !== undefined && this.todayAccumulator.date !== todayDate) return null;
    return this.todayAccumulator.toAggregate();
  }

  /** Rolling 14-day window; lifetime callers should use the aggregate getters. */
  getRecords(): TokenRecord[] {
    return this.recentRecords;
  }

  /**
   * Unbounded raw scan of the ENTIRE corpus (all providers, all time), each
   * record carrying its `sourceFile`. This is the RAM-heavy full-corpus path
   * the relay exists to avoid on hot reads — use it ONLY for operations that
   * genuinely need per-record file identity across all history (cleanup), never
   * for the poll loop. `scan()`/`getRecords()` return only the rolling 14-day
   * window, so a caller that used them for cleanup silently ignored everything
   * older than 14 days (and under-detected partial-file collateral). No relay
   * mutation — read-only.
   */
  async scanLifetimeRaw(providers?: ProviderId[]): Promise<TokenRecord[]> {
    const ref = Date.now();
    const warnings: ScanWarning[] = [];
    const history = await scanHistoricalRecords(this.ctx(), providers, ref, warnings);
    const today = await scanTodayRecords(this.ctx(), providers, ref, warnings);
    if (this.skipPricing) markPricingSkipped([...history, ...today]);
    return [...history, ...today];
  }

  getScanMeta(): ScanMeta {
    return { ...this.scanMeta, warnings: [...this.scanMeta.warnings] };
  }

  getAllProjects(options?: { today?: boolean; todayDate?: string }): ProjectSummary[] {
    const todayAcc =
      options?.today &&
      options.todayDate !== undefined &&
      this.todayAccumulator?.date !== options.todayDate
        ? null
        : this.todayAccumulator;
    return computeAllProjectsFromState(
      options?.today ? new Map() : this.aggregates,
      todayAcc,
      this.getAliases()
    );
  }

  getRawProjectNames(): string[] {
    return computeRawProjectNamesFromState(this.aggregates, this.todayAccumulator);
  }

  getProjectSummary(projectName: string): ProjectSummary | undefined {
    return computeProjectSummaryFromState(
      this.aggregates,
      this.todayAccumulator,
      this.getAliases(),
      projectName
    );
  }

  getModelCosts(options?: {
    project?: string;
    since?: string;
    until?: string;
    today?: boolean;
    todayDate?: string;
    providers?: ProviderId[];
  }): ModelSummary[] {
    return computeModelCostsFromState(
      this.aggregates,
      this.todayAccumulator,
      options ?? {},
      this.getAliases()
    );
  }

  getProviderBreakdown() {
    return computeProviderBreakdownFromState(this.aggregates, this.todayAccumulator);
  }

  /**
   * The rate card for each model with usage today ("today") or ever ("all"):
   * list $/M per bucket as billing uses it, the pricing tier that resolved
   * it, and the effective $/M actually paid.
   */
  async getModelRates(scope: "today" | "all" = "today"): Promise<ModelRatesResponse> {
    const models = scope === "all" ? this.getModelCosts() : this.getModelCosts({ today: true });
    return this.getModelRatesFor(models, scope);
  }

  /**
   * Rate cards for an explicit model list (used by scoped views like MCP advisor).
   */
  async getModelRatesFor(
    models: ModelSummary[],
    scope: "today" | "all" = "all",
    now: number = Date.now()
  ): Promise<ModelRatesResponse> {
    if (!this.skipPricing) await this.pricing.init();
    return computeModelRates(this.pricing, models, scope, now);
  }

  /**
   * Calculate USD cost for a synthetic token breakdown via core's PricingService.
   */
  async calculateModelCost(
    modelId: string,
    inputTokens: number,
    outputTokens: number,
    cacheReadTokens = 0,
    cacheWriteTokens = 0,
    reasoningTokens = 0,
    cacheWrite1hTokens = 0,
    timestampMs?: number
  ): Promise<number> {
    if (!this.skipPricing) await this.pricing.init();
    return this.pricing.calculateCost(
      modelId,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      cacheWrite1hTokens,
      timestampMs
    );
  }

  /** Supply records for the whole scope to apply per-request context tiers. */
  async projectModelCosts(
    models: readonly Pick<ModelSummary, "model" | "provider">[],
    totals: CrossToolComparison["todayTokens"],
    records?: readonly TokenRecord[]
  ): Promise<CrossToolComparison["projections"]> {
    if (!this.skipPricing) await this.pricing.init();
    return projectModelCosts(this.pricing, models, totals, () => records);
  }

  async getCrossToolComparison(todayDate?: string): Promise<CrossToolComparison> {
    if (!this.skipPricing) await this.pricing.init();
    const top = this.getModelCosts().slice(0, 6);
    return computeCrossToolComparison(
      this.pricing,
      this.getTodayAggregate(todayDate),
      top,
      this.recentRecords
    );
  }

  getDailyBreakdown(options?: {
    since?: string;
    until?: string;
    project?: string;
    providers?: ProviderId[];
  }): DailyEntry[] {
    return computeDailyBreakdownFromState(
      this.aggregates,
      this.todayAccumulator,
      options,
      this.getAliases()
    );
  }

  getHubActivity(scope: HubActivityScope): HubActivity {
    const aliases = this.getAliases();
    if (scope.since !== undefined || scope.until !== undefined) {
      createSummaryQuery({ since: scope.since, until: scope.until }, aliases);
    }
    const since = scope.date ?? scope.since;
    const until = scope.date ?? scope.until;
    // Keep date validation consistent with other aggregate reads.
    createSummaryQuery({ since, until }, aliases);
    return computeHubActivity(iterateAllDays(this.aggregates, this.todayAccumulator), aliases, {
      ...scope,
      since,
      until,
    });
  }

  /**
   * Overall stats. Two call shapes:
   *   - `getStats({ providers })` — aggregate path, optionally provider-filtered
   *   - `getStats(records[])` — legacy records-walking path, kept for callers
   *      that already have a filtered array in hand (parity-tested).
   */
  getStats(arg?: TokenRecord[] | { providers?: ProviderId[] }): TokmeterStats {
    const aliases = this.getAliases();
    if (Array.isArray(arg)) return computeStatsFromRecords(arg, aliases);
    return computeStatsFromState(this.aggregates, this.todayAccumulator, aliases, {
      providers: arg?.providers,
    });
  }

  getBlockElapsedPct(now: number = Date.now()): number | undefined {
    return activeBillingBlock(this.recentRecords, now)?.elapsedPct;
  }

  getActiveBillingBlockStart(now: number = Date.now()): number | null {
    return activeBillingBlock(this.recentRecords, now)?.blockStart ?? null;
  }

  getStatuslineSignals(now: number = Date.now()): Pick<StatbarSignals, "pace" | "subagentToday"> {
    const { pace, subagentToday } = computeStatuslineSignals(
      this.recentRecords,
      now,
      this.getDailyAggregates()
    );
    return { pace, subagentToday };
  }

  /**
   * Compute strictly attested agent/subagent mission attribution over the
   * reconciled in-memory recent records.
   *
   * Note on `scope: "recent"` cold-start behavior: `recentRecords` starts with
   * today's records on daemon cold start and accumulates yesterday's tail
   * forward (no synthetic floor padding), whereas `scope: "today"` (default)
   * filters strictly to the local calendar day of `now`.
   */
  getAgentMission(opts?: { scope?: "today" | "recent"; now?: number }): AgentMissionPayload {
    const reconciled = reconcileResponseRecords(this.recentRecords);
    return computeAgentMission(reconciled, {
      ...opts,
      aliases: this.getAliases(),
    });
  }

  getStatbarSignals(now: number = Date.now()): StatbarSignals {
    // Pace reads its baseline from the sealed relay curves (getDailyAggregates),
    // not from raw history — so recentRecords only needs to carry TODAY.
    //
    // The raw-record-backed signals (burnRate 60m, billingWindow ~10h,
    // cross-midnight contextPressure) read recentRecords. A long-running daemon
    // accumulates yesterday's tail forward (see scan()/refreshToday), so these
    // are exact in normal operation. The only degraded case is a FRESH cold
    // start in the first hours after midnight (recentRecords is today-only): a
    // just-past-midnight billing block or burn window may under-report until
    // the window fills. This is a deliberate trade — seeding a raw recent scan
    // on cold start would reintroduce the multi-day parse that melts the daemon.
    return computeStatbarSignals(
      this.recentRecords,
      now,
      this.getDailyAggregates(),
      this.getAliases()
    );
  }

  /**
   * Query saved daily aggregates without rescanning or changing instance state.
   * Report dates are inclusive local calendar days; week is today plus six days.
   * Returned records are only the available recent raw evidence, not history.
   */
  getSummary(options: ScanOptions = {}): TokmeterSummary {
    const aliases = this.getAliases();
    const query = createSummaryQuery(options, aliases);
    if (query.narrowed) {
      const today = this.getTodayAggregate();
      const days = query.selectDays([
        ...this.getDailyAggregates().filter((day) => day.date !== today?.date),
        ...(today ? [today] : []),
      ]);
      const meta = this.getScanMeta();
      const extraWarnings: ScanWarning[] = [];
      if (query.narrowedBuckets) {
        extraWarnings.push({
          scope: "history",
          message:
            "Filtered totals use saved project/provider buckets. First/last timestamps retain project-day bounds; scan metadata describes the full refresh.",
        });
      }
      if (query.skippedLegacyDays.length > 0) {
        const sample = query.skippedLegacyDays.slice(0, 3).join(", ");
        const suffix = query.skippedLegacyDays.length > 3 ? ", ..." : "";
        extraWarnings.push({
          scope: "history",
          message: `${query.skippedLegacyDays.length} legacy sealed day(s) (${sample}${suffix}) lacked per-model buckets and were omitted from the filtered summary.`,
        });
      }
      return {
        records: this.recentRecords.filter(query.matchesRecord),
        projects: computeAllProjectsFromState(days, null, aliases),
        models: computeModelCostsFromState(days, null, {}),
        daily: computeDailyBreakdownFromState(days, null),
        stats: computeStatsFromState(days, null, aliases),
        meta:
          extraWarnings.length > 0
            ? {
                ...meta,
                warnings: [...meta.warnings, ...extraWarnings],
              }
            : meta,
        // Live signals have rolling/intraday scopes that daily buckets cannot reconstruct.
      };
    }
    const signals = this.getStatbarSignals();
    return {
      records: this.recentRecords,
      projects: this.getAllProjects(),
      models: this.getModelCosts(),
      daily: this.getDailyBreakdown(),
      stats: this.getStats(),
      meta: this.getScanMeta(),
      signals,
      // Top level too, so every summary server (daemon, Vite dev/preview,
      // ensure-summary) carries it without each attaching its own copy.
      timeOfDay: signals.timeOfDay,
    };
  }

  toJSON(): TokmeterSummary {
    return this.getSummary();
  }
}
