/**
 * Daemon HTTP REST API, bearer-token auth, warm TokmeterCore lifecycle, and test server factory.
 */

import { readdirSync, statSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import {
  getReaderMetrics,
  loadConfig,
  localDateKey,
  pollAntigravityLiveStatus,
  type QuotaWindow,
  type RelayCatchupProgress,
  readCoverageReports,
  refreshKoshaRegistry,
  relayIssues,
  TokmeterCore,
  type TokmeterSummary,
} from "@sriinnu/tokmeter";
import { API_HEADER, apiVersionHeaders, LEGACY_API_HEADER } from "./compat-names.js";
import { applyStatsFloor, applyTodayFloor, computeTodayTotals } from "./floors.js";
import { checkAuth, isAllowedHttpHost, isValidAuthHeader } from "./http-auth.js";
import { DAEMON_HOST, DAEMON_PORT, DAEMON_TOKEN_FILE, type DaemonEventKind } from "./protocol.js";
import { RefreshCoordinator } from "./refresh-coordinator.js";
import {
  appendSummaryWarnings,
  executeScopedRoute,
  parseAgentsScopeQuery,
  parseBoolParam,
  parseDaemonScopeQuery,
  SUMMARY_SOURCE_HEADER,
  toErrorMessage,
} from "./scoped-routes.js";
import type { Session, SessionManager } from "./session.js";
import {
  type BarSnapshotResponse,
  buildBarSnapshot,
  buildStatuslineContext,
  getCachedQuota,
  readAnomaliesPayload,
  readAntigravityLivePayload,
  readCronStatusPayload,
  readDailyFloored,
  readHealthPayload,
  readPricingStatusPayload,
  readSessionsPayload,
  type StatuslineContextResponse,
  sessionLedgerForTranscript,
} from "./snapshots.js";

function setCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin ?? "";
  const isLocalhost = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);
  res.setHeader("Access-Control-Allow-Origin", isLocalhost ? origin : "http://localhost");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader(
    "Access-Control-Expose-Headers",
    `${API_HEADER}, ${LEGACY_API_HEADER}, ${SUMMARY_SOURCE_HEADER}, X-Tokmeter-Computed-At, X-Tokmeter-Refreshing, X-Tokmeter-Refresh-Failed`
  );
}

export interface DailyFreshnessHeaderOptions {
  computedAt: number;
  refreshing: boolean;
  refreshFailed: boolean;
}

export function setDailyFreshnessHeaders(
  res: ServerResponse,
  opts: DailyFreshnessHeaderOptions
): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Tokmeter-Computed-At", String(opts.computedAt));
  res.setHeader("X-Tokmeter-Refreshing", String(opts.refreshing));
  res.setHeader("X-Tokmeter-Refresh-Failed", String(opts.refreshFailed));
}

export interface TestDailyHeaderOptions {
  computedAt?: number | (() => number);
  refreshing?: boolean | (() => boolean);
  refreshFailed?: boolean | (() => boolean);
}

function resolveTestDailyHeaders(opts?: TestDailyHeaderOptions): DailyFreshnessHeaderOptions {
  const computedAt = typeof opts?.computedAt === "function" ? opts.computedAt() : opts?.computedAt;
  const refreshing = typeof opts?.refreshing === "function" ? opts.refreshing() : opts?.refreshing;
  const refreshFailed =
    typeof opts?.refreshFailed === "function" ? opts.refreshFailed() : opts?.refreshFailed;
  return {
    computedAt: computedAt ?? Date.now(),
    refreshing: refreshing ?? false,
    refreshFailed: refreshFailed ?? false,
  };
}

export const HTTP_PORT = DAEMON_PORT + 1;
const API_VERSION = 1;
const TODAY_REFRESH_TTL = 12_000;
const REFRESH_FAILURE_BACKOFF_MS = 15_000;
const DEEP_RESCAN_WINDOW_DAYS = 30;
const BILLING_WINDOW_MS = 5 * 60 * 60 * 1000;
const BAR_SNAPSHOT_CACHE_TTL_MS = 5_000;

export interface HttpCoreEntry {
  core: TokmeterCore;
  ts: number;
  lastScanDurationMs: number;
  hydratedOnly: boolean;
  // The core mutates in place during a rescan. Publish a detached daily
  // snapshot only after success, never half a scan or a disk-only warmup.
  daily?: ReturnType<typeof readDailyFloored>;
  quickStats?: { date: string; stats: ReturnType<TokmeterCore["getStats"]> };
  activeBlockStart?: number | null;
  barSnapshotCache?: {
    date: string;
    at: number;
    promise: Promise<BarSnapshotResponse>;
  };
  statuslineSignals?: {
    paceMultiple: number | null;
    subagentToday: StatuslineContextResponse["subagentToday"];
    unpricedModelsCount: number;
    dailyCostThreshold: number | null;
  };
}

export type DaemonEventListener = (
  event: DaemonEventKind,
  computedAt: number,
  localDate: string
) => void;

let httpServer: ReturnType<typeof createHttpServer> | null = null;
let _httpCore: HttpCoreEntry | null = null;
let _activeCore: TokmeterCore | null = null;
let _httpCoreReady = false;
let _hasCompletedLiveScan = false;
let _rescanInFlight = false;
let _catchupInFlight = false;
let _catchupGeneration = 0;
let _catchupProgress: RelayCatchupProgress | null = null;
let _onCoreEvent: DaemonEventListener | null = null;
let _lastCompletedLocalDate: string | null = null;
let _lastRefreshFailure: { at: number; message: string } | null = null;
let _apiEpoch = 0;
let _closing = false;
const _activeBackgroundTasks = new Set<Promise<unknown>>();

function trackBackgroundTask<T>(promise: Promise<T>): Promise<T> {
  _activeBackgroundTasks.add(promise);
  const cleanup = () => {
    _activeBackgroundTasks.delete(promise);
  };
  promise.then(cleanup, cleanup);
  return promise;
}

function emitCoreEvent(event: DaemonEventKind, computedAt: number): void {
  _onCoreEvent?.(event, computedAt, localDateKey(computedAt));
}

