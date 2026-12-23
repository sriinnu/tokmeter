/**
 * Tokmeter daemon — one-shot session push.
 *
 * The statusline is a fresh process per render. After it has written its line
 * it sends the daemon one `update` describing its session (that is what keeps
 * the session in /api/live and feeds maxContextFillPct), then exits. The push
 * is display-only: the daemon's live feed never adds into any ledger total.
 *
 * Contract, because this runs on the statusline's exit path:
 * - bounded: the whole push, imports included, finishes within `timeoutMs`;
 * - silent: never throws, never prints; every failure resolves to `false`;
 * - cheap when the daemon is down: no token file means no socket at all, and a
 *   refused connect fails in about a millisecond.
 */

import { request as httpRequest } from "node:http";
import type { ContextWindowInfo, SessionInfo, TokenUsage } from "./protocol.js";
import { DAEMON_PORT, DAEMON_URL, daemonAuthHeader } from "./protocol.js";

/** Wall-clock cap for one push, connect to close. */
export const PUSH_BUDGET_MS = 150;

export interface SessionPush {
  session: SessionInfo;
  cost: number;
  tokens: TokenUsage;
  durationMs?: number;
  contextWindow?: ContextWindowInfo;
}

export interface PushOptions {
  timeoutMs?: number;
  /** WebSocket URL; defaults to the daemon's (honours TOKMETER_DAEMON_PORT). */
  url?: string;
  /** Optional explicit HTTP push URL override. */
  httpUrl?: string;
  /** `Bearer …` header; undefined reads the token file, null means no daemon. */
  authorization?: string | null;
}

function resolveHttpPushUrl(options: PushOptions): string | null {
  if (options.httpUrl) return options.httpUrl;
  // Explicit WS-only override (e.g. standalone WS servers) skips HTTP guessing.
  if (options.url) return null;
  return `http://127.0.0.1:${DAEMON_PORT + 1}/api/session-push`;
}

function pushViaHttp(
  url: string,
  authorization: string,
  body: string,
  timeoutMs: number
): Promise<"ok" | "fallback-ws" | "failed"> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: "ok" | "fallback-ws" | "failed") => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    const req = httpRequest(
      url,
      {
        method: "POST",
        timeout: timeoutMs,
        headers: {
          Authorization: authorization,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          Connection: "close",
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        res.resume();
        if (status >= 200 && status < 300) finish("ok");
        else if (status === 404) finish("fallback-ws");
        else finish("failed");
      }
    );
    req.on("timeout", () => {
      req.destroy();
      finish("failed");
    });
    req.on("error", () => finish("failed"));
    req.end(body);
  });
}

/**
 * Push one live session update. Prefers the lightweight `POST /api/session-push`
 * HTTP route (`node:http`, ~2-3ms, zero `ws` import); falls back to the legacy
 * WebSocket `update` frame only when talking to an older daemon that returns 404.
 */
export async function pushSessionUpdate(
  push: SessionPush,
  options: PushOptions = {}
): Promise<boolean> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? PUSH_BUDGET_MS;
  try {
    const authorization =
      options.authorization === undefined ? daemonAuthHeader() : options.authorization;
    if (!authorization) return false;

    const httpUrl = resolveHttpPushUrl(options);
    if (httpUrl) {
      const outcome = await pushViaHttp(httpUrl, authorization, JSON.stringify(push), timeoutMs);
      if (outcome === "ok") return true;
      if (outcome === "failed") return false;
    }

    const { default: WebSocket } = await import("ws");
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) return false;

    return await new Promise<boolean>((resolve) => {
      let sent = false;
      let settled = false;
      let ws: InstanceType<typeof WebSocket> | null = null;
      // Ref'd on purpose: it is what guarantees this promise settles (and the
      // caller's exit runs) even if the socket never emits another event.
      const timer = setTimeout(() => finish(), remaining);
      function finish(): void {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws?.terminate();
        } catch {}
        resolve(sent);
      }

      try {
        ws = new WebSocket(options.url ?? DAEMON_URL, {
          headers: { Authorization: authorization },
          handshakeTimeout: remaining,
          perMessageDeflate: false,
          maxPayload: 65_536,
        });
      } catch {
        finish();
        return;
      }
      const socket = ws;
      socket.on("error", finish);
      socket.on("close", finish);
      // The daemon answers an update with a broadcast; nothing here needs it.
      socket.on("message", () => {});
      socket.on("open", () => {
        try {
          socket.send(JSON.stringify({ type: "update", ...push }), (err) => {
            if (err) return finish();
            sent = true;
            // Ordered after the data frame on the same TCP stream, so the
            // daemon has processed the update before it sees the close.
            socket.close(1000);
          });
        } catch {
          finish();
        }
      });
    });
  } catch {
    return false;
  }
}
