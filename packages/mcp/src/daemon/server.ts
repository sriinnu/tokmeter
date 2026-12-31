/**
 * Tokmeter daemon — WebSocket server for cross-provider aggregation
 *
 * Provides real-time token/cost aggregation across multiple AI coding assistants.
 * Each provider's statusline connects, reports session data, and receives
 * aggregated totals from all active sessions.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import type { IncomingMessage } from "node:http";
import { ensureCursorHook, loadConfig, pollAntigravityLiveStatus } from "@sriinnu/tokmeter";
import { WebSocket, WebSocketServer } from "ws";
import {
  closeHttpApi,
  getWarmHttpCoreEntry,
  HTTP_PORT,
  refreshSubscribedCore,
  startHttpApi,
  warmHttpCore,
} from "./http-api.js";
import {
  clearAuthToken,
  getAuthToken,
  initAuthToken,
  isAllowedHttpHost,
  isValidAuthHeader,
  writeSecretFile,
} from "./http-auth.js";
import { captureDaemonIdentity, inspectDaemon, readProcessEvidence } from "./identity.js";
import { capDaemonLogs, LOG_CAP_CHECK_MS } from "./log-cap.js";
import type {
  BroadcastMessage,
  ClientMessage,
  DaemonEventKind,
  ServerMessage,
} from "./protocol.js";
import {
  DAEMON_HOST,
  DAEMON_IDENTITY_FILE,
  DAEMON_PID_FILE,
  DAEMON_PORT,
  DAEMON_STATE_DIR,
  DAEMON_STATE_FILE,
  DAEMON_TOKEN_FILE,
  DAEMON_URL,
  LEGACY_DAEMON_PID_FILE,
  LEGACY_DAEMON_TOKEN_FILE,
} from "./protocol.js";
import { SessionManager } from "./session.js";
import { sessionLedgerForTranscript } from "./snapshots.js";

export { runDaemonCLI, waitForDaemonExit } from "./cli-commands.js";
export {
  computeStatsFloor,
  computeTodayFloor,
  type StatsFloor,
  type TodayTotals,
  todayTotalsFrom,
} from "./floors.js";
export {
  createDaemonTestHttpServer,
  type DailyFreshnessHeaderOptions,
  type TestDailyHeaderOptions,
} from "./http-api.js";
export { isAllowedHttpHost, isValidAuthHeader } from "./http-auth.js";
export {
  executeScopedRoute,
  parseAgentsScopeQuery,
  parseDaemonScopeQuery,
  type ScopedRouteResult,
} from "./scoped-routes.js";
export {
  type BarSnapshotResponse,
  buildBarSnapshot,
  buildStatuslineContext,
  type StatuslineContextResponse,
} from "./snapshots.js";

// ─── Server State ───────────────────────────────────────────────────────

let wss: WebSocketServer | null = null;
let sessionManager: SessionManager | null = null;
let cleanupInterval: ReturnType<typeof setInterval> | null = null;
let saveStateInterval: ReturnType<typeof setInterval> | null = null;
let antigravityLivePollInterval: ReturnType<typeof setInterval> | null = null;
let subscriberRefreshInterval: ReturnType<typeof setInterval> | null = null;
let cursorHookInterval: ReturnType<typeof setInterval> | null = null;
let logCapInterval: ReturnType<typeof setInterval> | null = null;
let _ownsDaemonState = false;
let _stopInFlight: Promise<void> | null = null;
let stateDirty = false;

/** How often the daemon re-checks the Cursor hook (it also checks at start). */
const CURSOR_HOOK_CHECK_MS = 24 * 60 * 60 * 1000;
const HTTP_BIND_FAILURE_EXIT_DELAY_MS = 60_000;

async function keepCursorHook(): Promise<void> {
  if (process.env.VITEST) return;
  const result = await ensureCursorHook({ enabled: loadConfig().daemon.cursorHook });
  if (result.action === "installed" || result.action === "refreshed") {
    console.log(
      `【♾️】 Cursor hook ${result.action}: Cursor turns' token usage is now recorded. ` +
        "Remove with `tokmeter cursor-hook uninstall` or daemon.cursorHook=false."
    );
  } else if (result.action === "skipped" && result.reason === "removed-by-hand") {
    console.log("【♾️】 Cursor hook was removed from hooks.json by hand; leaving it off.");
  } else if (result.action === "error") {
    console.error(`Cursor hook check failed: ${result.message}`);
  }
}