function computeHydratedTimestamp(homeDir: string): number {
  const todayFile = join(homeDir, ".cache", "tokmeter", "today", `${localDateKey()}.json`);
  try {
    const mtime = statSync(todayFile).mtimeMs;
    if (Number.isFinite(mtime) && mtime > 0) return mtime;
  } catch {
    /* ignore */
  }
  const aggDir = join(homeDir, ".cache", "tokmeter", "aggregates");
  try {
    let newest = 0;
    for (const entry of readdirSync(aggDir)) {
      if (!entry.endsWith(".json")) continue;
      try {
        const mtime = statSync(join(aggDir, entry)).mtimeMs;
        if (Number.isFinite(mtime) && mtime > newest) newest = mtime;
      } catch {
        /* ignore */
      }
    }
    if (newest > 0) return newest;
  } catch {
    /* ignore */
  }
  return Date.now();
}

function isCoreStale(entry: HttpCoreEntry, now = Date.now()): boolean {
  if (entry.hydratedOnly) return true;
  if (localDateKey(entry.ts) !== localDateKey(now)) return true;
  return now - entry.ts >= TODAY_REFRESH_TTL;
}

function safeComputedAt(): number {
  return _httpCore && _httpCore.ts > 0 ? _httpCore.ts : Date.now();
}

function isLiveScanned(): boolean {
  return Boolean(_httpCore && !_httpCore.hydratedOnly);
}

function isRefreshing(): boolean {
  return coreRefresh.busy || _rescanInFlight;
}

const loopDelay = monitorEventLoopDelay({ resolution: 20 });
type Readers = ReturnType<typeof getReaderMetrics>;
let lastReaders: { kind: "full" | "today"; providers: Readers } | null = null;
function delta(before: Readers, after: Readers) {
  for (const [provider, values] of Object.entries(after)) {
    for (const k of Object.keys(values) as (keyof typeof values)[])
      values[k] -= before[provider]?.[k] ?? 0;
  }
  return after;
}
function freshness() {
  return {
    liveScanned: isLiveScanned(),
    snapshotAgeMs: _httpCore ? Math.max(0, Date.now() - _httpCore.ts) : null,
    lastSuccessfulLiveScanAt: isLiveScanned() ? _httpCore?.ts : null,
    lastRefreshFailed: !!_lastRefreshFailure,
  };
}
function computeCachedStatuslineSignals(core: TokmeterCore): HttpCoreEntry["statuslineSignals"] {
  try {
    const sig =
      typeof core.getStatuslineSignals === "function" ? core.getStatuslineSignals() : null;
    const unpricedModelsCount =
      typeof core.getScanMeta === "function" ? core.getScanMeta().unpricedModels.length : 0;
    const dailyCostThreshold = loadConfig(core.getHomeDir?.() ?? homedir()).alerts
      .dailyCostThreshold;
    return {
      paceMultiple: sig?.pace?.multiple ?? null,
      subagentToday: sig?.subagentToday
        ? {
            cost: sig.subagentToday.cost,
            tokens: sig.subagentToday.tokens ?? 0,
            share: sig.subagentToday.share,
            ...(sig.subagentToday.shareBasis ? { shareBasis: sig.subagentToday.shareBasis } : {}),
            records: sig.subagentToday.records,
          }
        : { cost: 0, tokens: 0, share: 0, records: 0 },
      unpricedModelsCount,
      dailyCostThreshold,
    };
  } catch {
    return undefined;
  }
}

const coreRefresh = new RefreshCoordinator<TokmeterCore>((full) => {
  const epoch = _apiEpoch;
  if (_closing) {
    return Promise.reject(new Error("Daemon shutting down"));
  }
  const runPromise = (async () => {
    const kind = full || !_httpCore ? "full" : "today";
    const before = getReaderMetrics();
    const wasLiveScanned = _hasCompletedLiveScan;
    const startedAt = Date.now();
    try {
      let core: TokmeterCore;
      if (_httpCore) {
        _activeCore = _httpCore.core;
        if (full) await _httpCore.core.scan({ deferLargeRelayGap: true });
        else await _httpCore.core.refreshToday();
        core = _httpCore.core;
      } else {
        core = new TokmeterCore();
        _activeCore = core;
        await core.scan({ deferLargeRelayGap: true });
      }
      if (_closing || epoch !== _apiEpoch) {
        return core;
      }
      lastReaders = { kind, providers: delta(before, getReaderMetrics()) };
      const finishedAt = Date.now();
      const todayKey = localDateKey(finishedAt);
      const cachedStatuslineSignals = computeCachedStatuslineSignals(core);
      const quickStats =
        typeof core.getStats === "function"
          ? { date: todayKey, stats: applyStatsFloor(core.getStats()) }
          : undefined;
      const activeBlockStart =
        typeof core.getActiveBillingBlockStart === "function"
          ? core.getActiveBillingBlockStart(finishedAt)
          : undefined;
      _httpCore = {
        core,
        ts: finishedAt,
        lastScanDurationMs: finishedAt - startedAt,
        hydratedOnly: false,
        daily: readDailyFloored(core, true),
        ...(quickStats ? { quickStats } : {}),
        activeBlockStart,
        ...(cachedStatuslineSignals ? { statuslineSignals: cachedStatuslineSignals } : {}),
      };
      _httpCoreReady = true;
      _hasCompletedLiveScan = true;
      _lastRefreshFailure = null;
      if (!wasLiveScanned) {
        emitCoreEvent("core_warmed", finishedAt);
      } else if (_lastCompletedLocalDate && _lastCompletedLocalDate !== todayKey) {
        emitCoreEvent("day_rolled_over", finishedAt);
      } else {
        emitCoreEvent("refresh_completed", finishedAt);
      }
      _lastCompletedLocalDate = todayKey;
      const pendingGap =
        typeof core.getPendingRelayGap === "function" ? core.getPendingRelayGap() : null;
      if (
        kind === "full" &&
        pendingGap &&
        !_catchupInFlight &&
        typeof core.catchUpRelayGap === "function"
      ) {
        startBackgroundCatchup(core, pendingGap, epoch);
      }
      return core;
    } catch (err) {
      if (!_closing && epoch === _apiEpoch) {
        _lastRefreshFailure = { at: Date.now(), message: toErrorMessage(err) };
      }
      throw err;
    }
  })();
  return trackBackgroundTask(runPromise);
});

