import { EventEmitter } from "node:events";
import { afterEach, expect, test, vi } from "vitest";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups.length = 0;
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.resetModules();
});

type Handler = (req: unknown, res: unknown) => Promise<void>;

test("/api/quick caches stats and billing block start per scan; /api/bar-snapshot coalesces and invalidates on refresh", async () => {
  let getStatsCalls = 0;
  let getActiveBlockStartCalls = 0;
  let getBlockElapsedPctCalls = 0;
  let getModelCostsCalls = 0;
  let getStatbarSignalsCalls = 0;
  let scanCount = 0;
  let blockStart = Date.now() - 60 * 60 * 1000; // 1h into a 5h block

  const statsSnapshot = () => ({
    totalCost: scanCount * 10,
    totalTokens: scanCount * 1000,
    activeDays: 1,
    projects: 1,
    longestStreak: 1,
  });

  vi.doMock("./http-auth.js", () => ({
    checkAuth: () => true,
    isAllowedHttpHost: () => true,
    isValidAuthHeader: () => true,
  }));
  vi.doMock("@sriinnu/tokmeter", async () => {
    const actual = await vi.importActual<typeof import("@sriinnu/tokmeter")>("@sriinnu/tokmeter");
    return {
      ...actual,
      getReaderMetrics: () => ({}),
      readCoverageReports: async () => [],
      relayIssues: () => new Map(),
      loadConfig: () => ({ alerts: { dailyCostThreshold: null } }),
      loadAliases: () => ({}),
      localDateKey: () => "2026-12-27",
      pollAntigravityLiveStatus: vi.fn(),
      refreshKoshaRegistry: vi.fn(),
      getQuota: async () => [],
      computeCreditsUsedToday: () => 0,
      readLatestAntigravitySnapshot: () => null,
      TokmeterCore: class {
        async scan() {
          scanCount += 1;
          return [];
        }
        async refreshToday() {
          scanCount += 1;
          return [];
        }
        getHomeDir() {
          return "/tmp/tokmeter-cache-test";
        }
        getStats() {
          getStatsCalls += 1;
          return statsSnapshot();
        }
        getActiveBillingBlockStart() {
          getActiveBlockStartCalls += 1;
          return blockStart;
        }
        getBlockElapsedPct() {
          getBlockElapsedPctCalls += 1;
          return 99;
        }
        getDailyBreakdown() {
          return [
            {
              date: "2026-12-27",
              totalTokens: scanCount * 1000,
              inputTokens: 100,
              outputTokens: 50,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              cost: scanCount * 10,
              records: 1,
            },
          ];
        }
        getTodayAggregate() {
          return null;
        }
        getModelCosts() {
          getModelCostsCalls += 1;
          return [];
        }
        getAllProjects() {
          return [];
        }
        getScanMeta() {
          return { unpricedModels: [], unpricedRecords: 0, warnings: [], lastScanAt: Date.now() };
        }
        getStatbarSignals() {
          getStatbarSignalsCalls += 1;
          return { pace: { multiple: null }, subagentToday: { cost: 0, share: 0, records: 0 } };
        }
        async getCrossToolComparison() {
          return null;
        }
      },
    };
  });

  let handler: Handler | undefined;
  vi.doMock("node:http", () => ({
    createServer: (h: Handler) => {
      handler = h;
      const server = new EventEmitter() as EventEmitter & {
        listen: (...args: unknown[]) => void;
        close: (cb?: () => void) => void;
      };
      server.listen = (...args) => (args.at(-1) as () => void)();
      server.close = (cb) => cb?.();
      return server;
    },
  }));

  const httpApi = await import("./http-api.js");
  cleanups.push(() => httpApi.closeHttpApi());
  httpApi.startHttpApi({
    getSessionManager: () => null,
    onListening: () => {},
    onBindError: (err) => {
      throw err;
    },
  });

  const get = async (url: string) => {
    let status = 200;
    let body = "";
    await handler?.(
      { method: "GET", url, headers: { host: "127.0.0.1:9877" } },
      {
        setHeader: () => {},
        writeHead: (code: number) => {
          status = code;
        },
        end: (value?: string) => {
          body = value ?? "";
        },
      }
    );
    expect(status).toBe(200);
    return JSON.parse(body);
  };

  // Trigger warmup and wait for live scan completion.
  httpApi.warmHttpCore();
  for (let i = 0; i < 40 && !httpApi.getWarmHttpCoreEntry(); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(httpApi.getWarmHttpCoreEntry()).not.toBeNull();
  expect(getStatsCalls).toBe(1);
  expect(getActiveBlockStartCalls).toBe(1);

  // Repeated /api/quick calls must reuse cached stats & O(1) blockStart without sorting.
  const q1 = await get("/api/quick");
  const q2 = await get("/api/quick");
  expect(q1.ready).toBe(true);
  expect(q1.stats.totalCost).toBe(10);
  expect(q2.stats.totalCost).toBe(10);
  expect(q1.blockElapsedPct).toBeGreaterThan(19);
  expect(q1.blockElapsedPct).toBeLessThan(21);
  expect(getStatsCalls).toBe(1);
  expect(getActiveBlockStartCalls).toBe(1);
  expect(getBlockElapsedPctCalls).toBe(0);

  // Concurrent /api/bar-snapshot calls coalesce into one buildBarSnapshot invocation.
  const [s1, s2] = await Promise.all([get("/api/bar-snapshot"), get("/api/bar-snapshot")]);
  expect(s1.daily[0].cost).toBe(10);
  expect(s2.daily[0].cost).toBe(10);
  expect(getModelCostsCalls).toBe(2); // models + todayModels once
  expect(getStatbarSignalsCalls).toBe(1);

  // Sequential call within TTL reuses the cached snapshot.
  await get("/api/bar-snapshot");
  expect(getModelCostsCalls).toBe(2);
  expect(getStatbarSignalsCalls).toBe(1);

  // Refreshing replaces _httpCore and invalidates both /api/quick and /api/bar-snapshot caches.
  blockStart = Date.now() - 2.5 * 60 * 60 * 1000; // 50% into a 5h block
  const origNow = Date.now;
  const offsetMs = 15_000; // past TODAY_REFRESH_TTL (12s) and BAR_SNAPSHOT_CACHE_TTL_MS (5s)
  vi.spyOn(Date, "now").mockImplementation(() => origNow() + offsetMs);
  await get("/api/bar-snapshot"); // TTL expired: rebuilds old entry (+2) and triggers refresh
  for (let i = 0; i < 40 && scanCount < 2; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 10));
  expect(scanCount).toBe(2);
  const q3 = await get("/api/quick");
  expect(q3.stats.totalCost).toBe(20);
  expect(q3.blockElapsedPct).toBeGreaterThan(49);
  expect(q3.blockElapsedPct).toBeLessThan(51);
  expect(getStatsCalls).toBe(2);
  expect(getActiveBlockStartCalls).toBe(2);
  expect(getBlockElapsedPctCalls).toBe(0);

  const s3 = await get("/api/bar-snapshot");
  expect(s3.daily[0].cost).toBe(20);
  expect(getModelCostsCalls).toBe(6);
  expect(getStatbarSignalsCalls).toBe(3);

  // Immediately re-reading hits the new entry's cache.
  await get("/api/bar-snapshot");
  expect(getModelCostsCalls).toBe(6);
  expect(getStatbarSignalsCalls).toBe(3);
});

