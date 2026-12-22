import { EventEmitter, once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import WebSocket from "ws";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups.length = 0;
  await new Promise((resolve) => setTimeout(resolve, 20));
  vi.restoreAllMocks();
  vi.resetModules();
});

async function startTestDaemon(scanIntervalSeconds = 120, scan = async () => {}) {
  const root = mkdtempSync(join(tmpdir(), "drishti-start-race-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  // Reserve an ephemeral test port, never either production daemon port.
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("missing test port");
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve()))
  );
  const files = {
    DAEMON_STATE_DIR: root,
    DAEMON_PID_FILE: join(root, "daemon.pid"),
    DAEMON_IDENTITY_FILE: join(root, "identity.json"),
    DAEMON_TOKEN_FILE: join(root, "daemon.token"),
    DAEMON_STATE_FILE: join(root, "state.json"),
    LEGACY_DAEMON_PID_FILE: join(root, "legacy.pid"),
    LEGACY_DAEMON_TOKEN_FILE: join(root, "legacy.token"),
  };
  vi.doMock("./protocol.js", () => ({
    ...files,
    DAEMON_PORT: port,
    DAEMON_HOST: "127.0.0.1",
    DAEMON_URL: `ws://127.0.0.1:${port}`,
  }));
  vi.doMock("node:os", async () => ({
    ...(await vi.importActual<object>("node:os")),
    setPriority: vi.fn(),
  }));
  vi.doMock("./identity.js", async () => ({
    ...(await vi.importActual<object>("./identity.js")),
    readProcessEvidence: () => ({ startedAt: "fixture lifetime", command: "fixture daemon" }),
  }));
  const refreshToday = vi.fn(async () => {});
  vi.doMock("@sriinnu/tokmeter", () => ({
    getReaderMetrics: () => ({}),
    nullMap: () => Object.create(null),
    readCoverageReports: async () => [],
    relayIssues: () => new Map(),
    loadConfig: () => ({ daemon: { antigravityLivePolling: false, scanIntervalSeconds } }),
    localDateKey: () => "2026-09-08",
    pollAntigravityLiveStatus: vi.fn(),
    refreshKoshaRegistry: vi.fn(),
    TokmeterCore: class {
      getDailyBreakdown = () => [];
      getAliases = () => ({});
      scan = scan;
      refreshToday = refreshToday;
    },
  }));
  // The real WebSocket bind is under test. HTTP, scans, priority, and paths are fixtures.
  vi.doMock("node:http", () => ({
    createServer: () => {
      const server = new EventEmitter() as EventEmitter & {
        listen: (...args: unknown[]) => void;
        close: () => void;
      };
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
          super(options);
          sockets.push(this);
        }
      },
    };
  });
  const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  writeFileSync(files.DAEMON_TOKEN_FILE, "old fixture token");
  const symlinkTarget = join(root, "must-not-be-overwritten");
  writeFileSync(symlinkTarget, "owner data");
  symlinkSync(symlinkTarget, files.LEGACY_DAEMON_PID_FILE);
  const winner = await import("./server.js");
  cleanups.push(() => winner.stopDaemon());
  winner.startDaemon();
  expect(readFileSync(files.DAEMON_TOKEN_FILE, "utf8")).toBe("old fixture token");
  expect(existsSync(files.DAEMON_PID_FILE)).toBe(false);
  await once(sockets[0], "listening");
  const token = readFileSync(files.DAEMON_TOKEN_FILE, "utf8");
  return { winner, token, files, sockets, port, symlinkTarget, exit, refreshToday };
}

test("the daemon keeps its inherited priority for interactive bar and status line reads", async () => {
  await startTestDaemon();
  expect((await import("node:os")).setPriority).not.toHaveBeenCalled();
});

