/**
 * Shared HTTP header, CORS, JSON response, and log-sanitization helpers for
 * the daemon HTTP API and its isolated test server.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { API_HEADER, LEGACY_API_HEADER } from "./compat-names.js";
import { SUMMARY_SOURCE_HEADER } from "./scoped-routes.js";

export function setCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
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

export function resolveTestDailyHeaders(
  opts?: TestDailyHeaderOptions
): DailyFreshnessHeaderOptions {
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

export function sanitizeLogField(value: string | undefined): string {
  const input = (value ?? "").slice(0, 512).replaceAll("\r", " ").replaceAll("\n", " ");
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? " " : input[i];
  }
  return out;
}

export function json(res: ServerResponse, data: unknown): void {
  res.end(JSON.stringify(data));
}
