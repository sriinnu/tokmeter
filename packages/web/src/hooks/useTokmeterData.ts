/**
 * Data loading hook for the web app.
 *
 * Prefers a live summary endpoint when available, falls back to the static
 * JSON export only on initial load when the API is absent, and keeps rendering
 * the last good payload if a background refresh fails (with exponential backoff).
 */

import type {
  TokmeterStats as CoreTokmeterStats,
  DailyEntry,
  ModelSummary,
  ProjectSummary,
  ProviderId,
  ProviderSummary,
  ScanMeta,
  ScanWarning,
  TimeOfDayBlock,
  TimeOfDayProfile,
  TokenRecord,
} from "@sriinnu/tokmeter-core";
import { useCallback, useEffect, useRef, useState } from "react";
import { sumTokenBuckets } from "../lib/format.js";

const API_SUMMARY_ENDPOINT = "/api/summary";
const STATIC_SUMMARY_ENDPOINT = "/data.json";
const DEFAULT_REFRESH_MS = 15_000;
const MAX_REFRESH_MS = 60_000;
const SUMMARY_SOURCE_HEADER = "X-Tokmeter-Summary-Source";
const REFRESHING_HEADER = "X-Tokmeter-Refreshing";

/** Known core provider IDs plus custom/legacy strings from static exports. */
export type WireProviderId = ProviderId | (string & {});
export type TokmeterStats = CoreTokmeterStats;
export type TokmeterDailyEntry = DailyEntry;
export type TokmeterModelSummary = Omit<ModelSummary, "provider"> & {
  provider: WireProviderId;
};
export type TokmeterProviderSummary = Omit<ProviderSummary, "provider"> & {
  provider: WireProviderId;
};
export type TokmeterProjectSummary = Omit<ProjectSummary, "models" | "providers"> & {
  models: TokmeterModelSummary[];
  providers: TokmeterProviderSummary[];
};
export type TokmeterScanWarning = Omit<ScanWarning, "provider"> & {
  provider?: WireProviderId;
};
export type TokmeterScanMeta = Omit<ScanMeta, "warnings" | "unpricedModels" | "unpricedRecords"> & {
  warnings: TokmeterScanWarning[];
  /** Absent from older daemons and stripped static exports. */
  unpricedModels?: string[];
  unpricedRecords?: number;
};
export type TokmeterTimeOfDayBlock = TimeOfDayBlock;
export type TokmeterTimeOfDay = TimeOfDayProfile;
export type TokmeterRecord = Omit<TokenRecord, "provider"> & {
  provider: WireProviderId;
};

export interface TokmeterData {
  records: TokmeterRecord[];
  projects: TokmeterProjectSummary[];
  models: TokmeterModelSummary[];
  daily: TokmeterDailyEntry[];
  stats: TokmeterStats;
  meta: TokmeterScanMeta;
  /** Absent from older daemons and static exports; the strip says so. */
  timeOfDay?: TokmeterTimeOfDay;
}

export type TokmeterSummarySource = "live-api" | "cached-api" | "static-cache" | "memory-cache";

interface FetchResult {
  data: TokmeterData;
  source: TokmeterSummarySource;
  refreshing: boolean;
  unchanged: boolean;
}

let cachedData: TokmeterData | null = null;
let cachedRawText: string | null = null;
let cachedLoadedAt: number | null = null;
let cachedSource: TokmeterSummarySource | null = null;
let cachedRefreshing = false;
let apiHasSucceeded = false;
let staticFallbackUnavailable = false;
let inflightRequest: Promise<FetchResult> | null = null;

/** Test-only helper to clear module-level cache between isolated Vitest cases. */
export function __resetTokmeterDataCacheForTest(): void {
  cachedData = null;
  cachedRawText = null;
  cachedLoadedAt = null;
  cachedSource = null;
  cachedRefreshing = false;
  apiHasSucceeded = false;
  staticFallbackUnavailable = false;
  inflightRequest = null;
}

