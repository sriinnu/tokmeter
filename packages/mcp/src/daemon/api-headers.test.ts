import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups.length = 0;
  await new Promise((resolve) => setTimeout(resolve, 20));
  vi.restoreAllMocks();
  vi.resetModules();
});

type Handler = (req: unknown, res: unknown) => Promise<void>;

async function apiFixture(opts?: { rebuildRecentDays?: () => Promise<void> }) {
  const nextDay = Date.now() + 86_400_000;
  const refresh = vi.fn(async () => {});
  const rebuildRecentDays = vi.fn(opts?.rebuildRecentDays ?? (async () => {}));
  const daily = { date: "2026-09-08", totalTokens: 42, cost: 0.25 };
  const root = mkdtempSync(join(tmpdir(), "tokmeter-api-headers-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  vi.doMock("./protocol.js", () => ({
    DAEMON_STATE_DIR: root,
    DAEMON_PID_FILE: join(root, "daemon.pid"),
    DAEMON_IDENTITY_FILE: join(root, "identity.json"),
    DAEMON_TOKEN_FILE: join(root, "daemon.token"),
    DAEMON_STATE_FILE: join(root, "state.json"),
    LEGACY_DAEMON_PID_FILE: join(root, "legacy.pid"),
    LEGACY_DAEMON_TOKEN_FILE: join(root, "legacy.token"),
    DAEMON_PORT: 0,
    DAEMON_HOST: "127.0.0.1",
    DAEMON_URL: "ws://127.0.0.1:0",
  }));
  vi.doMock("node:child_process", async () => ({
    ...(await vi.importActual<object>("node:child_process")),
    execFileSync: () => Buffer.from("1\n"),
  }));
  vi.doMock("./identity.js", async () => ({
    ...(await vi.importActual<object>("./identity.js")),
    readProcessEvidence: () => ({ startedAt: "fixture lifetime", command: "fixture daemon" }),
  }));
  const agentMission = (scope: "today" | "recent" = "today") => ({
    scope,
    computedAt: 1_764_003_600_000,
    totalCost: scope === "recent" ? 1.5 : 0.25,
    totalTokens: scope === "recent" ? 142 : 42,
    totalResponses: scope === "recent" ? 3 : 1,
    subagentCost: 0,
    subagentShare: 0,
    nodes: [
      {
        id: "claude-code:sess-1",
        agentId: "sess-1",
        provider: "claude-code",
        project: "alpha",
        isSubagent: false,
        models: ["claude-sonnet-4-5"],
        inputTokens: 20,
        outputTokens: 22,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: scope === "recent" ? 142 : 42,
        cost: scope === "recent" ? 1.5 : 0.25,
        responses: scope === "recent" ? 3 : 1,
        cacheEfficiency: 0,
        cacheMissRate: 0,
        costPerResponse: scope === "recent" ? 0.5 : 0.25,
        firstSeen: 1_764_000_000_000,
        lastSeen: 1_764_003_600_000,
      },
    ],
  });
  vi.doMock("@sriinnu/tokmeter", () => ({
    ALL_PROVIDER_IDS: ["claude-code", "codex"],
    isUnpricedRecordCandidate: () => false,
    getReaderMetrics: () => ({}),
    nullMap: () => Object.create(null),
    readCoverageReports: async () => [],
    relayIssues: () => new Map(),
    loadConfig: () => ({
      daemon: { antigravityLivePolling: false },
      alerts: { dailyCostThreshold: null },
    }),
    localDateKey: (at = Date.now()) => (at >= nextDay ? "2026-09-09" : "2026-09-08"),
    pollAntigravityLiveStatus: vi.fn(),
    refreshKoshaRegistry: vi.fn(),
    getQuota: async () => [],
    computeCreditsUsedToday: () => null,
    readLatestAntigravitySnapshot: () => null,
    TokmeterCore: class {
      async scan() {}
      refreshToday = refresh;
      rebuildRecentDays = rebuildRecentDays;
      getAliases = () => ({});
      getRecentRecords = () => [];
      getDailyBreakdown = () => [daily];
      getSummary = () => ({
        records: [],
        projects: [],
        models: [],
        daily: [daily],
        stats: {
          totalTokens: daily.totalTokens,
          totalCost: daily.cost,
          inputTokens: 20,
          outputTokens: 22,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalRecords: 1,
          projects: 1,
          models: 1,
          providers: 1,
          activeDays: 1,
          longestStreak: 1,
          firstUsed: 1,
          lastUsed: 1,
        },
        meta: {
          stableThrough: null,
          historySource: "live",
          todayState: "live",
          lastScanAt: 1,
          warnings: [],
          unpricedModels: [],
          unpricedRecords: 0,
        },
      });
      getModelCosts = () => [];
      getAllProjects = () => [];
      getScanMeta = () => ({
        stableThrough: null,
        historySource: "live",
        todayState: "live",
        lastScanAt: 1,
        warnings: [],
        unpricedModels: [],
        unpricedRecords: 0,
      });
      getStatbarSignals = () => ({
        burnRate: { costPerHour: 0, tokensPerHour: 0, windowMinutes: 60, recordsInWindow: 0 },
        cacheHitToday: { rate: 0, cacheReadTokens: 0, inputTokens: 0 },
        contextPressure: null,
        projectContextToday: [],
        pace: { multiple: null, typicalCostByNow: 0, actualCostByNow: 0, daysOfHistory: 0 },
        compactionToday: { cost: 0, tokens: 0, share: 0, events: 0 },
        subagentToday: { cost: 0, records: 0, share: 0 },
        reasoningToday: { tokens: 0, outputTokens: 0, share: 0, records: 0 },
        toolCallsToday: { byTool: [], totalCost: 0, callCount: 0, turnsWithTools: 0 },
        billingWindow: null,
        liveSession: null,
      });
      getCrossToolComparison = async () => ({
        todayActualCost: 0,
        todayTokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        projections: [],
      });
      getAgentMission = (opts?: { scope?: "today" | "recent" }) => agentMission(opts?.scope);
    },
  }));
  let handler: Handler | undefined;
  vi.doMock("node:http", () => ({
    createServer: (h: Handler) => {
      handler = h;
      const server = new EventEmitter() as EventEmitter & {
        listen: (...args: unknown[]) => void;
        close: () => void;
      };
      // The daemon publishes its token only after the HTTP port is bound.
      server.listen = (...args) => (args.at(-1) as () => void)();
      server.close = () => {};
      return server;
    },
  }));
  const sockets: EventEmitter[] = [];
  vi.doMock("ws", async () => {
    const real = await vi.importActual<typeof import("ws")>("ws");
    return {
      ...real,
      WebSocketServer: class extends real.WebSocketServer {
        constructor(options: import("ws").ServerOptions) {
          super({ ...options, port: 0 });
          sockets.push(this);
        }
      },
    };
  });
  vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args) => {
    errors.push(args.map(String).join(" "));
  });

  const server = await import("./server.js");
  cleanups.push(() => {
    vi.doUnmock("node:http");
    vi.doUnmock("node:child_process");
    vi.doUnmock("@sriinnu/tokmeter");
    vi.doUnmock("./protocol.js");
    vi.doUnmock("./identity.js");
    vi.doUnmock("ws");
  });
  cleanups.push(() => server.stopDaemon());
  server.startDaemon();
  // The HTTP API starts once the WebSocket server is listening.
  await once(sockets[0], "listening");
  expect(handler).toBeTypeOf("function");

  const authorization = `Bearer ${readFileSync(join(root, "daemon.token"), "utf8")}`;
  const wsAddr = (sockets[0] as unknown as { address: () => { port: number } }).address();
  async function requestJson(method: "GET" | "POST", url: string) {
    const headers: Record<string, string> = {};
    let body = "";
    let status = 200;
    await handler?.(
      { method, url, headers: { host: "127.0.0.1:9877", authorization } },
      {
        setHeader: (name: string, value: string) => {
          headers[name.toLowerCase()] = value;
        },
        writeHead: (code: number) => {
          status = code;
        },
        end: (result: string) => {
          body = result;
        },
      }
    );
    return { headers, body: JSON.parse(body), status };
  }
  const get = (url: string) => requestJson("GET", url);
  const post = (url: string) => requestJson("POST", url);

  return {
    root,
    handler,
    refresh,
    rebuildRecentDays,
    daily,
    errors,
    get,
    post,
    authorization,
    wsPort: wsAddr.port,
    nextDay,
  };
}