function startBackgroundCatchup(
  core: TokmeterCore,
  gap: { missingDaysCount: number; gapStart: string; yesterday: string },
  epoch: number
): void {
  const gen = ++_catchupGeneration;
  _catchupInFlight = true;
  _catchupProgress = {
    active: true,
    sealed: 0,
    total: gap.missingDaysCount,
    gapStart: gap.gapStart,
    through: gap.yesterday,
  };
  void trackBackgroundTask(
    (async () => {
      try {
        await core.catchUpRelayGap({
          batchSize: 3,
          shouldAbort: () => _closing || epoch !== _apiEpoch || gen !== _catchupGeneration,
          onBatchSealed: (progress) => {
            if (_closing || epoch !== _apiEpoch || gen !== _catchupGeneration) return;
            _catchupProgress = progress;
            if (_httpCore && _httpCore.core === core) {
              _httpCore.daily = readDailyFloored(core, true);
              if (typeof core.getStats === "function") {
                _httpCore.quickStats = {
                  date: localDateKey(),
                  stats: applyStatsFloor(core.getStats()),
                };
              }
              _httpCore.statuslineSignals = computeCachedStatuslineSignals(core);
              _httpCore.barSnapshotCache = undefined;
            }
            emitCoreEvent("refresh_completed", Date.now());
          },
        });
      } catch (err) {
        if (!_closing && epoch === _apiEpoch && gen === _catchupGeneration) {
          console.error("Background relay catch-up failed:", toErrorMessage(err));
        }
      } finally {
        if (epoch === _apiEpoch && gen === _catchupGeneration) {
          _catchupInFlight = false;
          _catchupProgress = null;
          if (!_closing && _httpCore && _httpCore.core === core) {
            _httpCore.statuslineSignals = computeCachedStatuslineSignals(core);
            _httpCore.barSnapshotCache = undefined;
            emitCoreEvent("refresh_completed", Date.now());
          }
        }
      }
    })()
  );
}

async function ensureCoreFresh(forceFullRescan = false): Promise<TokmeterCore> {
  if (!forceFullRescan && !coreRefresh.busy && _httpCore && !isCoreStale(_httpCore)) {
    return _httpCore.core;
  }
  return coreRefresh.run(forceFullRescan);
}

async function getHttpCore(): Promise<TokmeterCore> {
  return ensureCoreFresh(false);
}

function backgroundRefreshFailed(err: unknown): void {
  if (_closing) return;
  console.error("Background today refresh failed:", toErrorMessage(err));
}

function refreshBackoffActive(now: number): boolean {
  return _lastRefreshFailure !== null && now - _lastRefreshFailure.at < REFRESH_FAILURE_BACKOFF_MS;
}

async function getHttpCoreNoWait(maxAgeMs = TODAY_REFRESH_TTL): Promise<TokmeterCore> {
  if (!_httpCore) return getHttpCore();
  const now = Date.now();
  if (refreshBackoffActive(now)) return _httpCore.core;
  const effectiveAge =
    _httpCore.hydratedOnly || localDateKey(_httpCore.ts) !== localDateKey(now)
      ? Number.POSITIVE_INFINITY
      : now - _httpCore.ts;
  return coreRefresh.serveStale(_httpCore.core, effectiveAge, maxAgeMs, backgroundRefreshFailed);
}

export function refreshSubscribedCore(intervalMs: number): void {
  if (
    _closing ||
    _rescanInFlight ||
    coreRefresh.busy ||
    (!_httpCore && refreshBackoffActive(Date.now()))
  )
    return;
  // Skip a recent HTTP refresh but leave headroom for scan time at the 10s minimum.
  void getHttpCoreNoWait(Math.min(TODAY_REFRESH_TTL, intervalMs / 2)).catch(
    backgroundRefreshFailed
  );
}

async function rescanHttpCore(): Promise<void> {
  await ensureCoreFresh(true);
}

export function warmHttpCore(): void {
  const epoch = _apiEpoch;
  if (_closing) return;
  let hydrated = false;
  if (!_httpCore && !coreRefresh.busy) {
    const core = new TokmeterCore();
    if (typeof core.hydrateFromDiskCache === "function" && core.hydrateFromDiskCache()) {
      const hydratedAt = computeHydratedTimestamp(core.getHomeDir?.() ?? homedir());
      const hydratedDate = localDateKey();
      const quickStats =
        typeof core.getStats === "function"
          ? { date: hydratedDate, stats: core.getStats() }
          : undefined;
      const activeBlockStart =
        typeof core.getActiveBillingBlockStart === "function"
          ? core.getActiveBillingBlockStart()
          : undefined;
      _httpCore = {
        core,
        ts: hydratedAt,
        lastScanDurationMs: 0,
        hydratedOnly: true,
        ...(quickStats ? { quickStats } : {}),
        activeBlockStart,
      };
      _httpCoreReady = true;
      hydrated = true;
      console.log("【♾️】 HTTP core hydrated from disk cache — warming live scan");
    }
  }
  void trackBackgroundTask(
    (async () => {
      try {
        if (hydrated) {
          await coreRefresh.run(true);
        } else {
          await getHttpCore();
        }
        if (_closing || epoch !== _apiEpoch) return;
        console.log("【♾️】 HTTP core warm — ready to serve");
      } catch (err) {
        if (_closing || epoch !== _apiEpoch) return;
        _lastRefreshFailure = { at: Date.now(), message: toErrorMessage(err) };
        console.error("HTTP core warmup failed:", err);
      }
    })()
  );
}

export function getWarmHttpCoreEntry(): HttpCoreEntry | null {
  return _httpCore;
}

export async function flushHttpCoreRecordCache(): Promise<void> {
  const core = _httpCore?.core ?? _activeCore;
  if (core && typeof core.flushRecordCacheAsync === "function") {
    await core.flushRecordCacheAsync();
  } else {
    core?.flushRecordCache?.();
  }
  try {
    const mod = await import("@sriinnu/tokmeter");
    if (typeof mod.flushRecordCacheWrites === "function") {
      await mod.flushRecordCacheWrites();
    }
  } catch {
    /* ignore when mocked without flushRecordCacheWrites */
  }
}