const DEFAULT_META: TokmeterScanMeta = {
  stableThrough: null,
  historySource: "none",
  todayState: "snapshot-only",
  lastScanAt: 0,
  warnings: [],
};

export function useTokmeterData(): {
  data: TokmeterData | null;
  loading: boolean;
  error: string | null;
  warning: string | null;
  lastLoadedAt: number | null;
  source: TokmeterSummarySource | null;
  refreshing: boolean;
  retry: () => void;
} {
  const [data, setData] = useState<TokmeterData | null>(cachedData);
  const [loading, setLoading] = useState(cachedData === null);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(summarizeWarnings(cachedData?.meta));
  const [lastLoadedAt, setLastLoadedAt] = useState<number | null>(cachedLoadedAt);
  const [source, setSource] = useState<TokmeterSummarySource | null>(cachedSource);
  const [refreshing, setRefreshing] = useState(cachedRefreshing);
  const triggerRetryRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    let cancelled = false;
    let retryDelayMs = DEFAULT_REFRESH_MS;
    let timer: number | undefined;
    let hadFetchError = false;

    const clearTimer = () => {
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
    };

    const scheduleNext = () => {
      clearTimer();
      if (cancelled) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      timer = window.setTimeout(() => {
        void loadData(true);
      }, retryDelayMs);
    };

    async function loadData(isBackgroundRefresh: boolean): Promise<void> {
      clearTimer();
      if (!isBackgroundRefresh && cachedData === null) {
        setLoading(true);
      }

      try {
        const {
          data: nextData,
          source: nextSource,
          refreshing: nextRefreshing,
          unchanged,
        } = await fetchTokmeterData();
        const loadedAt = Date.now();
        retryDelayMs = DEFAULT_REFRESH_MS;

        cachedData = nextData;
        cachedLoadedAt = loadedAt;
        cachedSource = nextSource;
        cachedRefreshing = nextRefreshing;

        if (!cancelled) {
          setRefreshing(nextRefreshing);
          if (!unchanged) {
            setData(nextData);
          }
          if (hadFetchError || !unchanged || !isBackgroundRefresh) {
            setError(null);
            setWarning(summarizeWarnings(nextData.meta));
            setSource(nextSource);
            setLastLoadedAt(loadedAt);
          }
          hadFetchError = false;
          setLoading(false);
        }
      } catch (fetchError) {
        const message = toErrorMessage(fetchError);
        hadFetchError = true;
        retryDelayMs = Math.min(retryDelayMs * 2, MAX_REFRESH_MS);
        cachedRefreshing = false;

        if (!cancelled) {
          setRefreshing(false);
          if (cachedData) {
            setData(cachedData);
            setError(null);
            setWarning(
              `Refresh failed — showing last good ${getSummarySourceLabel(cachedSource ?? "memory-cache").toLowerCase()} (${message}).`
            );
            setLastLoadedAt(cachedLoadedAt);
            setSource(cachedSource ?? "memory-cache");
          } else {
            setError(message);
          }
          setLoading(false);
        }
      } finally {
        scheduleNext();
      }
    }

    triggerRetryRef.current = () => {
      retryDelayMs = DEFAULT_REFRESH_MS;
      void loadData(cachedData !== null);
    };

    void loadData(false);

    const refreshOnVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        clearTimer();
      } else {
        void loadData(true);
      }
    };

    document.addEventListener("visibilitychange", refreshOnVisibilityChange);

    return () => {
      cancelled = true;
      triggerRetryRef.current = null;
      clearTimer();
      document.removeEventListener("visibilitychange", refreshOnVisibilityChange);
    };
  }, []);

  const retry = useCallback(() => {
    triggerRetryRef.current?.();
  }, []);

  return { data, loading, error, warning, lastLoadedAt, source, refreshing, retry };
}

/**
 * One request shared by every mounted subscriber. It deliberately carries no
 * subscriber's AbortSignal: when the subscriber that started it unmounted
 * (StrictMode's double mount, a route change), aborting it failed every other
 * subscriber with "Request aborted". A subscriber that goes away just ignores
 * the result; the dashboard server bounds the request with its own timeout.
 */