test("every HTTP response carries both API version headers and exposes both to browsers", async () => {
  const { root, handler, errors } = await apiFixture();
  // A CORS preflight and a request from a rebound host both precede route logic.
  for (const [method, host] of [
    ["OPTIONS", "127.0.0.1:9877"],
    ["GET", "evil.example"],
  ] as const) {
    const headers: Record<string, string> = {};
    const res = {
      setHeader: (k: string, v: string) => {
        headers[k.toLowerCase()] = v;
      },
      writeHead: () => {},
      end: () => {},
    };
    await handler?.(
      { method, url: "/api/ready", headers: { host, origin: "http://localhost" } },
      res
    );
    expect(headers["x-tokmeter-api"]).toBe("tokmeter-api/1");
    expect(headers["x-drishti-api"]).toBe("drishti-api/1");
    const exposed = headers["access-control-expose-headers"] ?? "";
    expect(exposed).toContain("X-Tokmeter-API");
    expect(exposed).toContain("X-Drishti-API");
    expect(exposed).toContain("X-Tokmeter-Computed-At");
    expect(exposed).toContain("X-Tokmeter-Refreshing");
    expect(exposed).toContain("X-Tokmeter-Refresh-Failed");
  }

  const request = async (method: string, url: string, authorization?: string) => {
    let status = 200;
    let body = "";
    await handler?.(
      { method, url, headers: { host: "127.0.0.1:9877", authorization } },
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
    return { status, body };
  };
  expect((await request("GET", "/api/ready")).status).toBe(200);
  expect(JSON.parse((await request("GET", "/api/ready")).body)).toHaveProperty("liveScanned");
  expect((await request("GET", "/api/diagnostics")).status).toBe(401);
  expect((await request("GET", "/api/live")).status).toBe(401);
  expect((await request("GET", "/api/summary")).status).toBe(401);
  expect((await request("POST", "/api/rescan")).status).toBe(401);
  const token = readFileSync(join(root, "daemon.token"), "utf8");
  // Deleting and restoring run only from the CLI or TUI, even with the token.
  for (const route of ["/api/cleanup/preview", "/api/cleanup/execute", "/api/restore"]) {
    expect((await request("POST", route, `Bearer ${token}`)).status, route).toBe(404);
  }
  const diagnostics = await request("GET", "/api/diagnostics", `Bearer ${token}`);
  expect(diagnostics.status).toBe(200);
  expect(JSON.parse(diagnostics.body)).toMatchObject({
    relay: {},
    coverage: [],
    readers: { cumulative: {} },
    refresh: { durationMs: { p95: expect.anything() } },
  });
  const live = await request("GET", "/api/live", `Bearer ${token}`);
  expect(live.status, errors.join("\n")).toBe(200);
  expect(JSON.parse(live.body)).toHaveProperty("aggregated");
}, 10_000);

test("daily history serves only completed scans while fresh reports wait for the same refresh", async () => {
  const { get, daily, refresh, errors } = await apiFixture();
  const original = await get("/api/daily?fresh=true");
  expect(original.body, errors.join("\n")).toEqual([daily]);
  expect(original.headers["x-tokmeter-refreshing"]).toBe("false");
  expect((await get("/api/daily?fresh=maybe")).status).toBe(400);
  const oldTime = Date.now();
  const now = vi.spyOn(Date, "now").mockReturnValue(oldTime + 13_000);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  refresh.mockImplementationOnce(async () => {
    daily.totalTokens = 55; // incomplete, in-place mutation
    await gate;
    daily.totalTokens = 84;
  });
  const during = await get("/api/daily");
  expect(during.headers["x-tokmeter-refreshing"]).toBe("true");
  expect(during.headers["x-tokmeter-computed-at"]).toBe(original.headers["x-tokmeter-computed-at"]);
  expect(during.body).toEqual(original.body);
  const summaryDuring = await get("/api/summary");
  expect(summaryDuring.status).toBe(200);
  expect(summaryDuring.headers["x-tokmeter-refreshing"]).toBe("true");
  expect(summaryDuring.headers["x-tokmeter-summary-source"]).toBe("live");
  const fresh = get("/api/daily?fresh=true");
  const second = await get("/api/daily");
  expect(second.body).toEqual(original.body);
  expect(refresh).toHaveBeenCalledTimes(1);
  release();
  const done = await fresh;
  expect(done.body[0].totalTokens).toBe(84);
  expect(done.headers["x-tokmeter-refreshing"]).toBe("false");
  expect(Number(done.headers["x-tokmeter-computed-at"])).toBe(oldTime + 13_000);

  now.mockReturnValue(oldTime + 26_000);
  refresh.mockImplementationOnce(async () => {
    daily.totalTokens = 10;
    throw new Error("reader failed");
  });
  await get("/api/daily");
  await vi.waitFor(async () => {
    const failed = await get("/api/daily");
    expect(failed.headers["x-tokmeter-refresh-failed"]).toBe("true");
    expect(failed.body).toEqual(done.body);
  });
  expect(refresh).toHaveBeenCalledTimes(2);
}, 10_000);

test("POST /api/rescan failure records X-Tokmeter-Refresh-Failed: true", async () => {
  const { get, post } = await apiFixture({
    rebuildRecentDays: async () => {
      throw new Error("rescan boom");
    },
  });
  expect((await get("/api/daily?fresh=true")).headers["x-tokmeter-refresh-failed"]).toBe("false");
  const started = await post("/api/rescan");
  expect(started.status).toBe(200);
  expect(started.body).toEqual({ ok: true, started: true });
  await vi.waitFor(async () => {
    const after = await get("/api/daily");
    expect(after.headers["x-tokmeter-refreshing"]).toBe("false");
    expect(after.headers["x-tokmeter-refresh-failed"]).toBe("true");
  });
}, 10_000);

test("POST /api/session-push enforces auth and returns 204 for valid pushes", async () => {
  const { root, handler } = await apiFixture();
  const token = readFileSync(join(root, "daemon.token"), "utf8");
  const sendPush = async (body: string, auth?: string) => {
    let status = 200;
    let out = "";
    const req = Object.assign(new EventEmitter(), {
      method: "POST",
      url: "/api/session-push",
      headers: { host: "127.0.0.1:9877", authorization: auth },
      destroy: () => {},
    });
    const res = {
      setHeader: () => {},
      writeHead: (code: number) => {
        status = code;
      },
      end: (chunk?: string) => {
        out = chunk ?? "";
      },
    };
    const done = handler?.(req, res);
    req.emit("data", Buffer.from(body));
    req.emit("end");
    await done;
    return { status, out };
  };
  const valid = JSON.stringify({
    session: { provider: "claude-code", sessionId: "s-http-1", model: "claude-sonnet-4-6" },
    cost: 0.5,
    tokens: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
  expect((await sendPush(valid)).status).toBe(401);
  expect((await sendPush("{bad", `Bearer ${token}`)).status).toBe(400);
  expect((await sendPush(valid, `Bearer ${token}`)).status).toBe(204);
}, 10_000);

test("daily history waits for a new local day before serving another snapshot", async () => {
  const { get, daily, refresh, nextDay } = await apiFixture();
  const prior = await get("/api/daily?fresh=true");
  expect(prior.body[0].date).toBe("2026-09-08");
  vi.spyOn(Date, "now").mockReturnValue(nextDay);
  refresh.mockImplementationOnce(async () => {
    await new Promise((resolve) => setImmediate(resolve));
    daily.date = "2026-09-09";
    daily.totalTokens = 7;
  });
  const result = await get("/api/daily");
  expect(result.body).toEqual([{ date: "2026-09-09", totalTokens: 7, cost: 0.25 }]);
  expect(result.headers["x-tokmeter-refreshing"]).toBe("false");
  expect(refresh).toHaveBeenCalledTimes(1);
}, 10_000);

test("live HTTP server serves /api/agents, /api/bar-snapshot.agents, and scoped /api/daily freshness headers", async () => {
  const { get } = await apiFixture();
  const scopedDaily = await get("/api/daily?project=alpha");
  expect(scopedDaily.status).toBe(200);
  expect(scopedDaily.headers["cache-control"]).toBe("no-store");
  expect(Number(scopedDaily.headers["x-tokmeter-computed-at"])).toBeGreaterThan(0);
  expect(scopedDaily.headers["x-tokmeter-refreshing"]).toBe("false");
  expect(scopedDaily.headers["x-tokmeter-refresh-failed"]).toBe("false");
  expect((await get("/api/daily?project=x&fresh=maybe")).status).toBe(400);

  const todayAgents = await get("/api/agents");
  expect(todayAgents.status).toBe(200);
  expect(todayAgents.body).toMatchObject({ scope: "today", totalCost: 0.25, totalResponses: 1 });

  const recentAgents = await get("/api/agents?scope=recent");
  expect(recentAgents.status).toBe(200);
  expect(recentAgents.body).toMatchObject({ scope: "recent", totalCost: 1.5, totalResponses: 3 });

  const badAgents = await get("/api/agents?scope=week");
  expect(badAgents.status).toBe(400);

  const snapshot = await get("/api/bar-snapshot");
  expect(snapshot.status).toBe(200);
  expect(snapshot.body.agents).toMatchObject({ scope: "today", totalCost: 0.25 });
}, 10_000);

test("POST /api/rescan reports refreshing while in flight and updates daily before emitting refresh_completed", async () => {
  let releaseRebuild!: () => void;
  const rebuildGate = new Promise<void>((resolve) => {
    releaseRebuild = resolve;
  });
  cleanups.push(() => releaseRebuild());
  const { get, post, refresh, rebuildRecentDays, daily, authorization, wsPort } = await apiFixture({
    rebuildRecentDays: async () => {
      await rebuildGate;
    },
  });

  // Warm the core so the post-rescan refresh emits refresh_completed rather than core_warmed.
  expect((await get("/api/daily?fresh=true")).body[0].totalTokens).toBe(42);

  const WebSocket = (await import("ws")).default;
  const client = new WebSocket(`ws://127.0.0.1:${wsPort}`, {
    headers: { Authorization: authorization },
  });
  cleanups.push(() => client.terminate());
  await once(client, "open");
  client.send(JSON.stringify({ type: "subscribe_events" }));
  const [ack] = await once(client, "message");
  expect(JSON.parse(ack.toString())).toMatchObject({ type: "ack", success: true });

  const refreshEvents: Array<{ event: string; dailyTokens: number }> = [];
  let onRefreshCompleted: (() => void) | null = null;
  const refreshEventPromise = new Promise<void>((resolve) => {
    onRefreshCompleted = resolve;
  });
  client.on("message", (frame) => {
    const parsed = JSON.parse(frame.toString()) as { type?: string; event?: string };
    if (parsed.type === "daemon_event" && parsed.event === "refresh_completed") {
      void get("/api/daily").then((res) => {
        refreshEvents.push({ event: parsed.event!, dailyTokens: res.body[0].totalTokens });
        onRefreshCompleted?.();
      });
    }
  });

  const started = await post("/api/rescan");
  expect(started.status).toBe(200);
  expect(started.body).toEqual({ ok: true, started: true });
  expect(rebuildRecentDays).toHaveBeenCalledTimes(1);

  const duplicate = await post("/api/rescan");
  expect(duplicate.status).toBe(200);
  expect(duplicate.body).toEqual({ ok: true, started: false, alreadyRunning: true });

  const dailyWhileRescan = await get("/api/daily");
  expect(dailyWhileRescan.headers["x-tokmeter-refreshing"]).toBe("true");
  expect(dailyWhileRescan.body[0].totalTokens).toBe(42);

  const scopedDailyWhileRescan = await get("/api/daily?project=alpha");
  expect(scopedDailyWhileRescan.headers["x-tokmeter-refreshing"]).toBe("true");

  const summaryWhileRescan = await get("/api/summary");
  expect(summaryWhileRescan.headers["x-tokmeter-refreshing"]).toBe("true");

  const snapWhileRescan = await get("/api/bar-snapshot");
  expect(snapWhileRescan.body.refreshing).toBe(true);
  expect(refreshEvents).toHaveLength(0);

  refresh.mockImplementationOnce(async () => {
    daily.totalTokens = 99;
  });
  releaseRebuild();
  await refreshEventPromise;
  await new Promise((resolve) => setTimeout(resolve, 40));

  expect(refreshEvents).toEqual([{ event: "refresh_completed", dailyTokens: 99 }]);
  await vi.waitFor(async () => {
    const afterDaily = await get("/api/daily");
    expect(afterDaily.headers["x-tokmeter-refreshing"]).toBe("false");
    expect(afterDaily.body[0].totalTokens).toBe(99);
    const afterSummary = await get("/api/summary");
    expect(afterSummary.headers["x-tokmeter-refreshing"]).toBe("false");
    const afterSnap = await get("/api/bar-snapshot");
    expect(afterSnap.body.refreshing).toBe(false);
  });
}, 10_000);

test("createDaemonTestHttpServer aligns /api/daily freshness headers and /api/agents across unscoped and scoped routes", async () => {
  vi.doUnmock("node:http");
  vi.doUnmock("@sriinnu/tokmeter");
  vi.doUnmock("./protocol.js");
  vi.doUnmock("./identity.js");
  vi.doUnmock("ws");
  vi.resetModules();
  const { request: httpRequest } = await import("node:http");
  const { createDaemonTestHttpServer } = await import("./server.js");
  const token = "d".repeat(64);
  const dailyEntry = { date: "2026-12-22", totalTokens: 150, cost: 0.75 };
  let refreshing = true;
  let refreshFailed = true;
  let computedAt = 1_764_003_600_123;

  const fakeCore = {
    getDailyBreakdown: () => [dailyEntry],
    getRecentRecords: () => [],
    getSummary: () => ({
      records: [],
      projects: [],
      models: [],
      daily: [dailyEntry],
      stats: {
        totalTokens: 150,
        totalCost: 0.75,
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalRecords: 1,
        projects: 1,
        models: 1,
        providers: 1,
        activeDays: 1,
        longestStreak: 1,
        firstUsed: 1,
        lastUsed: 1,
      },
      meta: {
        stableThrough: null,
        historySource: "live",
        todayState: "live",
        lastScanAt: 1,
        warnings: [],
        unpricedModels: [],
        unpricedRecords: 0,
      },
    }),
    getModelCosts: () => [],
    getAllProjects: () => [],
    getScanMeta: () => ({
      stableThrough: null,
      historySource: "live",
      todayState: "live",
      lastScanAt: 1,
      warnings: [],
      unpricedModels: [],
      unpricedRecords: 0,
    }),
    getStatbarSignals: () => ({
      burnRate: { costPerHour: 0, tokensPerHour: 0, windowMinutes: 60, recordsInWindow: 0 },
      cacheHitToday: { rate: 0, cacheReadTokens: 0, inputTokens: 0 },
      contextPressure: null,
      projectContextToday: [],
      pace: { multiple: null, typicalCostByNow: 0, actualCostByNow: 0, daysOfHistory: 0 },
      compactionToday: { cost: 0, tokens: 0, share: 0, events: 0 },
      subagentToday: { cost: 0, records: 0, share: 0 },
      reasoningToday: { tokens: 0, outputTokens: 0, share: 0, records: 0 },
      toolCallsToday: { byTool: [], totalCost: 0, callCount: 0, turnsWithTools: 0 },
      billingWindow: null,
      liveSession: null,
    }),
    getCrossToolComparison: async () => ({
      todayActualCost: 0,
      todayTokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      projections: [],
    }),
    getAgentMission: (opts?: { scope?: "today" | "recent" }) => ({
      scope: opts?.scope ?? "today",
      computedAt,
      totalCost: opts?.scope === "recent" ? 2.5 : 0.75,
      totalTokens: opts?.scope === "recent" ? 400 : 150,
      totalResponses: opts?.scope === "recent" ? 4 : 1,
      subagentCost: 0.25,
      subagentShare: opts?.scope === "recent" ? 0.1 : 1 / 3,
      nodes: [],
    }),
  } as never;

  const server = createDaemonTestHttpServer(fakeCore, token, {
    quotas: [],
    dailyHeaders: {
      computedAt: () => computedAt,
      refreshing: () => refreshing,
      refreshFailed: () => refreshFailed,
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  );

  const addr = server.address() as { port: number };
  const fetchPath = (path: string) =>
    new Promise<{
      status: number;
      headers: Record<string, string | string[] | undefined>;
      body: unknown;
    }>((resolve, reject) => {
      const req = httpRequest(
        `http://127.0.0.1:${addr.port}${path}`,
        { method: "GET", headers: { Authorization: `Bearer ${token}` } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            });
          });
        }
      );
      req.on("error", reject);
      req.end();
    });

  const unscopedInFlight = await fetchPath("/api/daily");
  expect(unscopedInFlight.status).toBe(200);
  expect(unscopedInFlight.headers["cache-control"]).toBe("no-store");
  expect(unscopedInFlight.headers["x-tokmeter-computed-at"]).toBe(String(computedAt));
  expect(unscopedInFlight.headers["x-tokmeter-refreshing"]).toBe("true");
  expect(unscopedInFlight.headers["x-tokmeter-refresh-failed"]).toBe("true");
  expect(unscopedInFlight.headers["access-control-expose-headers"]).toContain(
    "X-Tokmeter-Computed-At, X-Tokmeter-Refreshing, X-Tokmeter-Refresh-Failed"
  );

  const scopedInFlight = await fetchPath("/api/daily?project=alpha");
  expect(scopedInFlight.status).toBe(200);
  expect(scopedInFlight.headers["cache-control"]).toBe("no-store");
  expect(scopedInFlight.headers["x-tokmeter-computed-at"]).toBe(String(computedAt));
  expect(scopedInFlight.headers["x-tokmeter-refreshing"]).toBe("true");
  expect(scopedInFlight.headers["x-tokmeter-refresh-failed"]).toBe("true");

  refreshing = false;
  refreshFailed = false;
  computedAt = 1_764_003_700_456;
  const freshRecovered = await fetchPath("/api/daily?fresh=true");
  expect(freshRecovered.status).toBe(200);
  expect(freshRecovered.headers["x-tokmeter-computed-at"]).toBe(String(computedAt));
  expect(freshRecovered.headers["x-tokmeter-refreshing"]).toBe("false");
  expect(freshRecovered.headers["x-tokmeter-refresh-failed"]).toBe("false");

  expect((await fetchPath("/api/daily?fresh=invalid")).status).toBe(400);
  expect((await fetchPath("/api/daily?project=x&fresh=maybe")).status).toBe(400);

  const agentsDefault = await fetchPath("/api/agents");
  expect(agentsDefault.status).toBe(200);
  expect(agentsDefault.body).toMatchObject({ scope: "today", totalCost: 0.75 });

  const agentsRecent = await fetchPath("/api/agents?scope=recent");
  expect(agentsRecent.status).toBe(200);
  expect(agentsRecent.body).toMatchObject({ scope: "recent", totalCost: 2.5 });

  expect((await fetchPath("/api/agents?scope=all")).status).toBe(400);

  const snap = await fetchPath("/api/bar-snapshot");
  expect(snap.status).toBe(200);
  expect((snap.body as { agents?: { scope: string; totalCost: number } }).agents).toMatchObject({
    scope: "today",
    totalCost: 0.75,
  });
}, 10_000);