async function drainBackgroundTasks(timeoutMs = 1500): Promise<void> {
  if (_activeBackgroundTasks.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const drainAll = (async () => {
      while (_activeBackgroundTasks.size > 0) {
        await Promise.allSettled([..._activeBackgroundTasks]);
      }
    })();
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    });
    await Promise.race([drainAll, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function closeHttpApi(): Promise<void> {
  _closing = true;
  _apiEpoch += 1;
  loopDelay.disable();
  loopDelay.reset();
  lastReaders = null;
  _onCoreEvent = null;
  _lastCompletedLocalDate = null;
  _hasCompletedLiveScan = false;
  _lastRefreshFailure = null;
  _rescanInFlight = false;
  _catchupInFlight = false;
  _catchupGeneration = 0;
  _catchupProgress = null;
  const server = httpServer;
  httpServer = null;
  let serverClosePromise: Promise<void> | undefined;
  if (server) {
    server.closeAllConnections?.();
    const isListening = Boolean((server as { listening?: boolean }).listening);
    serverClosePromise = new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      server.close(finish);
      if (!isListening) finish();
    });
  }
  if (serverClosePromise) await serverClosePromise;
  await drainBackgroundTasks();
  await flushHttpCoreRecordCache();
  _httpCore = null;
  _activeCore = null;
  _httpCoreReady = false;
}

async function getHttpSummaryPayload(): Promise<{
  summary: TokmeterSummary;
  source: "live" | "cache";
}> {
  try {
    const canServeStale =
      _httpCore !== null &&
      (_httpCore.hydratedOnly || localDateKey(_httpCore.ts) === localDateKey());
    const core = canServeStale ? await getHttpCoreNoWait() : await getHttpCore();
    return {
      summary: core.getSummary(),
      source: _httpCore?.hydratedOnly ? "cache" : "live",
    };
  } catch (error) {
    const { loadSummaryCache } = await import("@sriinnu/tokmeter");
    const cached = loadSummaryCache(homedir());

    if (cached.summary) {
      return {
        summary: appendSummaryWarnings(
          cached.summary,
          [
            ...cached.warnings,
            {
              scope: "cache",
              message: "Live summary refresh failed — serving persisted cache.",
            },
          ],
          "snapshot-only"
        ),
        source: "cache",
      };
    }

    throw error;
  }
}

export function sanitizeLogField(value: string | undefined): string {
  const input = (value ?? "").slice(0, 512).replaceAll("\r", " ").replaceAll("\n", " ");
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? " " : input[i];
  }
  return out;
}

function json(res: ServerResponse, data: unknown): void {
  res.end(JSON.stringify(data));
}

export interface HttpApiHandlers {
  getSessionManager: () => SessionManager | null;
  onListening: () => void;
  onBindError: (err: Error & { code?: string }) => void;
  onCoreEvent?: DaemonEventListener;
  onSessionPush?: () => void;
}