export async function fetchTokmeterData(): Promise<FetchResult> {
  if (inflightRequest) {
    return inflightRequest;
  }

  const request: Promise<FetchResult> = (async (): Promise<FetchResult> => {
    const errors: string[] = [];

    try {
      const response = await fetch(API_SUMMARY_ENDPOINT, {
        cache: "no-store",
        headers: { Accept: "application/json" },
      });

      if (!response.ok) {
        throw new Error(`${API_SUMMARY_ENDPOINT} returned HTTP ${response.status}`);
      }

      const rawText = await readValidJsonText(API_SUMMARY_ENDPOINT, response);
      const source = detectSummarySource(API_SUMMARY_ENDPOINT, response);
      const refreshing = response.headers.get(REFRESHING_HEADER) === "true";
      apiHasSucceeded = true;

      if (cachedData !== null && cachedRawText === rawText) {
        return { data: cachedData, source, refreshing, unchanged: true };
      }

      const json = parseJsonText(API_SUMMARY_ENDPOINT, rawText);
      const data = normalizeTokmeterData(json);
      cachedData = data;
      cachedRawText = rawText;
      return { data, source, refreshing, unchanged: false };
    } catch (apiError) {
      errors.push(toErrorMessage(apiError));
    }

    // Only attempt static /data.json on initial load before any live/cached API
    // summary has succeeded, and never keep polling it once known absent.
    const canTryStatic = !apiHasSucceeded && !staticFallbackUnavailable && cachedData === null;
    if (canTryStatic) {
      try {
        const response = await fetch(STATIC_SUMMARY_ENDPOINT, {
          cache: "no-store",
          headers: { Accept: "application/json" },
        });

        if (response.status === 404) {
          staticFallbackUnavailable = true;
        }
        if (!response.ok) {
          throw new Error(`${STATIC_SUMMARY_ENDPOINT} returned HTTP ${response.status}`);
        }

        const rawText = await readValidJsonText(STATIC_SUMMARY_ENDPOINT, response);
        const json = parseJsonText(STATIC_SUMMARY_ENDPOINT, rawText);
        const data = normalizeTokmeterData(json);

        // Guard against any cached data that is strictly newer than static fallback.
        if (cachedData !== null && data.meta.lastScanAt < cachedData.meta.lastScanAt) {
          throw new Error("Static data.json is older than cached summary");
        }

        cachedData = data;
        cachedRawText = rawText;
        return { data, source: "static-cache", refreshing: false, unchanged: false };
      } catch (staticError) {
        const msg = toErrorMessage(staticError);
        if (msg.includes("returned HTML instead of JSON")) {
          staticFallbackUnavailable = true;
        }
        errors.push(msg);
      }
    }

    throw new Error(errors.join(" | "));
  })().finally(() => {
    inflightRequest = null;
  });

  inflightRequest = request;
  return request;
}

async function readValidJsonText(endpoint: string, response: Response): Promise<string> {
  const body = await response.text();
  const trimmed = body.trim();
  const contentType = response.headers.get("content-type") ?? "";

  if (!trimmed) {
    throw new Error(`${endpoint} returned an empty response`);
  }

  if (
    contentType.includes("text/html") ||
    trimmed.startsWith("<!DOCTYPE") ||
    trimmed.startsWith("<html")
  ) {
    throw new Error(`${endpoint} returned HTML instead of JSON`);
  }

  return body;
}

function parseJsonText(endpoint: string, body: string): Partial<TokmeterData> {
  try {
    return JSON.parse(body) as Partial<TokmeterData>;
  } catch (error) {
    throw new Error(`${endpoint} returned invalid JSON (${toErrorMessage(error)})`);
  }
}

function detectSummarySource(endpoint: string, response: Response): TokmeterSummarySource {
  if (endpoint === STATIC_SUMMARY_ENDPOINT) {
    return "static-cache";
  }

  return response.headers.get(SUMMARY_SOURCE_HEADER) === "cache" ? "cached-api" : "live-api";
}

