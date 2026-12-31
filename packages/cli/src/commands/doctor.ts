/**
 * `tokmeter doctor` — read-only local diagnostic report.
 *
 * Strictly local, zero network calls, and never reads or prints raw tokens or
 * secrets (only checks file existence and POSIX permissions).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  configFilePath,
  createParsers,
  cursorHookStatus,
  getKoshaRegistryMtime,
  inspectRelayGap,
  probeDaemonReady,
  relayIssues,
  resolveDaemonHttpBase,
  resolveDaemonWsPort,
} from "@sriinnu/tokmeter";

export type DoctorStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  id: string;
  label: string;
  status: DoctorStatus;
  summary: string;
  detail?: string;
  fix?: string;
}

export interface DoctorReport {
  generatedAt: string;
  platform: NodeJS.Platform;
  overallStatus: DoctorStatus;
  checks: DoctorCheck[];
}

export type DaemonProbeState = "ready" | "warming" | "down";

export interface DoctorOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  platform?: NodeJS.Platform;
  now?: number;
  probeDaemon?: (base: string, timeoutMs: number) => Promise<DaemonProbeState>;
}

const STALE_PRICING_MS = 24 * 60 * 60 * 1000;

function parseSemver(raw: string): [number, number, number] {
  const cleaned = raw.trim().replace(/^v/, "");
  const parts = cleaned.split(".").map((p) => Number.parseInt(p, 10));
  return [
    Number.isFinite(parts[0]) ? parts[0]! : 0,
    Number.isFinite(parts[1]) ? parts[1]! : 0,
    Number.isFinite(parts[2]) ? parts[2]! : 0,
  ];
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return 0;
}

function formatAgeHours(ms: number): string {
  const hours = ms / 3_600_000;
  if (hours < 1) return `${Math.max(1, Math.round(ms / 60_000))}m ago`;
  if (hours < 48) return `${Math.round(hours)}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function checkNodeRuntime(nodeVersion: string): DoctorCheck {
  const parsed = parseSemver(nodeVersion);
  const label = "Node runtime";
  const display = `v${parsed.join(".")}`;
  if (compareSemver(parsed, [22, 0, 0]) < 0) {
    return {
      id: "node-runtime",
      label,
      status: "fail",
      summary: `${display} (unsupported; requires >= 22.0.0)`,
      fix: "Install Node.js 22.15+ (e.g. via nvm or Homebrew).",
    };
  }
  if (compareSemver(parsed, [22, 15, 0]) < 0) {
    return {
      id: "node-runtime",
      label,
      status: "warn",
      summary: `${display} (works, but < 22.15.0)`,
      detail: "node:sqlite requires >= 22.13.0; DeepSeek Harness support requires >= 22.15.0.",
      fix: "Upgrade Node.js to 22.15+ for all built-in parsers.",
    };
  }
  return {
    id: "node-runtime",
    label,
    status: "ok",
    summary: display,
  };
}

function checkAgents(homeDir: string): DoctorCheck {
  const detected: string[] = [];
  for (const parser of createParsers()) {
    const roots = parser.sessionRoots?.(homeDir) ?? [];
    if (roots.some((r) => !r.includes("*") && existsSync(r))) {
      detected.push(parser.providerId);
    }
  }
  if (detected.length === 0) {
    return {
      id: "agents",
      label: "Agent session dirs",
      status: "warn",
      summary: "No built-in agent session directories found",
      fix: "Use an AI coding agent locally, or configure custom sources in ~/.tokmeter/config.json.",
    };
  }
  const sample = detected.slice(0, 6).join(", ");
  const extra = detected.length > 6 ? ` (+${detected.length - 6} more)` : "";
  return {
    id: "agents",
    label: "Agent session dirs",
    status: "ok",
    summary: `${detected.length} detected`,
    detail: `${sample}${extra}`,
  };
}

async function checkDaemon(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  probe: (base: string, timeoutMs: number) => Promise<DaemonProbeState>
): Promise<DoctorCheck> {
  const httpBase = resolveDaemonHttpBase(env);
  const httpPort = resolveDaemonWsPort(env) + 1;
  const state = await probe(httpBase, 800);

  const notes: string[] = [];
  let tokenWarn: string | undefined;
  let tokenFix: string | undefined;
  const tokenPath = join(homeDir, ".tokmeter", "daemon", "daemon.token");
  if (existsSync(tokenPath)) {
    if (platform !== "win32") {
      try {
        const mode = statSync(tokenPath).mode & 0o777;
        if (mode === 0o600) {
          notes.push("token mode 0600");
        } else {
          const octal = mode.toString(8).padStart(4, "0");
          notes.push(`token mode ${octal}`);
          tokenWarn = `daemon.token permissions are ${octal} (expected 0600)`;
          tokenFix = `chmod 600 ${tokenPath}`;
        }
      } catch {
        notes.push("token unreadable");
      }
    } else {
      notes.push("token present");
    }
  } else {
    notes.push("token missing");
  }

  let launchAgentWarn: string | undefined;
  let launchAgentFix: string | undefined;
  if (platform === "darwin") {
    const plistPath = join(homeDir, "Library", "LaunchAgents", "com.tokmeter.daemon.plist");
    if (existsSync(plistPath)) {
      try {
        const plist = readFileSync(plistPath, "utf8");
        const match = plist.match(/<key>ProcessType<\/key>\s*<string>([^<]+)<\/string>/);
        const processType = match?.[1]?.trim();
        if (processType) {
          notes.push(`LaunchAgent ${processType}`);
          if (processType === "Background") {
            launchAgentWarn = "LaunchAgent ProcessType is Background (may be throttled by macOS)";
            launchAgentFix =
              "Run `tokmeter daemon install-agent` to refresh the LaunchAgent plist.";
          }
        } else {
          notes.push("LaunchAgent installed");
        }
      } catch {
        notes.push("LaunchAgent unreadable");
      }
    } else {
      notes.push("LaunchAgent not installed");
    }
  }

  if (state === "down") {
    return {
      id: "daemon",
      label: "Daemon",
      status: "warn",
      summary: `offline (port ${httpPort})`,
      detail: notes.join(" · "),
      fix: "Start it with `tokmeter daemon start`.",
    };
  }
  if (tokenWarn || launchAgentWarn) {
    return {
      id: "daemon",
      label: "Daemon",
      status: "warn",
      summary: `${state} (port ${httpPort})`,
      detail: [tokenWarn ?? launchAgentWarn, ...notes].filter(Boolean).join(" · "),
      fix: tokenFix ?? launchAgentFix,
    };
  }
  return {
    id: "daemon",
    label: "Daemon",
    status: "ok",
    summary: `${state} (port ${httpPort})`,
    detail: notes.join(" · "),
  };
}

function checkPricing(homeDir: string, now: number): DoctorCheck {
  const mtime = getKoshaRegistryMtime(homeDir);
  if (mtime <= 0) {
    return {
      id: "pricing",
      label: "Pricing catalog",
      status: "warn",
      summary: "Missing (~/.kosha cache not found)",
      fix: "Run `tokmeter update` to download the keyless pricing catalog.",
    };
  }
  const ageMs = Math.max(0, now - mtime);
  const ageText = formatAgeHours(ageMs);
  if (ageMs >= STALE_PRICING_MS) {
    return {
      id: "pricing",
      label: "Pricing catalog",
      status: "warn",
      summary: `Stale (updated ${ageText})`,
      fix: "Run `tokmeter update` to refresh model pricing.",
    };
  }
  return {
    id: "pricing",
    label: "Pricing catalog",
    status: "ok",
    summary: `Fresh (updated ${ageText})`,
  };
}

function countSealedDayFiles(aggregatesDir: string): number {
  if (!existsSync(aggregatesDir)) return 0;
  try {
    return readdirSync(aggregatesDir).filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))
      .length;
  } catch {
    return 0;
  }
}

function checkRelay(homeDir: string, now: number): DoctorCheck {
  const aggregatesDir = join(homeDir, ".cache", "tokmeter", "aggregates");
  const sealedDays = countSealedDayFiles(aggregatesDir);
  const issues = [...relayIssues(homeDir)].filter(([, issue]) => issue !== "empty");
  const gap = inspectRelayGap(homeDir, now);
  const gapDays = gap?.missingDaysCount ?? 0;

  if (issues.length > 0 || gapDays > 0) {
    const parts: string[] = [];
    if (issues.length > 0) parts.push(`${issues.length} issue(s)`);
    if (gapDays > 0) parts.push(`${gapDays} missing day(s)`);
    return {
      id: "relay",
      label: "Relay ledger",
      status: "warn",
      summary: `${sealedDays} sealed day(s) · ${parts.join(", ")}`,
      detail: issues.length > 0 ? issues.map(([d, s]) => `${d}:${s}`).join(", ") : undefined,
      fix: "Run `tokmeter backfill` to rebuild recent gaps (grow-only).",
    };
  }
  if (sealedDays === 0) {
    return {
      id: "relay",
      label: "Relay ledger",
      status: "ok",
      summary: "No sealed days yet (will populate after first full day)",
    };
  }
  return {
    id: "relay",
    label: "Relay ledger",
    status: "ok",
    summary: `${sealedDays} sealed day(s), clean`,
  };
}

function checkClaudeStatusline(homeDir: string): boolean {
  const settingsPath = join(homeDir, ".claude", "settings.json");
  if (!existsSync(settingsPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      statusLine?: { command?: unknown };
    };
    const cmd = parsed?.statusLine?.command;
    return typeof cmd === "string" && cmd.toLowerCase().includes("tokmeter");
  } catch {
    return false;
  }
}

function checkIntegrations(homeDir: string): DoctorCheck {
  const configPath = configFilePath(homeDir);
  const hasConfig = existsSync(configPath);
  let cursorInstalled = false;
  try {
    cursorInstalled = cursorHookStatus({ home: homeDir }).installed;
  } catch {
    cursorInstalled = false;
  }
  const claudeStatusline = checkClaudeStatusline(homeDir);
  const details = [
    `config ${hasConfig ? "present" : "default"}`,
    `cursor-hook ${cursorInstalled ? "installed" : "absent"}`,
    `claude-statusline ${claudeStatusline ? "wired" : "absent"}`,
  ];
  return {
    id: "integrations",
    label: "Integrations",
    status: "ok",
    summary: details.join(" · "),
  };
}

export async function collectDoctorReport(options: DoctorOptions = {}): Promise<DoctorReport> {
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const nodeVersion = options.nodeVersion ?? process.version;
  const platform = options.platform ?? process.platform;
  const now = options.now ?? Date.now();
  const probe = options.probeDaemon ?? probeDaemonReady;

  const checks: DoctorCheck[] = [
    checkNodeRuntime(nodeVersion),
    checkAgents(homeDir),
    await checkDaemon(homeDir, env, platform, probe),
    checkPricing(homeDir, now),
    checkRelay(homeDir, now),
    checkIntegrations(homeDir),
  ];

  const overallStatus: DoctorStatus = checks.some((c) => c.status === "fail")
    ? "fail"
    : checks.some((c) => c.status === "warn")
      ? "warn"
      : "ok";

  return {
    generatedAt: new Date(now).toISOString(),
    platform,
    overallStatus,
    checks,
  };
}

const STATUS_ICON: Record<DoctorStatus, string> = {
  ok: "✓",
  warn: "⚠",
  fail: "✗",
};

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [`tokmeter doctor (${report.platform}) — ${report.overallStatus}`, ""];
  for (const check of report.checks) {
    lines.push(`  ${STATUS_ICON[check.status]} ${check.label.padEnd(20)} ${check.summary}`);
    if (check.detail) lines.push(`    ${"".padEnd(20)} ${check.detail}`);
    if (check.fix) lines.push(`    ${"".padEnd(20)} Fix: ${check.fix}`);
  }
  lines.push("");
  return lines.join("\n");
}

export async function runDoctor(options: { json: boolean }): Promise<number> {
  const report = await collectDoctorReport();
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatDoctorReport(report));
  }
  return report.overallStatus === "fail" ? 1 : 0;
}
