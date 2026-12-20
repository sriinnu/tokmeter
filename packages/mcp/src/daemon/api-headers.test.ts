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

test("every HTTP response carries both API version headers and exposes both to browsers", async () => {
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
    readCoverageReports: async () => [],
    relayIssues: () => new Map(),
    loadConfig: () => ({ daemon: { antigravityLivePolling: false } }),
    localDateKey: () => "2026-09-08",
    pollAntigravityLiveStatus: vi.fn(),
    refreshKoshaRegistry: vi.fn(),
    TokmeterCore: class {
      async scan() {}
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

  // A CORS preflight and a request from a rebound host: both answer before
  // any route logic, and both must still carry the version headers.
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