function isEmptySyntheticModel(m: { model: string; cost: number; totalTokens: number }): boolean {
  return m.model === "<synthetic>" && m.cost === 0 && m.totalTokens === 0;
}

function isEmptySyntheticRecord(r: TokmeterRecord): boolean {
  return r.model === "<synthetic>" && (r.cost ?? 0) === 0 && sumTokenBuckets(r) === 0;
}

export function normalizeTokmeterData(input: Partial<TokmeterData>): TokmeterData {
  return {
    records: Array.isArray(input.records)
      ? input.records.filter((record) => !isEmptySyntheticRecord(record))
      : [],
    projects: Array.isArray(input.projects)
      ? input.projects.map((project) => normalizeProjectSummary(project))
      : [],
    models: Array.isArray(input.models)
      ? input.models
          .map((model) => normalizeModel(model))
          .filter((model) => !isEmptySyntheticModel(model))
      : [],
    daily: Array.isArray(input.daily) ? input.daily.map((entry) => normalizeDailyEntry(entry)) : [],
    stats: normalizeStats(input.stats),
    meta: normalizeMeta(input.meta),
    // Shape-checked where it's read (buildTimeOfDayView); dropping it here
    // left the dashboard's busiest-hours strip permanently "missing".
    timeOfDay: input.timeOfDay,
  };
}

function normalizeStats(stats: Partial<TokmeterStats> | undefined): TokmeterStats {
  return {
    totalTokens: stats?.totalTokens ?? 0,
    totalCost: stats?.totalCost ?? 0,
    inputTokens: stats?.inputTokens ?? 0,
    outputTokens: stats?.outputTokens ?? 0,
    cacheReadTokens: stats?.cacheReadTokens ?? 0,
    cacheWriteTokens: stats?.cacheWriteTokens ?? 0,
    reasoningTokens: stats?.reasoningTokens ?? 0,
    totalRecords: stats?.totalRecords ?? 0,
    projects: stats?.projects ?? 0,
    models: stats?.models ?? 0,
    providers: stats?.providers ?? 0,
    activeDays: stats?.activeDays ?? 0,
    longestStreak: stats?.longestStreak ?? 0,
    firstUsed: stats?.firstUsed ?? 0,
    lastUsed: stats?.lastUsed ?? 0,
  };
}

function copyFiniteSubagentFields(
  src: Partial<{ subagentTokens: number; subagentCost: number; subagentRecords: number }>
): { subagentTokens?: number; subagentCost?: number; subagentRecords?: number } {
  const out: { subagentTokens?: number; subagentCost?: number; subagentRecords?: number } = {};
  if (
    typeof src.subagentTokens === "number" &&
    Number.isFinite(src.subagentTokens) &&
    src.subagentTokens >= 0
  ) {
    out.subagentTokens = src.subagentTokens;
  }
  if (
    typeof src.subagentCost === "number" &&
    Number.isFinite(src.subagentCost) &&
    src.subagentCost >= 0
  ) {
    out.subagentCost = src.subagentCost;
  }
  if (
    typeof src.subagentRecords === "number" &&
    Number.isFinite(src.subagentRecords) &&
    src.subagentRecords >= 0
  ) {
    out.subagentRecords = src.subagentRecords;
  }
  return out;
}

function normalizeModel(model: Partial<TokmeterModelSummary>): TokmeterModelSummary {
  return {
    model: model.model ?? "Unknown model",
    provider: model.provider ?? "unknown",
    inputTokens: model.inputTokens ?? 0,
    outputTokens: model.outputTokens ?? 0,
    cacheReadTokens: model.cacheReadTokens ?? 0,
    cacheWriteTokens: model.cacheWriteTokens ?? 0,
    reasoningTokens: model.reasoningTokens ?? 0,
    totalTokens: model.totalTokens ?? 0,
    cost: model.cost ?? 0,
    percentageOfTotal: model.percentageOfTotal ?? 0,
    ...copyFiniteSubagentFields(model),
  };
}