/**
 * Allow a WebSocket handshake only from a localhost origin or from a native
 * client that sends no Origin header (the bar app, CLI).
 */
export function isAllowedWsOrigin(origin?: string): boolean {
  if (!origin) return true;
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);
}

// Client tracking: WebSocket -> most-recent { provider, sessionId }
const clientSessions = new Map<WebSocket, { provider: string; sessionId: string }>();
const clientTouched = new Map<WebSocket, Map<string, { provider: string; sessionId: string }>>();
const eventSubscribers = new Set<WebSocket>();
const MAX_WS_CLIENTS = 128;
const MAX_SESSIONS_PER_CLIENT = 64;
const touchedKey = (provider: string, sessionId: string) => JSON.stringify([provider, sessionId]);

function readScanIntervalSeconds(): number {
  const raw = loadConfig().daemon?.scanIntervalSeconds;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 60;
}

function syncSubscriberRefresh(): void {
  if (eventSubscribers.size === 0) {
    if (subscriberRefreshInterval) clearInterval(subscriberRefreshInterval);
    subscriberRefreshInterval = null;
  } else if (!subscriberRefreshInterval) {
    const intervalMs = readScanIntervalSeconds() * 1000;
    subscriberRefreshInterval = setInterval(() => refreshSubscribedCore(intervalMs), intervalMs);
    subscriberRefreshInterval.unref?.();
  }
}

function broadcastDaemonEvent(event: DaemonEventKind, computedAt: number, localDate: string): void {
  if (eventSubscribers.size === 0) return;
  const msg: ServerMessage = { type: "daemon_event", event, computedAt, localDate };
  for (const ws of eventSubscribers) {
    if (ws.readyState === WebSocket.OPEN) {
      send(ws, msg);
    }
  }
}

function canTrackTouched(ws: WebSocket, provider: string, sessionId: string): boolean {
  const touched = clientTouched.get(ws);
  return (
    !touched ||
    touched.has(touchedKey(provider, sessionId)) ||
    touched.size < MAX_SESSIONS_PER_CLIENT
  );
}

function trackTouched(ws: WebSocket, provider: string, sessionId: string): void {
  let set = clientTouched.get(ws);
  if (!set) {
    set = new Map();
    clientTouched.set(ws, set);
  }
  set.set(touchedKey(provider, sessionId), { provider, sessionId });
}

function refuseStartup(err: Error & { code?: string }): void {
  console.error(
    err.code === "EADDRINUSE"
      ? `HTTP API port ${DAEMON_HOST}:${HTTP_PORT} is already in use by another process. ` +
          "Refusing to start: no auth token was written. Free the port " +
          `(\`lsof -nP -iTCP:${HTTP_PORT} -sTCP:LISTEN\`) and start the daemon again.`
      : `HTTP API could not bind ${DAEMON_HOST}:${HTTP_PORT} (${err.message}). ` +
          "Refusing to start: no auth token was written."
  );
  stopDaemon();
  process.exitCode = 1;
  setTimeout(() => process.exit(1), HTTP_BIND_FAILURE_EXIT_DELAY_MS);
}

// ─── Main Server ────────────────────────────────────────────────────────