test("deferred relay catch-up exposes live progress on /api/ready and /api/bar-snapshot and clears when done", async () => {
  let resolveCatchup!: () => void;
  const catchupGate = new Promise<void>((resolve) => {
    resolveCatchup = resolve;
  });
  let onBatch: ((p: unknown) => void) | undefined;
  let pendingGap: {
    maxOnDisk: string;
    yesterday: string;
    trailingStart: string;
    gapStart: string;
    retry: string[];
    missingDaysCount: number;
  } | null = {
    maxOnDisk: "2026-12-20",
    yesterday: "2026-12-26",
    trailingStart: "2026-12-21",
    gapStart: "2026-12-21",
    retry: [],
    missingDaysCount: 6,
  };

  vi.doMock("./http-auth.js", () => ({
    checkAuth: () => true,
    isAllowedHttpHost: () => true,
    isValidAuthHeader: () => true,
  }));
  vi.doMock("@sriinnu/tokmeter", async () => {
    const actual = await vi.importActual<typeof import("@sriinnu/tokmeter")>("@sriinnu/tokmeter");
    return {
      ...actual,
      getReaderMetrics: () => ({}),
      readCoverageReports: async () => [],
      relayIssues: () => new Map(),
      loadConfig: () => ({ alerts: { dailyCostThreshold: null } }),
      loadAliases: () => ({}),
      localDateKey: () => "2026-12-27",
      pollAntigravityLiveStatus: vi.fn(),
      refreshKoshaRegistry: vi.fn(),
      getQuota: async () => [],
      computeCreditsUsedToday: () => 0,
      readLatestAntigravitySnapshot: () => null,
      TokmeterCore: class {
        async scan(opts?: { deferLargeRelayGap?: boolean }) {
          expect(opts?.deferLargeRelayGap).toBe(true);
          return [];
        }
        async refreshToday() {
          return [];
        }
        getPendingRelayGap() {
          return pendingGap;
        }
        async catchUpRelayGap(opts?: { onBatchSealed?: (p: unknown) => void }) {
          onBatch = opts?.onBatchSealed;
          await catchupGate;
          pendingGap = null;
          return {
            active: false,
            sealed: 6,
            total: 6,
            gapStart: "2026-12-21",
            through: "2026-12-26",
          };
        }
        getHomeDir() {
          return "/tmp/tokmeter-catchup-test";
        }
        getStats() {
          return { totalCost: 1, totalTokens: 10, activeDays: 1, projects: 1, longestStreak: 1 };
        }
        getActiveBillingBlockStart() {
          return null;
        }
        getDailyBreakdown() {
          return [];
        }
        getTodayAggregate() {
          return null;
        }
        getModelCosts() {
          return [];
        }
        getAllProjects() {
          return [];
        }
        getScanMeta() {
          return { unpricedModels: [], unpricedRecords: 0, warnings: [], lastScanAt: Date.now() };
        }
        getStatbarSignals() {
          return { pace: { multiple: null }, subagentToday: { cost: 0, share: 0, records: 0 } };
        }
        async getCrossToolComparison() {
          return null;
        }
      },
    };
  });

  let handler: Handler | undefined;
  vi.doMock("node:http", () => ({
    createServer: (h: Handler) => {
      handler = h;
      const server = new EventEmitter() as EventEmitter & {
        listen: (...args: unknown[]) => void;
        close: (cb?: () => void) => void;
      };
      server.listen = (...args) => (args.at(-1) as () => void)();
      server.close = (cb) => cb?.();
      return server;
    },
  }));

  const httpApi = await import("./http-api.js");
  cleanups.push(() => httpApi.closeHttpApi());
  httpApi.startHttpApi({
    getSessionManager: () => null,
    onListening: () => {},
    onBindError: (err) => {
      throw err;
    },
  });

  const get = async (url: string) => {
    let body = "";
    await handler?.(
      { method: "GET", url, headers: { host: "127.0.0.1:9877" } },
      {
        setHeader: () => {},
        writeHead: () => {},
        end: (value?: string) => {
          body = value ?? "";
        },
      }
    );
    return JSON.parse(body);
  };

  httpApi.warmHttpCore();
  for (let i = 0; i < 40 && !onBatch; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(onBatch).toBeDefined();

  const readyBefore = await get("/api/ready");
  expect(readyBefore.catchup).toEqual({
    active: true,
    sealed: 0,
    total: 6,
    gapStart: "2026-12-21",
    through: "2026-12-26",
  });

  onBatch?.({
    active: true,
    sealed: 3,
    total: 6,
    gapStart: "2026-12-21",
    through: "2026-12-26",
  });
  const snapDuring = await get("/api/bar-snapshot");
  expect(snapDuring.catchup).toEqual({
    active: true,
    sealed: 3,
    total: 6,
    gapStart: "2026-12-21",
    through: "2026-12-26",
  });

  resolveCatchup();
  for (let i = 0; i < 40 && (await get("/api/ready")).catchup; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const readyAfter = await get("/api/ready");
  expect(readyAfter.catchup).toBeUndefined();
  const snapAfter = await get("/api/bar-snapshot");
  expect(snapAfter.catchup).toBeUndefined();
});

test("sanitizeLogField strips CR/LF and control characters and caps length", async () => {
  const { sanitizeLogField } = await import("./http-api.js");
  expect(sanitizeLogField("/api/test\r\nFAKE%s%d\u0000\u001b[31m")).toBe(
    "/api/test  FAKE%s%d  [31m"
  );
  expect(sanitizeLogField("x".repeat(1000))).toHaveLength(512);
  expect(sanitizeLogField(undefined)).toBe("");
});