function normalizeProvider(provider: Partial<TokmeterProviderSummary>): TokmeterProviderSummary {
  return {
    provider: provider.provider ?? "unknown",
    totalTokens: provider.totalTokens ?? 0,
    cost: provider.cost ?? 0,
    models: Array.isArray(provider.models) ? provider.models : [],
    percentageOfTotal: provider.percentageOfTotal ?? 0,
  };
}

function normalizeDailyEntry(entry: Partial<TokmeterDailyEntry>): TokmeterDailyEntry {
  return {
    date: entry.date ?? "unknown",
    totalTokens: entry.totalTokens ?? 0,
    inputTokens: entry.inputTokens ?? 0,
    outputTokens: entry.outputTokens ?? 0,
    cacheReadTokens: entry.cacheReadTokens ?? 0,
    cacheWriteTokens: entry.cacheWriteTokens ?? 0,
    reasoningTokens: entry.reasoningTokens ?? 0,
    cost: entry.cost ?? 0,
    records: entry.records ?? 0,
  };
}

function normalizeProjectSummary(project: Partial<TokmeterProjectSummary>): TokmeterProjectSummary {
  return {
    project: project.project ?? "Unknown project",
    totalTokens: project.totalTokens ?? 0,
    totalCost: project.totalCost ?? 0,
    inputTokens: project.inputTokens ?? 0,
    outputTokens: project.outputTokens ?? 0,
    cacheReadTokens: project.cacheReadTokens ?? 0,
    cacheWriteTokens: project.cacheWriteTokens ?? 0,
    reasoningTokens: project.reasoningTokens ?? 0,
    ...copyFiniteSubagentFields(project),
    models: Array.isArray(project.models)
      ? project.models
          .map((model) => normalizeModel(model))
          .filter((model) => !isEmptySyntheticModel(model))
      : [],
    providers: Array.isArray(project.providers)
      ? project.providers.map((provider) => normalizeProvider(provider))
      : [],
    dailyBreakdown: Array.isArray(project.dailyBreakdown)
      ? project.dailyBreakdown.map((entry) => normalizeDailyEntry(entry))
      : [],
    activeDays: project.activeDays ?? 0,
    firstUsed: project.firstUsed ?? 0,
    lastUsed: project.lastUsed ?? 0,
  };
}

function normalizeMeta(meta: Partial<TokmeterScanMeta> | undefined): TokmeterScanMeta {
  return {
    stableThrough: meta?.stableThrough ?? DEFAULT_META.stableThrough,
    historySource: meta?.historySource ?? DEFAULT_META.historySource,
    todayState: meta?.todayState ?? DEFAULT_META.todayState,
    lastScanAt: meta?.lastScanAt ?? DEFAULT_META.lastScanAt,
    warnings: Array.isArray(meta?.warnings)
      ? meta.warnings.map((warning) => ({
          scope: warning.scope ?? "cache",
          provider: warning.provider,
          message: warning.message ?? "Unknown warning",
        }))
      : DEFAULT_META.warnings,
    ...(Array.isArray(meta?.unpricedModels) ? { unpricedModels: meta.unpricedModels } : {}),
    ...(typeof meta?.unpricedRecords === "number" ? { unpricedRecords: meta.unpricedRecords } : {}),
  };
}

function summarizeWarnings(meta: TokmeterScanMeta | undefined): string | null {
  if (!meta || meta.warnings.length === 0) {
    return null;
  }

  return meta.warnings.map((warning) => warning.message).join(" · ");
}

function getSummarySourceLabel(source: TokmeterSummarySource): string {
  switch (source) {
    case "live-api":
      return "live summary";
    case "cached-api":
      return "persisted cache";
    case "static-cache":
      return "static cache file";
    default:
      return "in-memory cache";
  }
}

function toErrorMessage(error: unknown): string {
  if (error instanceof DOMException && error.name === "AbortError") {
    return "Request aborted";
  }

  return error instanceof Error ? error.message : String(error);
}
