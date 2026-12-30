import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadSummaryCache,
  localDateKey,
  saveSummaryCache,
  TokmeterCore,
  type TokmeterSummary,
} from "../../core/src/index.ts";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const publicDir = join(scriptDir, "..", "public");
const publicDataPath = join(publicDir, "data.json");

const DAEMON_SUMMARY_URL = "http://127.0.0.1:9877/api/summary";
const DAEMON_FETCH_TIMEOUT_MS = 3_000;
const MAX_DAEMON_SUMMARY_BYTES = 50 * 1024 * 1024;

function isValidSummaryShape(value: unknown): value is TokmeterSummary {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  const meta = s.meta;
  const hasMeta =
    meta !== null &&
    typeof meta === "object" &&
    !Array.isArray(meta) &&
    typeof (meta as Record<string, unknown>).lastScanAt === "number" &&
    Number.isFinite((meta as Record<string, unknown>).lastScanAt);
  return (
    hasMeta &&
    s.totals !== null &&
    typeof s.totals === "object" &&
    !Array.isArray(s.totals) &&
    Array.isArray(s.daily) &&
    Array.isArray(s.models) &&
    Array.isArray(s.projects)
  );
}

/**
 * Ensures the web package always has a fallback `public/data.json` summary.
 *
 * Source order: the warm daemon (always fresh, zero scan cost) → the persisted
 * summary cache ONLY if it was scanned today → a fresh scan. The cache used to
 * be trusted unconditionally, which baked days-old data into a static build
 * that the dashboard then polled every 15s as if it were live.
 */
async function main(): Promise<void> {
  const homeDir = homedir();
  const existingFile = existsSync(publicDataPath);
  if (existingFile) {
    if (!lstatSync(publicDataPath).isFile()) throw new Error("Unsafe public/data.json path");
    chmodSync(publicDataPath, 0o600);
  }

  // The freshness gate applies to BOTH shortcut sources: the daemon's
  // /api/summary itself falls back to a persisted cache when its scan throws
  // (it answers 200 either way), so a daemon response is not inherently
  // fresh — an ungated fetch would bake days-old data right back into the
  // static build.
  const scannedToday = (s: TokmeterSummary | null): s is TokmeterSummary =>
    s !== null && localDateKey(s.meta?.lastScanAt ?? 0) === localDateKey(Date.now());

  let summary = await fetchDaemonSummary();
  if (!scannedToday(summary)) summary = null;

  if (!summary) {
    const cached = loadSummaryCache(homeDir);
    if (scannedToday(cached.summary)) {
      summary = cached.summary;
    }
  }

  if (!summary) {
    try {
      const core = new TokmeterCore();
      await core.scan();
      summary = core.getSummary();
      saveSummaryCache(homeDir, summary);
    } catch (error) {
      if (existingFile) {
        console.warn(
          `Tokmeter ensure-summary warning: keeping existing public/data.json (${toErrorMessage(error)})`
        );
        return;
      }

      throw error;
    }
  }

  mkdirSync(publicDir, { recursive: true });
  const temporary = `${publicDataPath}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(summary)}\n`, {
      encoding: "utf-8",
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temporary, publicDataPath);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

async function fetchDaemonSummary(): Promise<TokmeterSummary | null> {
  try {
    const token = (await readFile(join(homedir(), ".tokmeter/daemon/daemon.token"), "utf8")).trim();
    if (!/^[a-f0-9]{64}$/.test(token)) return null;
    const res = await fetch(DAEMON_SUMMARY_URL, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(DAEMON_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const raw = await res.text();
    if (Buffer.byteLength(raw, "utf-8") > MAX_DAEMON_SUMMARY_BYTES) return null;
    const parsed: unknown = JSON.parse(raw);
    return isValidSummaryShape(parsed) ? parsed : null;
  } catch {
    return null; // daemon offline — fall back to cache/scan
  }
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

void main().catch((error) => {
  console.error(`Tokmeter ensure-summary failed: ${toErrorMessage(error)}`);
  process.exitCode = 1;
});
