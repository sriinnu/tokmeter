import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

const cleanups: Array<() => void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups.length = 0;
  await new Promise((resolve) => setTimeout(resolve, 20));
  vi.restoreAllMocks();
  vi.resetModules();
});

type Handler = (req: unknown, res: unknown) => Promise<void>;

async function apiFixture() {
  const nextDay = Date.now() + 86_400_000;
  const refresh = vi.fn(async () => {});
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
  vi.doMock("./identity.js", async () => ({
    ...(await vi.importActual<object>("./identity.js")),
    readProcessEvidence: () => ({ startedAt: "fixture lifetime", command: "fixture daemon" }),
  }));
  vi.doMock("@sriinnu/tokmeter", () => ({
    getReaderMetrics: () => ({}),
    nullMap: () => Object.create(null),
    readCoverageReports: async () => [],
    relayIssues: () => new Map(),
    loadConfig: () => ({ daemon: { antigravityLivePolling: false } }),
    localDateKey: (at = Date.now()) => (at >= nextDay ? "2026-09-09" : "2026-09-08"),
    pollAntigravityLiveStatus: vi.fn(),
    refreshKoshaRegistry: vi.fn(),
    TokmeterCore: class {
      async scan() {}
      refreshToday = refresh;
      getAliases = () => ({});
      getDailyBreakdown = () => [daily];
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
  cleanups.push(() => server.stopDaemon());
  server.startDaemon();
  // The HTTP API starts once the WebSocket server is listening.
  await once(sockets[0], "listening");
  expect(handler).toBeTypeOf("function");

  const authorization = `Bearer ${readFileSync(join(root, "daemon.token"), "utf8")}`;
  async function get(url: string) {
    const headers: Record<string, string> = {};
    let body = "";
    let status = 200;
    await handler?.(
      { method: "GET", url, headers: { host: "127.0.0.1:9877", authorization } },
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

  return { root, handler, refresh, daily, errors, get, nextDay };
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