export function startDaemon(): void {
  if (wss) {
    console.log("Daemon already running");
    return;
  }

  capDaemonLogs(DAEMON_STATE_DIR);

  sessionManager = new SessionManager();

  wss = new WebSocketServer({
    port: DAEMON_PORT,
    host: DAEMON_HOST,
    maxPayload: 65_536,
    verifyClient: ({ origin, req }: { origin?: string; req: IncomingMessage }) =>
      Boolean(req.headers.host) &&
      isAllowedHttpHost(req.headers.host) &&
      isAllowedWsOrigin(origin) &&
      isValidAuthHeader(req.headers.authorization, getAuthToken()),
  });

  wss.on("listening", () => {
    const evidence = readProcessEvidence(process.pid);
    if (!evidence) {
      console.error("Cannot verify this daemon process; refusing to publish credentials");
      stopDaemon();
      process.exitCode = 1;
      return;
    }
    startHttpApi({
      getSessionManager: () => sessionManager,
      onListening: () => publishAndRun(evidence),
      onBindError: (err) => refuseStartup(err),
      onCoreEvent: broadcastDaemonEvent,
      onSessionPush: () => {
        stateDirty = true;
        broadcast();
      },
    });
  });

  const publishAndRun = (evidence: NonNullable<ReturnType<typeof readProcessEvidence>>) => {
    if (!wss) return;
    _ownsDaemonState = true;
    initAuthToken();
    writeSecretFile(
      DAEMON_IDENTITY_FILE,
      JSON.stringify(captureDaemonIdentity(process.pid, evidence))
    );
    console.log(`【♾️】 Tokmeter daemon listening on ${DAEMON_URL}`);

    writeSecretFile(DAEMON_PID_FILE, String(process.pid));
    try {
      writeSecretFile(LEGACY_DAEMON_PID_FILE, String(process.pid));
    } catch {
      /* legacy path optional */
    }

    cleanupInterval = setInterval(() => {
      const cleaned = sessionManager?.cleanupStale() ?? 0;
      if (cleaned > 0) {
        stateDirty = true;
        console.log(`Cleaned ${cleaned} stale sessions`);
      }
    }, 30_000);

    saveStateInterval = setInterval(() => {
      saveState();
      reassertLegacyShims();
    }, 10_000);

    if (loadConfig().daemon?.antigravityLivePolling) {
      const scanIntervalMs = Math.max(readScanIntervalSeconds(), 30) * 1000;
      antigravityLivePollInterval = setInterval(() => {
        void pollAntigravityLiveStatus().catch(() => {});
      }, scanIntervalMs);
    }

    void keepCursorHook().catch(() => {});
    cursorHookInterval = setInterval(() => {
      void keepCursorHook().catch(() => {});
    }, CURSOR_HOOK_CHECK_MS);
    cursorHookInterval.unref?.();

    logCapInterval = setInterval(() => capDaemonLogs(DAEMON_STATE_DIR), LOG_CAP_CHECK_MS);
    logCapInterval.unref?.();

    warmHttpCore();
  };

  wss.on("connection", (ws) => {
    if (wss && wss.clients.size > MAX_WS_CLIENTS) {
      ws.close(1013, "Too many clients");
      return;
    }
    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(data.toString()) as ClientMessage;
        handleMessage(ws, msg);
      } catch (_err) {
        send(ws, { type: "error", message: "Invalid message format" });
      }
    });

    ws.on("close", () => {
      const touched = clientTouched.get(ws);
      if (touched && sessionManager) {
        for (const { provider, sessionId } of touched.values()) {
          if (sessionManager.get(provider, sessionId)) {
            sessionManager.disconnect(provider, sessionId);
            stateDirty = true;
          }
        }
      }
      clientSessions.delete(ws);
      clientTouched.delete(ws);
      eventSubscribers.delete(ws);
      syncSubscriberRefresh();
    });

    ws.on("error", (err) => {
      console.error("WebSocket error:", err.message);
    });
  });

  wss.on("error", (err: Error & { code?: string }) => {
    if (err.code === "EADDRINUSE") {
      console.log(`daemon port ${DAEMON_PORT} already in use — startup skipped`);
      process.exit(0);
    }
    console.error("Server error:", err.message);
  });

  loadState();
}

// ─── Message Handling ───────────────────────────────────────────────────

function handleMessage(ws: WebSocket, msg: ClientMessage): void {
  if (!sessionManager) return;

  switch (msg.type) {
    case "register": {
      if (!canTrackTouched(ws, msg.session.provider, msg.session.sessionId)) {
        send(ws, { type: "error", message: "Too many sessions for one client" });
        return;
      }
      const existing = sessionManager.get(msg.session.provider, msg.session.sessionId);
      if (!sessionManager.register(msg.session)) {
        send(ws, { type: "error", message: "Session limit reached or invalid session" });
        return;
      }
      stateDirty = true;
      clientSessions.set(ws, {
        provider: msg.session.provider,
        sessionId: msg.session.sessionId,
      });
      trackTouched(ws, msg.session.provider, msg.session.sessionId);
      if (!existing) {
        console.log(
          `Session: ${msg.session.provider}/${msg.session.sessionId} (${msg.session.model})`
        );
      } else if (existing.model !== msg.session.model) {
        console.log(
          `Model switch: ${msg.session.provider}/${msg.session.sessionId} ${existing.model} → ${msg.session.model}`
        );
      }
      send(ws, { type: "ack", success: true });
      broadcast();
      break;
    }

    case "update": {
      if (!canTrackTouched(ws, msg.session.provider, msg.session.sessionId)) {
        send(ws, { type: "error", message: "Too many sessions for one client" });
        return;
      }
      const existing = sessionManager.get(msg.session.provider, msg.session.sessionId);
      if (!existing) {
        console.log(
          `Session: ${msg.session.provider}/${msg.session.sessionId} (${msg.session.model})`
        );
      }

      const session = sessionManager.update(
        msg.session.provider,
        msg.session.sessionId,
        msg.cost,
        msg.tokens,
        msg.durationMs,
        msg.contextWindow,
        {
          model: msg.session.model,
          project: msg.session.project,
          cwd: msg.session.cwd,
          transcriptPath: msg.session.transcriptPath,
        }
      );

      if (session) {
        stateDirty = true;
        clientSessions.set(ws, {
          provider: msg.session.provider,
          sessionId: msg.session.sessionId,
        });
        trackTouched(ws, msg.session.provider, msg.session.sessionId);
        broadcast();
      }
      break;
    }

    case "unregister": {
      if (sessionManager.get(msg.provider, msg.sessionId)) {
        sessionManager.unregister(msg.provider, msg.sessionId);
        stateDirty = true;
      }
      clientSessions.delete(ws);
      send(ws, { type: "ack", success: true });
      broadcast();
      break;
    }

    case "subscribe_events": {
      eventSubscribers.add(ws);
      syncSubscriberRefresh();
      send(ws, { type: "ack", success: true });
      break;
    }
  }
}