export function startHttpApi(handlers: HttpApiHandlers): void {
  _closing = false;
  loopDelay.enable();
  _onCoreEvent = handlers.onCoreEvent ?? null;
  httpServer = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    setCorsHeaders(req, res);
    res.setHeader("Content-Type", "application/json");
    for (const [name, value] of apiVersionHeaders(API_VERSION)) res.setHeader(name, value);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");

    if (!isAllowedHttpHost(req.headers.host)) {
      res.writeHead(403);
      res.end(JSON.stringify({ error: "Forbidden host" }));
      return;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = req.url ?? "/";
    const pathname = url.split("?")[0];

    if (!(req.method === "GET" && pathname === "/api/ready") && !checkAuth(req)) {
      res.writeHead(401);
      json(res, { error: "Unauthorized" });
      return;
    }

    const sessionManager = handlers.getSessionManager();

    try {
      if (req.method === "GET") {
        if (pathname === "/api/ready") {
          json(res, {
            ready: _httpCoreReady,
            warming: coreRefresh.busy,
            apiVersion: API_VERSION,
            ...freshness(),
            ...(_catchupProgress ? { catchup: _catchupProgress } : {}),
          });
          return;
        }
        if (pathname === "/api/diagnostics") {
          const home = _httpCore?.core.getHomeDir?.() ?? homedir();
          const reports = await readCoverageReports(home, 7);
          json(res, {
            ready: _httpCoreReady,
            ...freshness(),
            ...(_catchupProgress ? { catchup: _catchupProgress } : {}),
            refresh: coreRefresh.diagnostics(),
            eventLoopDelayMs: loopDelay.count
              ? { p50: loopDelay.percentile(50) / 1e6, p95: loopDelay.percentile(95) / 1e6 }
              : null,
            readers: { cumulative: getReaderMetrics(), lastRefresh: lastReaders },
            relay: Object.fromEntries(
              [...relayIssues(home)].filter(([, issue]) => issue !== "empty")
            ),
            coverage: reports.map(({ date, partial, unread }) => ({
              date,
              partial,
              unread: unread.length,
            })),
          });
          return;
        }

        if (pathname === "/api/quick") {
          const liveContextFillPct = sessionManager?.getAggregated().maxContextFillPct;
          if (_httpCore) {
            const entry = _httpCore;
            const todayKey = localDateKey();
            let stats: ReturnType<TokmeterCore["getStats"]>;
            if (entry.quickStats && entry.quickStats.date === todayKey) {
              stats = entry.quickStats.stats;
            } else {
              const rawStats = entry.core.getStats();
              stats = isLiveScanned() ? applyStatsFloor(rawStats) : rawStats;
              entry.quickStats = { date: todayKey, stats };
            }
            let blockElapsedPct: number | undefined;
            if (typeof entry.activeBlockStart === "number") {
              const now = Date.now();
              const blockEnd = entry.activeBlockStart + BILLING_WINDOW_MS;
              if (now >= entry.activeBlockStart && blockEnd - now >= 1000) {
                blockElapsedPct = ((now - entry.activeBlockStart) / BILLING_WINDOW_MS) * 100;
              }
            } else if (entry.activeBlockStart === undefined) {
              blockElapsedPct = entry.core.getBlockElapsedPct();
            }
            json(res, { ready: true, stats, liveContextFillPct, blockElapsedPct });
          } else {
            void getHttpCore().catch(() => {});
            json(res, {
              ready: false,
              stats: {
                totalCost: 0,
                totalTokens: 0,
                activeDays: 0,
                projects: 0,
                longestStreak: 0,
              },
              liveContextFillPct,
            });
          }
          return;
        }

        if (pathname === "/api/summary") {
          const parsed = parseDaemonScopeQuery(url);
          if (parsed.error) {
            res.writeHead(400);
            json(res, { error: parsed.error });
            return;
          }
          if (parsed.hasScope) {
            const core = await getHttpCore();
            const scoped = executeScopedRoute(
              pathname,
              url,
              core,
              _httpCore?.lastScanDurationMs ?? 0
            );
            if (scoped) {
              if (scoped.headers) {
                for (const [k, v] of Object.entries(scoped.headers)) res.setHeader(k, v);
              }
              if (scoped.status === 200) {
                res.setHeader("X-Tokmeter-Refreshing", String(isRefreshing()));
              }
              if (scoped.status !== 200) res.writeHead(scoped.status);
              json(res, scoped.body);
              return;
            }
          }
          const { summary, source } = await getHttpSummaryPayload();
          res.setHeader(SUMMARY_SOURCE_HEADER, source);
          res.setHeader("X-Tokmeter-Refreshing", String(isRefreshing()));
          json(res, summary);
          return;
        }

        if (pathname === "/api/live") {
          json(res, { aggregated: sessionManager?.getAggregated() ?? null });
          return;
        }

        if (pathname === "/api/today") {
          const warm = await getHttpCoreNoWait();
          const totals = computeTodayTotals(warm);
          json(res, {
            ...(isLiveScanned() ? applyTodayFloor(totals) : totals),
            computedAt: safeComputedAt(),
          });
          return;
        }

        if (pathname === "/api/statusline-context") {
          const qi = url.indexOf("?");
          const params = qi >= 0 ? new URLSearchParams(url.slice(qi + 1)) : new URLSearchParams();
          const project = params.get("project")?.trim() || undefined;
          const agent = params.get("agent")?.trim() || undefined;
          const warm = await getHttpCoreNoWait();
          const baseToday = computeTodayTotals(warm);
          const todayFloored = isLiveScanned() ? applyTodayFloor(baseToday) : baseToday;
          const computedAt = safeComputedAt();
          json(
            res,
            await buildStatuslineContext(warm, {
              project,
              agent,
              sessions: sessionManager?.getLive() ?? [],
              computedAt,
              homeDir: warm.getHomeDir?.(),
              todayFloored,
              cachedSignals: _httpCore?.statuslineSignals,
            })
          );
          return;
        }

        // Plain history is a display read. The CLI asks for fresh=true,
        // and filtered queries always wait for an up-to-date scoped view.
        if (pathname === "/api/daily") {
          const fresh = parseBoolParam(new URL(url, "http://localhost").searchParams.get("fresh"));
          if (fresh === "invalid") {
            res.writeHead(400);
            json(res, { error: "fresh must be true or false." });
            return;
          }
          if (!parseDaemonScopeQuery(url).hasScope) {
            if (!fresh && _httpCore?.daily && localDateKey(_httpCore.ts) === localDateKey()) {
              await getHttpCoreNoWait();
            } else {
              await getHttpCore();
            }
            const snapshot = _httpCore;
            if (!snapshot?.daily) throw new Error("Daily history unavailable");
            setDailyFreshnessHeaders(res, {
              computedAt: snapshot.ts,
              refreshing: isRefreshing(),
              refreshFailed: !!_lastRefreshFailure,
            });
            json(res, snapshot.daily);
            return;
          }
        }

        if (pathname === "/api/agents") {
          const parsedAgents = parseAgentsScopeQuery(url);
          if (parsedAgents.error) {
            res.writeHead(400);
            json(res, { error: parsedAgents.error });
            return;
          }
          const canServeStale =
            _httpCore !== null &&
            (_httpCore.hydratedOnly || localDateKey(_httpCore.ts) === localDateKey());
          const core = canServeStale ? await getHttpCoreNoWait() : await getHttpCore();
          json(res, core.getAgentMission({ scope: parsedAgents.scope }));
          return;
        }

        if (pathname === "/api/bar-snapshot") {
          const warm = await getHttpCoreNoWait();
          const entry = _httpCore;
          const todayDate = localDateKey();
          const now = Date.now();
          let basePromise: Promise<BarSnapshotResponse>;
          if (
            entry?.barSnapshotCache &&
            entry.barSnapshotCache.date === todayDate &&
            now - entry.barSnapshotCache.at < BAR_SNAPSHOT_CACHE_TTL_MS
          ) {
            basePromise = entry.barSnapshotCache.promise;
          } else {
            const createdAt = now;
            const liveScanned = isLiveScanned();
            const computedAt = safeComputedAt();
            const p = buildBarSnapshot(warm, {
              applyFloor: liveScanned,
              homeDir: homedir(),
              computedAt,
              todayDate,
            });
            if (entry) {
              entry.barSnapshotCache = { date: todayDate, at: createdAt, promise: p };
              p.catch(() => {
                if (entry.barSnapshotCache?.promise === p) {
                  entry.barSnapshotCache = undefined;
                }
              });
            }
            basePromise = p;
          }
          const base = await basePromise;
          const hasRefreshFailure = !!_lastRefreshFailure;
          const partialErrors = base.partialErrors.filter((e) => e !== "refresh");
          if (hasRefreshFailure) partialErrors.push("refresh");
          const { catchup: _ignoredCatchup, ...baseRest } = base;
          json(res, {
            ...baseRest,
            partialErrors,
            refreshing: isRefreshing(),
            computedAt: safeComputedAt(),
            ...(_catchupProgress ? { catchup: _catchupProgress } : {}),
          });
          return;
        }

        if (pathname === "/api/quota") {
          json(res, { windows: await getCachedQuota(homedir()) });
          return;
        }

        if (pathname === "/api/hub-activity") {
          const warm = await getHttpCoreNoWait();
          const scoped = executeScopedRoute(
            pathname,
            url,
            warm,
            _httpCore?.lastScanDurationMs ?? 0
          );
          if (scoped) {
            if (scoped.headers) {
              for (const [k, v] of Object.entries(scoped.headers)) res.setHeader(k, v);
            }
            if (scoped.status !== 200) res.writeHead(scoped.status);
            json(res, scoped.body);
            return;
          }
        }

        const core = await getHttpCore();
        const scoped = executeScopedRoute(pathname, url, core, _httpCore?.lastScanDurationMs ?? 0);
        if (scoped) {
          if (scoped.headers) {
            for (const [k, v] of Object.entries(scoped.headers)) res.setHeader(k, v);
          }
          if (pathname === "/api/daily" && scoped.status === 200) {
            setDailyFreshnessHeaders(res, {
              computedAt: safeComputedAt(),
              refreshing: isRefreshing(),
              refreshFailed: !!_lastRefreshFailure,
            });
          }
          if (scoped.status !== 200) res.writeHead(scoped.status);
          json(res, scoped.body);
          return;
        }

        if (pathname === "/api/projects") {
          json(res, core.getAllProjects());
        } else if (pathname === "/api/sessions") {
          const today = new URL(url, "http://localhost").searchParams.get("today") === "true";
          json(res, readSessionsPayload(core, today, today ? localDateKey() : undefined));
        } else if (pathname.startsWith("/api/projects/")) {
          let name: string;
          try {
            name = decodeURIComponent(pathname.slice("/api/projects/".length));
          } catch {
            res.writeHead(400);
            json(res, { error: "Invalid project name encoding" });
            return;
          }
          const projectSummary = core.getProjectSummary(name);
          if (!projectSummary) {
            res.writeHead(404);
            json(res, { error: "Not found" });
            return;
          }
          json(res, projectSummary);
        } else if (pathname === "/api/stats") {
          json(res, applyStatsFloor(core.getStats()));
        } else if (pathname === "/api/statbar-signals") {
          json(res, core.getStatbarSignals());
        } else if (pathname === "/api/session-ledger") {
          const transcript = new URL(url, "http://localhost").searchParams.get("transcript") ?? "";
          const ledger = _httpCore
            ? sessionLedgerForTranscript(transcript, _httpCore.core.getHomeDir?.())
            : null;
          if (!ledger) {
            res.writeHead(404);
            json(res, { error: "Not found" });
            return;
          }
          json(res, ledger);
        } else if (pathname === "/api/models") {
          json(res, core.getModelCosts());
        } else if (pathname === "/api/health") {
          json(res, readHealthPayload(core));
        } else if (pathname === "/api/today-models") {
          json(res, core.getModelCosts({ today: true, todayDate: localDateKey() }));
        } else if (pathname === "/api/rates") {
          const scope =
            new URL(url, "http://localhost").searchParams.get("scope") === "all" ? "all" : "today";
          json(res, await core.getModelRates(scope));
        } else if (pathname === "/api/cross-tool") {
          json(res, await core.getCrossToolComparison(localDateKey()));
        } else if (pathname === "/api/pricing-status") {
          json(res, readPricingStatusPayload(homedir()));
        } else if (pathname === "/api/anomalies") {
          json(res, readAnomaliesPayload(homedir()));
        } else if (pathname === "/api/coverage") {
          const { readCoverageReports } = await import("@sriinnu/tokmeter");
          json(res, { reports: await readCoverageReports(homedir(), 7) });
        } else if (pathname === "/api/cron-status") {
          json(res, readCronStatusPayload(homedir()));
        } else if (pathname === "/api/providers") {
          json(res, core.getProviderBreakdown());
        } else if (pathname === "/api/antigravity-live") {
          json(res, await readAntigravityLivePayload());
        } else if (pathname === "/api/backups") {
          const { CleanupService } = await import("@sriinnu/tokmeter");
          const service = new CleanupService(core);
          json(res, service.listBackups());
        } else if (pathname === "/api/themes") {
          const { listThemes } = await import("@sriinnu/tokmeter");
          json(res, listThemes());
        } else {
          res.writeHead(404);
          json(res, {
            error: "Not found",
            endpoints: [
              "/api/ready",
              "/api/quick",
              "/api/today",
              "/api/statusline-context",
              "/api/bar-snapshot",
              "/api/agents",
              "/api/hub-activity",
              "/api/summary",
              "/api/live",
              "/api/projects",
              "/api/sessions",
              "/api/stats",
              "/api/statbar-signals",
              "/api/models",
              "/api/rates",
              "/api/daily",
              "/api/providers",
              "/api/antigravity-live",
              "/api/backups",
              "/api/themes",
            ],
          });
        }
        return;
      }

      if (req.method === "POST") {
        if (pathname === "/api/update-pricing") {
          try {
            _catchupGeneration += 1;
            _catchupInFlight = false;
            _catchupProgress = null;
            await refreshKoshaRegistry();
            await rescanHttpCore();
            json(res, { ok: true });
          } catch (err) {
            console.error(
              "POST /api/update-pricing failed: %s",
              sanitizeLogField(toErrorMessage(err))
            );
            res.writeHead(500);
            json(res, { ok: false, error: "Pricing update failed" });
          }
        } else if (pathname === "/api/rescan") {
          try {
            let memRefusal: string | null = null;
            if (process.platform === "darwin") {
              try {
                const { execFileSync } = await import("node:child_process");
                const level = Number(
                  execFileSync("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], {
                    timeout: 2000,
                  })
                    .toString()
                    .trim()
                );
                if (Number.isFinite(level) && level > 1) {
                  memRefusal = `Memory pressure is ${level === 2 ? "warning" : "critical"} — close memory-heavy apps (e.g. a local LLM) and retry.`;
                }
              } catch {
                // Missing pressure metric should not block user-initiated action.
              }
            } else {
              const os = await import("node:os");
              const freeGb = os.freemem() / 1_073_741_824;
              const NEED_FREE_GB = 6;
              if (freeGb < NEED_FREE_GB) {
                memRefusal = `Low memory: ${freeGb.toFixed(1)} GB free, need ~${NEED_FREE_GB} GB to rebuild safely. Close memory-heavy apps (e.g. a local LLM) and retry.`;
              }
            }
            if (memRefusal) {
              res.writeHead(503);
              json(res, { ok: false, error: memRefusal });
              return;
            }
            const core = await getHttpCore();
            if (_rescanInFlight) {
              json(res, { ok: true, started: false, alreadyRunning: true });
            } else {
              const qi = url.indexOf("?");
              const force =
                qi >= 0 && new URLSearchParams(url.slice(qi + 1)).get("force") === "true";
              const epoch = _apiEpoch;
              _catchupGeneration += 1;
              _catchupInFlight = false;
              _catchupProgress = null;
              _rescanInFlight = true;
              void trackBackgroundTask(
                core
                  .rebuildRecentDays(DEEP_RESCAN_WINDOW_DAYS, Date.now(), force)
                  .then(async () => {
                    if (_closing || epoch !== _apiEpoch) return;
                    // coreRefresh.run(false) updates _httpCore.daily before emitting refresh_completed.
                    await coreRefresh.run(false);
                  })
                  .catch((e: unknown) => {
                    if (_closing || epoch !== _apiEpoch) return;
                    _lastRefreshFailure = { at: Date.now(), message: toErrorMessage(e) };
                    console.error(`deep rescan failed: ${e instanceof Error ? e.message : e}`);
                  })
                  .finally(() => {
                    if (epoch === _apiEpoch) _rescanInFlight = false;
                  })
              );
              json(res, { ok: true, started: true });
            }
          } catch (err) {
            console.error("POST /api/rescan failed: %s", sanitizeLogField(toErrorMessage(err)));
            res.writeHead(500);
            json(res, { ok: false, error: "Rescan failed" });
          }
        } else if (pathname === "/api/session-push") {
          const MAX_PUSH_BYTES = 65_536;
          const chunks: Buffer[] = [];
          let total = 0;
          let tooLarge = false;
          await new Promise<void>((resolveBody, rejectBody) => {
            req.on("data", (chunk: Buffer) => {
              total += chunk.length;
              if (total > MAX_PUSH_BYTES) {
                tooLarge = true;
                req.destroy();
                return;
              }
              chunks.push(chunk);
            });
            req.on("end", () => resolveBody());
            req.on("error", (err) => {
              if (tooLarge) resolveBody();
              else rejectBody(err);
            });
          });
          if (tooLarge) {
            res.writeHead(413);
            json(res, { ok: false, error: "Payload too large" });
            return;
          }
          let payload: {
            session?: {
              provider?: unknown;
              sessionId?: unknown;
              model?: unknown;
              project?: unknown;
              cwd?: unknown;
              transcriptPath?: unknown;
            };
            cost?: unknown;
            tokens?: {
              inputTokens?: unknown;
              outputTokens?: unknown;
              cacheReadTokens?: unknown;
              cacheWriteTokens?: unknown;
            };
            durationMs?: unknown;
            contextWindow?: { usedTokens?: unknown; maxTokens?: unknown };
          };
          try {
            payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            res.writeHead(400);
            json(res, { ok: false, error: "Invalid JSON" });
            return;
          }
          const s = payload?.session;
          if (
            !s ||
            typeof s.provider !== "string" ||
            !s.provider ||
            typeof s.sessionId !== "string" ||
            !s.sessionId ||
            typeof s.model !== "string" ||
            typeof payload.cost !== "number" ||
            !Number.isFinite(payload.cost) ||
            !payload.tokens
          ) {
            res.writeHead(400);
            json(res, { ok: false, error: "Invalid session push payload" });
            return;
          }
          const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
          const ctx =
            payload.contextWindow &&
            typeof payload.contextWindow.usedTokens === "number" &&
            typeof payload.contextWindow.maxTokens === "number"
              ? {
                  usedTokens: payload.contextWindow.usedTokens,
                  maxTokens: payload.contextWindow.maxTokens,
                }
              : undefined;
          const updated = sessionManager?.update(
            s.provider,
            s.sessionId,
            payload.cost,
            {
              inputTokens: num(payload.tokens.inputTokens),
              outputTokens: num(payload.tokens.outputTokens),
              cacheReadTokens: num(payload.tokens.cacheReadTokens),
              cacheWriteTokens: num(payload.tokens.cacheWriteTokens),
            },
            typeof payload.durationMs === "number" && Number.isFinite(payload.durationMs)
              ? payload.durationMs
              : undefined,
            ctx,
            {
              model: s.model,
              project: typeof s.project === "string" ? s.project : undefined,
              cwd: typeof s.cwd === "string" ? s.cwd : undefined,
              transcriptPath: typeof s.transcriptPath === "string" ? s.transcriptPath : undefined,
            }
          );
          if (updated) handlers.onSessionPush?.();
          res.writeHead(204);
          res.end();
        } else if (pathname === "/api/antigravity-live/fetch") {
          try {
            const snapshot = await pollAntigravityLiveStatus();
            json(res, { ok: true, snapshot });
          } catch (err) {
            console.error(
              "POST /api/antigravity-live/fetch failed: %s",
              sanitizeLogField(toErrorMessage(err))
            );
            res.writeHead(500);
            json(res, { ok: false, error: "Antigravity live fetch failed" });
          }
        } else {
          res.writeHead(404);
          json(res, { error: "Not found" });
        }
        return;
      }

      res.writeHead(405);
      json(res, { error: "Method not allowed" });
    } catch (err) {
      const safeUrl = sanitizeLogField(req.url).replaceAll("\r", " ").replaceAll("\n", " ");
      const safeMsg = sanitizeLogField(err instanceof Error ? err.message : String(err))
        .replaceAll("\r", " ")
        .replaceAll("\n", " ");
      if (process.env.TOKMETER_DAEMON_DEBUG === "1" && err instanceof Error && err.stack) {
        const safeStack = err.stack.replaceAll("\r", " ").replaceAll("\n", " | ");
        console.error("HTTP request failed [%s]: %s", safeUrl, safeStack);
      } else {
        console.error("HTTP request failed [%s]: %s", safeUrl, safeMsg);
      }
      res.writeHead(500);
      json(res, { error: "Internal server error" });
    }
  });

  httpServer.requestTimeout = 20_000;
  httpServer.headersTimeout = 5_000;
  httpServer.maxHeadersCount = 32;

  let bound = false;
  httpServer.on("error", (err: Error & { code?: string }) => {
    if (!bound) {
      handlers.onBindError(err);
      return;
    }
    console.error("HTTP API error:", err.message);
  });

  httpServer.listen(HTTP_PORT, DAEMON_HOST, () => {
    bound = true;
    console.log(`【♾️】 HTTP API listening on http://${DAEMON_HOST}:${HTTP_PORT}`);
    console.log(`   Auth token: ${DAEMON_TOKEN_FILE}`);
    handlers.onListening();
  });
}