test("a competing bind cannot replace or remove the winner's token and identity", async () => {
  const { token, files, sockets, port, symlinkTarget, exit } = await startTestDaemon();
  const identity = readFileSync(files.DAEMON_IDENTITY_FILE, "utf8");
  expect(token).not.toBe("old fixture token");
  expect(readFileSync(symlinkTarget, "utf8")).toBe("owner data");
  expect(readFileSync(files.LEGACY_DAEMON_PID_FILE, "utf8")).toBe(String(process.pid));

  const canConnect = (authorization?: string, origin?: string) =>
    new Promise<boolean>((resolve) => {
      const client = new WebSocket(`ws://127.0.0.1:${port}`, {
        headers: authorization ? { Authorization: authorization } : {},
        ...(origin ? { origin } : {}),
      });
      const timer = setTimeout(() => {
        client.terminate();
        resolve(false);
      }, 1000);
      client.once("open", () => {
        clearTimeout(timer);
        client.close();
        resolve(true);
      });
      client.once("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
  expect(await canConnect()).toBe(false);
  expect(await canConnect("Bearer wrong")).toBe(false);
  expect(await canConnect(`Bearer ${token}`, "https://evil.example")).toBe(false);
  expect(await canConnect(`Bearer ${token}`)).toBe(true);

  vi.resetModules();
  const loser = await import("./server.js");
  cleanups.push(() => loser.stopDaemon());
  loser.startDaemon();
  await once(sockets[1], "error");
  expect(exit).toHaveBeenCalledWith(0);
  loser.stopDaemon();
  expect(readFileSync(files.DAEMON_TOKEN_FILE, "utf8")).toBe(token);
  expect(readFileSync(files.DAEMON_IDENTITY_FILE, "utf8")).toBe(identity);
  expect(readFileSync(files.DAEMON_PID_FILE, "utf8")).toBe(String(process.pid));
}, 10_000);

async function subscriptionFixture(intervalSeconds: number, scan?: () => Promise<void>) {
  const { winner, token, port, sockets, refreshToday } = await startTestDaemon(
    intervalSeconds,
    scan
  );
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  cleanups.push(() => vi.useRealTimers());
  const subscribe = async () => {
    const connected = once(sockets[0], "connection");
    const client = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    cleanups.push(() => client.terminate());
    await once(client, "open");
    client.send(JSON.stringify({ type: "subscribe_events" }));
    const [ack] = await once(client, "message");
    expect(JSON.parse(ack.toString())).toMatchObject({ type: "ack", success: true });
    const [peer] = await connected;
    return {
      client,
      disconnect: async () => {
        const closed = once(peer, "close");
        client.close();
        await closed;
      },
    };
  };
  return { winner, refreshToday, subscribe };
}

test("subscribers share automatic usage scans without an HTTP poll or Antigravity", async () => {
  const { winner, refreshToday, subscribe } = await subscriptionFixture(120);
  const first = await subscribe();
  const second = await subscribe();
  const event = once(first.client, "message");
  await vi.advanceTimersByTimeAsync(119_999);
  expect(refreshToday).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(refreshToday).toHaveBeenCalledTimes(1);
  const [frame] = await event;
  expect(JSON.parse(frame.toString())).toMatchObject({
    type: "daemon_event",
    event: "refresh_completed",
  });
  await second.disconnect();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(refreshToday).toHaveBeenCalledTimes(2);
  await first.disconnect();
  await vi.advanceTimersByTimeAsync(240_000);
  expect(refreshToday).toHaveBeenCalledTimes(2);
  await subscribe();
  winner.stopDaemon();
  await vi.advanceTimersByTimeAsync(240_000);
  expect(refreshToday).toHaveBeenCalledTimes(2);
}, 10_000);

test("automatic scans share in-flight work and retry after the failure backoff", async () => {
  const { subscribe, refreshToday } = await subscriptionFixture(10);
  const { client, disconnect } = await subscribe();
  let resolve!: () => void;
  refreshToday.mockImplementationOnce(
    () =>
      new Promise<void>((done) => {
        resolve = done;
      })
  );
  const event = once(client, "message");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(refreshToday).toHaveBeenCalledTimes(1);
  resolve();
  await event;
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  refreshToday.mockRejectedValueOnce(new Error("scan failed"));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(error).toHaveBeenCalledWith("Background today refresh failed:", "scan failed");
  expect(refreshToday).toHaveBeenCalledTimes(2);
  const recovered = once(client, "message");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(refreshToday).toHaveBeenCalledTimes(3);
  const [frame] = await recovered;
  expect(JSON.parse(frame.toString()).event).toBe("refresh_completed");
  await disconnect();
}, 10_000);

test("subscribers back off after a failed cold start and recover without HTTP", async () => {
  const scan = vi.fn(async () => {}).mockRejectedValueOnce(new Error("cold scan failed"));
  const { subscribe } = await subscriptionFixture(10, scan);
  const { client, disconnect } = await subscribe();
  expect(scan).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(scan).toHaveBeenCalledTimes(1);
  const warmed = once(client, "message");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(scan).toHaveBeenCalledTimes(2);
  const [frame] = await warmed;
  expect(JSON.parse(frame.toString()).event).toBe("core_warmed");
  await disconnect();
}, 10_000);

test("a held HTTP port stops startup before any token, pid or identity is published", async () => {
  const root = mkdtempSync(join(tmpdir(), "drishti-http-squat-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    DAEMON_STATE_DIR: root,
    DAEMON_PID_FILE: join(root, "daemon.pid"),
    DAEMON_IDENTITY_FILE: join(root, "identity.json"),
    DAEMON_TOKEN_FILE: join(root, "daemon.token"),
    DAEMON_STATE_FILE: join(root, "state.json"),
    LEGACY_DAEMON_PID_FILE: join(root, "legacy.pid"),
    LEGACY_DAEMON_TOKEN_FILE: join(root, "legacy.token"),
  };
  vi.doMock("./protocol.js", () => ({
    ...files,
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
    localDateKey: () => "2026-09-08",
    pollAntigravityLiveStatus: vi.fn(),
    refreshKoshaRegistry: vi.fn(),
    TokmeterCore: class {
      getDailyBreakdown = () => [];
      getAliases = () => ({});
      async scan() {}
    },
  }));
  // Another process owns the HTTP port: listen() fails with EADDRINUSE.
  vi.doMock("node:http", () => ({
    createServer: () => {
      const server = new EventEmitter() as EventEmitter & {
        listen: (...args: unknown[]) => void;
        close: () => void;
      };
      server.listen = () => {
        setImmediate(() =>
          server.emit(
            "error",
            Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" })
          )
        );
      };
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
  const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args) => {
    errors.push(args.map(String).join(" "));
  });
  // Capture the delayed exit instead of waiting a minute for it.
  const realSetTimeout = globalThis.setTimeout;
  const delayed: Array<() => void> = [];
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: (...args: unknown[]) => void,
    ms?: number,
    ...rest: unknown[]
  ) => {
    if (ms === 60_000) {
      delayed.push(fn);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(() => fn(...rest), ms);
  }) as typeof setTimeout);
  const previousExitCode = process.exitCode;
  cleanups.push(() => {
    process.exitCode = previousExitCode;
  });

  const server = await import("./server.js");
  cleanups.push(() => server.stopDaemon());
  server.startDaemon();
  await once(sockets[0], "listening");
  await new Promise((resolve) => realSetTimeout(resolve, 20));

  for (const f of Object.values(files).filter((f) => f !== root)) {
    expect(existsSync(f), f).toBe(false);
  }
  expect(errors.join("\n")).toMatch(/already in use by another process.*no auth token/s);
  expect(process.exitCode).toBe(1);
  // Exit is non-zero (a supervisor sees a failure) but spaced out, not a tight loop.
  expect(delayed).toHaveLength(1);
  delayed[0]();
  expect(exit).toHaveBeenCalledWith(1);
}, 10_000);

test("stopDaemon drains active refresh work and awaits in-flight flushRecordCacheAsync and flushRecordCacheWrites", async () => {
  const root = mkdtempSync(join(tmpdir(), "tokmeter-stop-drain-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));

  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("missing test port");
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve()))
  );

  const files = {
    DAEMON_STATE_DIR: root,
    DAEMON_PID_FILE: join(root, "daemon.pid"),
    DAEMON_IDENTITY_FILE: join(root, "identity.json"),
    DAEMON_TOKEN_FILE: join(root, "daemon.token"),
    DAEMON_STATE_FILE: join(root, "state.json"),
    LEGACY_DAEMON_PID_FILE: join(root, "legacy.pid"),
    LEGACY_DAEMON_TOKEN_FILE: join(root, "legacy.token"),
  };
  vi.doMock("./protocol.js", () => ({
    ...files,
    DAEMON_PORT: port,
    DAEMON_HOST: "127.0.0.1",
    DAEMON_URL: `ws://127.0.0.1:${port}`,
  }));
  vi.doMock("./identity.js", async () => ({
    ...(await vi.importActual<object>("./identity.js")),
    readProcessEvidence: () => ({ startedAt: "fixture lifetime", command: "fixture daemon" }),
  }));

  let releaseFlush!: () => void;
  const flushGate = new Promise<void>((resolve) => {
    releaseFlush = resolve;
  });
  let releaseWrites!: () => void;
  const writesGate = new Promise<void>((resolve) => {
    releaseWrites = resolve;
  });
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  cleanups.push(() => {
    releaseRefresh();
    releaseFlush();
    releaseWrites();
  });

  const events: string[] = [];
  const flushRecordCacheAsync = vi.fn(async () => {
    events.push("flushAsync:start");
    await flushGate;
    events.push("flushAsync:end");
  });
  const flushRecordCacheWrites = vi.fn(async () => {
    events.push("flushWrites:start");
    await writesGate;
    events.push("flushWrites:end");
  });

  vi.doMock("@sriinnu/tokmeter", () => ({
    getReaderMetrics: () => ({}),
    nullMap: () => Object.create(null),
    readCoverageReports: async () => [],
    relayIssues: () => new Map(),
    loadConfig: () => ({ daemon: { antigravityLivePolling: false, scanIntervalSeconds: 60 } }),
    localDateKey: () => "2026-12-22",
    pollAntigravityLiveStatus: vi.fn(),
    refreshKoshaRegistry: vi.fn(),
    flushRecordCacheWrites,
    TokmeterCore: class {
      getDailyBreakdown = () => [];
      getAliases = () => ({});
      scan = vi.fn(async () => {
        events.push("scan:start");
        await refreshGate;
        events.push("scan:end");
      });
      refreshToday = vi.fn(async () => {});
      flushRecordCacheAsync = flushRecordCacheAsync;
    },
  }));

  vi.doMock("node:http", () => ({
    createServer: () => {
      const server = new EventEmitter() as EventEmitter & {
        listen: (...args: unknown[]) => void;
        close: (cb?: () => void) => void;
        closeAllConnections: () => void;
        listening: boolean;
      };
      server.listening = false;
      server.listen = (...args) => {
        server.listening = true;
        (args.at(-1) as () => void)();
      };
      server.closeAllConnections = () => {};
      server.close = (cb) => {
        server.listening = false;
        cb?.();
      };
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
          super(options);
          sockets.push(this);
        }
      },
    };
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  const server = await import("./server.js");
  cleanups.push(() => server.stopDaemon());
  server.startDaemon();
  await once(sockets[0], "listening");
  await vi.waitFor(() => expect(events).toContain("scan:start"));

  let stopped = false;
  const stopPromise = Promise.all([server.stopDaemon(), server.stopDaemon()]).then(() => {
    stopped = true;
  });

  await Promise.resolve();
  expect(stopped).toBe(false);

  releaseRefresh();
  await vi.waitFor(() => expect(events).toContain("flushAsync:start"));
  expect(stopped).toBe(false);

  releaseFlush();
  await vi.waitFor(() => expect(events).toContain("flushWrites:start"));
  expect(stopped).toBe(false);

  releaseWrites();
  await stopPromise;
  expect(stopped).toBe(true);
  expect(events).toEqual([
    "scan:start",
    "scan:end",
    "flushAsync:start",
    "flushAsync:end",
    "flushWrites:start",
    "flushWrites:end",
  ]);
  expect(flushRecordCacheAsync).toHaveBeenCalledTimes(1);
  expect(flushRecordCacheWrites).toHaveBeenCalledTimes(1);
  expect(existsSync(files.DAEMON_PID_FILE)).toBe(false);
  expect(existsSync(files.DAEMON_TOKEN_FILE)).toBe(false);
}, 10_000);

test("idle daemon skips state writes and broadcast reuses a single baseAggregated snapshot without mutation", async () => {
  // Install fake timers before startTestDaemon so saveStateInterval and cleanupInterval use them.
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  cleanups.push(() => vi.useRealTimers());
  const { winner, token, port, files } = await startTestDaemon(120);
  const { SessionManager } = await import("./session.js");
  const aggSpy = vi.spyOn(SessionManager.prototype, "getAggregated");

  // Idle ticks do not write state.json when nothing mutated.
  await vi.advanceTimersByTimeAsync(30_000);
  expect(existsSync(files.DAEMON_STATE_FILE)).toBe(false);

  const connect = async () => {
    const client = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    cleanups.push(() => client.terminate());
    await once(client, "open");
    const broadcasts: Array<{
      aggregated: { sessions: number; totalCost: number; byProvider: Array<{ cost: number }> };
    }> = [];
    client.on("message", (frame) => {
      const parsed = JSON.parse(frame.toString()) as {
        type?: string;
        aggregated?: { sessions: number; totalCost: number; byProvider: Array<{ cost: number }> };
      };
      if (parsed.type === "broadcast" && parsed.aggregated) {
        broadcasts.push({ aggregated: parsed.aggregated });
      }
    });
    return { client, broadcasts };
  };

  const c1 = await connect();
  const c2 = await connect();

  c1.client.send(
    JSON.stringify({
      type: "update",
      session: { provider: "claude-code", sessionId: "s1", model: "claude-sonnet-4-5" },
      cost: 1.5,
      tokens: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    })
  );
  c2.client.send(
    JSON.stringify({
      type: "update",
      session: { provider: "codex", sessionId: "s2", model: "gpt-5" },
      cost: 1.0,
      tokens: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
    })
  );
  await vi.waitFor(() => {
    expect(c1.broadcasts.length).toBeGreaterThanOrEqual(1);
    expect(c2.broadcasts.length).toBeGreaterThanOrEqual(1);
  });

  // Dirty state persists on the next 10s tick, then stops rewriting while idle.
  await vi.advanceTimersByTimeAsync(10_000);
  expect(existsSync(files.DAEMON_STATE_FILE)).toBe(true);
  unlinkSync(files.DAEMON_STATE_FILE);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(existsSync(files.DAEMON_STATE_FILE)).toBe(false);

  // Jump past LIVE_IDLE_MS without triggering cleanupStale so s2 is non-live during broadcast.
  vi.setSystemTime(Date.now() + 6 * 60_000);
  c1.broadcasts.length = 0;
  c2.broadcasts.length = 0;
  aggSpy.mockClear();
  c1.client.send(
    JSON.stringify({
      type: "update",
      session: { provider: "claude-code", sessionId: "s1", model: "claude-sonnet-4-5" },
      cost: 1.5,
      tokens: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    })
  );
  await vi.waitFor(() => {
    expect(c1.broadcasts).toHaveLength(1);
    expect(c2.broadcasts).toHaveLength(1);
  });

  expect(aggSpy).toHaveBeenCalledTimes(1);
  expect(c1.broadcasts[0].aggregated.sessions).toBe(1);
  expect(c1.broadcasts[0].aggregated.totalCost).toBeCloseTo(1.5, 6);
  expect(c2.broadcasts[0].aggregated.sessions).toBe(2);
  expect(c2.broadcasts[0].aggregated.totalCost).toBeCloseTo(2.5, 6);

  // Stopping after dirtying state flushes the final update.
  await winner.stopDaemon();
  expect(existsSync(files.DAEMON_STATE_FILE)).toBe(true);
}, 10_000);