// ─── Broadcasting ───────────────────────────────────────────────────────

function broadcast(): void {
  if (!wss || !sessionManager || wss.clients.size === 0) return;
  const now = Date.now();
  const httpCore = getWarmHttpCoreEntry();
  const baseAggregated = sessionManager.getAggregated(undefined, now);

  for (const ws of wss.clients) {
    if (ws.readyState !== WebSocket.OPEN) continue;

    const clientSession = clientSessions.get(ws);
    if (!clientSession) continue;

    const session = sessionManager.get(clientSession.provider, clientSession.sessionId);
    if (!session) continue;

    const fullAggregated = sessionManager.isLive(session, now)
      ? baseAggregated
      : (() => {
          const providers = baseAggregated.providers.includes(session.provider)
            ? baseAggregated.providers
            : [...baseAggregated.providers, session.provider];
          const byProviderMap = new Map(
            baseAggregated.byProvider.map((p) => [p.provider, { ...p }])
          );
          const existingProv = byProviderMap.get(session.provider);
          if (existingProv) {
            existingProv.cost += session.cost;
            existingProv.sessions += 1;
          } else {
            byProviderMap.set(session.provider, {
              provider: session.provider,
              cost: session.cost,
              sessions: 1,
            });
          }
          const shortModel = session.model.replace(/^claude-/, "").slice(0, 20);
          const byModelMap = new Map(baseAggregated.byModel.map((m) => [m.model, { ...m }]));
          const existingModel = byModelMap.get(shortModel);
          if (existingModel) {
            existingModel.cost += session.cost;
            existingModel.inputTokens += session.tokens.inputTokens;
            existingModel.outputTokens += session.tokens.outputTokens;
          } else {
            byModelMap.set(shortModel, {
              model: shortModel,
              cost: session.cost,
              inputTokens: session.tokens.inputTokens,
              outputTokens: session.tokens.outputTokens,
            });
          }
          return {
            ...baseAggregated,
            totalCost: baseAggregated.totalCost + session.cost,
            totalInputTokens: baseAggregated.totalInputTokens + session.tokens.inputTokens,
            totalOutputTokens: baseAggregated.totalOutputTokens + session.tokens.outputTokens,
            totalCacheTokens:
              baseAggregated.totalCacheTokens +
              session.tokens.cacheReadTokens +
              session.tokens.cacheWriteTokens,
            sessions: baseAggregated.sessions + 1,
            providers,
            byModel: [...byModelMap.values()].sort((a, b) => b.cost - a.cost),
            byProvider: [...byProviderMap.values()].sort((a, b) => b.cost - a.cost),
          };
        })();

    const ledger =
      session.transcriptPath && httpCore && !httpCore.hydratedOnly
        ? sessionLedgerForTranscript(session.transcriptPath, httpCore.core.getHomeDir?.())
        : null;

    const msg: BroadcastMessage = {
      type: "broadcast",
      yourSession: {
        cost: session.cost,
        tokens: session.tokens,
        ...(ledger ? { ledger } : {}),
      },
      aggregated: fullAggregated,
    };

    send(ws, msg);
  }
}

const WS_MAX_BUFFERED_BYTES = 1_000_000;

