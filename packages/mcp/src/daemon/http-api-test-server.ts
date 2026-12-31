/**
 * Isolated loopback daemon HTTP server factory for unit/integration tests.
 * Re-exported from `http-api.ts`.
 */

import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { homedir } from "node:os";
import type { QuotaWindow, TokmeterCore } from "@sriinnu/tokmeter";
import { apiVersionHeaders } from "./compat-names.js";
import { computeTodayTotals } from "./floors.js";
import { isAllowedHttpHost, isValidAuthHeader } from "./http-auth.js";
import {
  json,
  resolveTestDailyHeaders,
  setCorsHeaders,
  setDailyFreshnessHeaders,
  type TestDailyHeaderOptions,
} from "./http-headers.js";
import { executeScopedRoute, parseBoolParam, SUMMARY_SOURCE_HEADER } from "./scoped-routes.js";
import type { Session } from "./session.js";
import {
  buildBarSnapshot,
  buildStatuslineContext,
  getCachedQuota,
  readAnomaliesPayload,
  readAntigravityLivePayload,
  readCronStatusPayload,
  readHealthPayload,
  readPricingStatusPayload,
  readSessionsPayload,
} from "./snapshots.js";

const API_VERSION = 1;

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