/**
 * Create an isolated loopback HTTP server backed by an injected `TokmeterCore`
 * for unit/integration tests without mutating process-wide daemon globals.
 */
export function createDaemonTestHttpServer(
  core: TokmeterCore,
  token: string,
  opts?: {
    sessions?: Session[];
    homeDir?: string;
    quotas?: QuotaWindow[];
    dailyHeaders?: TestDailyHeaderOptions;
  }
) {
  return createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    setCorsHeaders(req, res);
    res.setHeader("Content-Type", "application/json");
    for (const [name, value] of apiVersionHeaders(API_VERSION)) res.setHeader(name, value);
    res.setHeader("Cache-Control", "no-store");
    if (!isAllowedHttpHost(req.headers.host)) {
      res.writeHead(403);
      json(res, { error: "Forbidden host" });
      return;
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    const url = req.url ?? "/";
    const pathname = url.split("?")[0];
    if (req.method === "GET" && pathname === "/api/ready") {
      json(res, { ready: true, warming: false, apiVersion: API_VERSION });
      return;
    }
    if (!isValidAuthHeader(req.headers.authorization, token)) {
      res.writeHead(401);
      json(res, { error: "Unauthorized" });
      return;
    }
    if (pathname === "/api/agents") {
      const agentsResult = executeScopedRoute(pathname, url, core, 1)!;
      if (agentsResult.status !== 200) res.writeHead(agentsResult.status);
      json(res, agentsResult.body);
      return;
    }
    const scoped = executeScopedRoute(pathname, url, core, 1);
    if (scoped) {
      if (scoped.headers) {
        for (const [k, v] of Object.entries(scoped.headers)) res.setHeader(k, v);
      }
      if (pathname === "/api/daily" && scoped.status === 200) {
        setDailyFreshnessHeaders(res, resolveTestDailyHeaders(opts?.dailyHeaders));
      }
      if (scoped.status !== 200) res.writeHead(scoped.status);
      json(res, scoped.body);
      return;
    }
    if (pathname === "/api/quick") {
      const stats = core.getStats();
      const blockElapsedPct = core.getBlockElapsedPct();
      json(res, { ready: true, stats, blockElapsedPct });
      return;
    }
    if (pathname === "/api/summary") {
      res.setHeader(SUMMARY_SOURCE_HEADER, "live");
      json(res, core.getSummary());
      return;
    }
    if (pathname === "/api/stats") {
      json(res, core.getStats());
      return;
    }
    if (pathname === "/api/daily") {
      const fresh = parseBoolParam(new URL(url, "http://localhost").searchParams.get("fresh"));
      if (fresh === "invalid") {
        res.writeHead(400);
        json(res, { error: "fresh must be true or false." });
        return;
      }
      setDailyFreshnessHeaders(res, resolveTestDailyHeaders(opts?.dailyHeaders));
      json(res, core.getDailyBreakdown());
      return;
    }
    if (pathname === "/api/models") {
      json(res, core.getModelCosts());
      return;
    }
    if (pathname === "/api/projects") {
      json(res, core.getAllProjects());
      return;
    }
    if (pathname === "/api/sessions") {
      const today = new URL(url, "http://localhost").searchParams.get("today") === "true";
      json(res, readSessionsPayload(core, today));
      return;
    }
    if (pathname.startsWith("/api/projects/")) {
      let name: string;
      try {
        name = decodeURIComponent(pathname.slice("/api/projects/".length));
      } catch {
        res.writeHead(400);
        json(res, { error: "Invalid project name encoding" });
        return;
      }
      const projectSummary = core.getProjectSummary(name);
      if (!projectSummary) {
        res.writeHead(404);
        json(res, { error: "Not found" });
        return;
      }
      json(res, projectSummary);
      return;
    }
    if (pathname === "/api/providers") {
      json(res, core.getProviderBreakdown());
      return;
    }
    if (pathname === "/api/statbar-signals") {
      json(res, core.getStatbarSignals());
      return;
    }
    if (pathname === "/api/today") {
      json(res, { ...computeTodayTotals(core), computedAt: Date.now() });
      return;
    }
    if (pathname === "/api/statusline-context") {
      const qi = url.indexOf("?");
      const params = qi >= 0 ? new URLSearchParams(url.slice(qi + 1)) : new URLSearchParams();
      json(
        res,
        await buildStatuslineContext(core, {
          project: params.get("project")?.trim() || undefined,
          agent: params.get("agent")?.trim() || undefined,
          sessions: opts?.sessions ?? [],
          homeDir: opts?.homeDir,
          quotasOverride: opts?.quotas,
        })
      );
      return;
    }
    if (pathname === "/api/rates") {
      const scope =
        new URL(url, "http://localhost").searchParams.get("scope") === "all" ? "all" : "today";
      json(res, await core.getModelRates(scope));
      return;
    }
    if (pathname === "/api/quota") {
      json(res, { windows: opts?.quotas ?? (await getCachedQuota(opts?.homeDir ?? homedir())) });
      return;
    }
    if (pathname === "/api/cross-tool") {
      json(res, await core.getCrossToolComparison());
      return;
    }
    if (pathname === "/api/health") {
      json(res, readHealthPayload(core));
      return;
    }
    if (pathname === "/api/pricing-status") {
      json(res, readPricingStatusPayload(opts?.homeDir ?? homedir()));
      return;
    }
    if (pathname === "/api/anomalies") {
      json(res, readAnomaliesPayload(opts?.homeDir ?? homedir()));
      return;
    }
    if (pathname === "/api/cron-status") {
      json(res, readCronStatusPayload(opts?.homeDir ?? homedir()));
      return;
    }
    if (pathname === "/api/antigravity-live") {
      json(res, await readAntigravityLivePayload());
      return;
    }
    if (pathname === "/api/bar-snapshot") {
      json(
        res,
        await buildBarSnapshot(core, {
          applyFloor: false,
          homeDir: opts?.homeDir,
          quotasOverride: opts?.quotas,
          refreshing: false,
          computedAt: Date.now(),
        })
      );
      return;
    }
    res.writeHead(404);
    json(res, { error: "Not found" });
  });
}