function send(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > WS_MAX_BUFFERED_BYTES) return;
  ws.send(JSON.stringify(msg));
}

// ─── State Persistence ──────────────────────────────────────────────────

function saveState(force = false): void {
  if (!sessionManager || (!force && !stateDirty)) return;

  const state = {
    sessions: sessionManager.getAll().map((s) => ({
      ...s,
      connected: false,
    })),
    savedAt: Date.now(),
  };

  try {
    const tmp = `${DAEMON_STATE_FILE}.${process.pid}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(state, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, DAEMON_STATE_FILE);
    stateDirty = false;
  } catch {
    // Ignore save errors
  }
}

function reassertLegacyShims(): void {
  try {
    if (!existsSync(LEGACY_DAEMON_PID_FILE)) {
      writeSecretFile(LEGACY_DAEMON_PID_FILE, String(process.pid));
    }
  } catch {
    /* legacy path optional */
  }
  try {
    const token = getAuthToken();
    if (token && !existsSync(LEGACY_DAEMON_TOKEN_FILE)) {
      writeSecretFile(LEGACY_DAEMON_TOKEN_FILE, token);
    }
  } catch {
    /* legacy clients just won't authenticate POSTs until next tick */
  }
}

function loadState(): void {
  if (!sessionManager || !existsSync(DAEMON_STATE_FILE)) return;

  try {
    const data = JSON.parse(readFileSync(DAEMON_STATE_FILE, "utf-8"));
    console.log(`Loaded state from ${new Date(data.savedAt).toISOString()}`);
  } catch {
    // Ignore load errors
  }
}

// ─── Daemon Management ──────────────────────────────────────────────────

export function stopDaemon(): Promise<void> {
  if (_stopInFlight) return _stopInFlight;

  const ownsState = _ownsDaemonState;
  if (ownsState && (stateDirty || (sessionManager?.getAll().length ?? 0) > 0)) {
    saveState(true);
  }

  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
  }
  if (saveStateInterval) {
    clearInterval(saveStateInterval);
    saveStateInterval = null;
  }
  if (antigravityLivePollInterval) {
    clearInterval(antigravityLivePollInterval);
    antigravityLivePollInterval = null;
  }
  if (cursorHookInterval) {
    clearInterval(cursorHookInterval);
    cursorHookInterval = null;
  }
  if (logCapInterval) {
    clearInterval(logCapInterval);
    logCapInterval = null;
  }

  const wsServer = wss;
  wss = null;
  let wsClosePromise: Promise<void> | undefined;
  if (wsServer) {
    for (const client of wsServer.clients) {
      client.terminate();
    }
    wsClosePromise = new Promise<void>((resolve) => {
      wsServer.close(() => resolve());
    });
  }
  eventSubscribers.clear();
  syncSubscriberRefresh();

  const httpClosePromise = closeHttpApi();

  const ownsPid =
    ownsState &&
    (() => {
      try {
        return readFileSync(DAEMON_PID_FILE, "utf8").trim() === String(process.pid);
      } catch {
        return false;
      }
    })();
  for (const f of ownsPid
    ? [
        DAEMON_IDENTITY_FILE,
        DAEMON_PID_FILE,
        DAEMON_TOKEN_FILE,
        LEGACY_DAEMON_PID_FILE,
        LEGACY_DAEMON_TOKEN_FILE,
      ]
    : []) {
    try {
      unlinkSync(f);
    } catch {
      /* ignore */
    }
  }

  clearAuthToken();
  _ownsDaemonState = false;
  stateDirty = false;
  sessionManager = null;

  const drainPromise = (async () => {
    try {
      await Promise.allSettled([...(wsClosePromise ? [wsClosePromise] : []), httpClosePromise]);
      console.log("Daemon stopped");
    } finally {
      _stopInFlight = null;
    }
  })();

  _stopInFlight = drainPromise;
  return drainPromise;
}

export function isDaemonRunning(): boolean {
  return getDaemonStatus().running;
}

export function getDaemonStatus(): {
  running: boolean;
  pid?: number;
  port: number;
  identity: "verified" | "absent" | "unverified";
} {
  const owner = inspectDaemon(DAEMON_PID_FILE, DAEMON_IDENTITY_FILE);
  return owner.state === "verified"
    ? { running: true, pid: owner.identity.pid, port: DAEMON_PORT, identity: owner.state }
    : { running: false, port: DAEMON_PORT, identity: owner.state };
}
