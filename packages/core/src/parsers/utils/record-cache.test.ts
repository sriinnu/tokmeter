import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TokenRecord } from "../../types.js";

const codecState = vi.hoisted(() => ({
  encodeCalls: 0,
  started: null as Promise<void> | null,
  resolveStarted: null as (() => void) | null,
  release: null as ((value: Buffer) => void) | null,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) => {
      if (String(path).endsWith("cache-codec.js")) return true;
      return actual.existsSync(path);
    },
  };
});

vi.mock("./cache-codec.js", () => ({
  decodeCache: vi.fn(),
  encodeCache: vi.fn(() => {
    codecState.encodeCalls++;
    codecState.resolveStarted?.();
    return new Promise<Buffer>((resolve) => {
      codecState.release = resolve;
    });
  }),
}));

import {
  clearRecordCache,
  getCachedRecords,
  saveRecordCacheAsync,
  setCachedRecords,
} from "./record-cache.js";

function makeRecords(count: number): TokenRecord[] {
  const out: TokenRecord[] = [];
  for (let i = 0; i < count; i++) {
    out.push({
      timestamp: 1_766_390_000_000 + i,
      project: "demo",
      provider: "claude-code",
      model: "claude-sonnet-4-5",
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      cost: 0,
    });
  }
  return out;
}

describe("record-cache clear/save races", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tokmeter-rc-race-"));
    codecState.encodeCalls = 0;
    codecState.release = null;
    codecState.started = new Promise<void>((resolve) => {
      codecState.resolveStarted = resolve;
    });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("clearRecordCache bumps revision so an in-flight worker encode cannot resurrect scan-cache.json", async () => {
    const file = join(home, "session.jsonl");
    writeFileSync(file, "{}");
    await setCachedRecords(file, makeRecords(8000), undefined, home);

    const savePromise = saveRecordCacheAsync(home, { minIntervalMs: 0 });
    await codecState.started;
    expect(codecState.encodeCalls).toBe(1);

    clearRecordCache(home);
    const cacheFile = join(home, ".cache", "tokmeter", "scan-cache.json");
    expect(existsSync(cacheFile)).toBe(false);

    codecState.release?.(Buffer.from("{}"));
    await savePromise;

    expect(existsSync(cacheFile)).toBe(false);
  });

  it("saveRecordCacheAsync with force: true encodes inline instead of invoking encodeCache worker", async () => {
    const file = join(home, "session.jsonl");
    writeFileSync(file, "{}");
    await setCachedRecords(file, makeRecords(8000), undefined, home);

    await saveRecordCacheAsync(home, { force: true });
    expect(codecState.encodeCalls).toBe(0);
    expect(existsSync(join(home, ".cache", "tokmeter", "scan-cache.json"))).toBe(true);
  });

  it("stale worker encode revision does not suppress the next non-forced save", async () => {
    const file = join(home, "session.jsonl");
    writeFileSync(file, "{}");
    await setCachedRecords(file, makeRecords(8000), undefined, home);

    const firstSave = saveRecordCacheAsync(home, { minIntervalMs: 0 });
    await codecState.started;
    // Mutate while worker encode is in flight so commit is skipped as stale.
    await setCachedRecords(file, makeRecords(8001), undefined, home);
    codecState.release?.(Buffer.from("{}"));
    await firstSave;

    const cacheFile = join(home, ".cache", "tokmeter", "scan-cache.json");
    expect(existsSync(cacheFile)).toBe(false);

    // Next non-forced save with default 60s minIntervalMs must still run (lastSavedAtMs remained 0).
    let resolveSecond: ((value: Buffer) => void) | null = null;
    codecState.started = new Promise<void>((resolve) => {
      codecState.resolveStarted = resolve;
    });
    const secondSave = saveRecordCacheAsync(home);
    await codecState.started;
    expect(codecState.encodeCalls).toBe(2);
    resolveSecond = codecState.release;
    resolveSecond?.(Buffer.from('{"ok":true}'));
    await secondSave;
    expect(existsSync(cacheFile)).toBe(true);
  });

  it("checkpoint-validated cache hit returns live statHint so setCachedRecords persists sidecarMtimeMs", async () => {
    const file = join(home, "subagent.jsonl");
    writeFileSync(file, '{"line":1}\n');
    await setCachedRecords(file, makeRecords(1), undefined, home, "claude-code", 1000);

    // Bump ctime without changing bytes (chmod toggles metadata).
    await new Promise((r) => setTimeout(r, 15));
    chmodSync(file, 0o600);
    chmodSync(file, 0o644);

    const hit = await getCachedRecords(file, home, "claude-code");
    expect(hit.hit).toBe(true);
    if (!hit.hit) throw new Error("expected hit");
    expect(hit.sidecarMtimeMs).toBe(1000);

    await setCachedRecords(file, hit.records, hit.entryStat, home, "claude-code", 2500);
    const hit2 = await getCachedRecords(file, home, "claude-code");
    expect(hit2.hit).toBe(true);
    if (!hit2.hit) throw new Error("expected hit");
    expect(hit2.sidecarMtimeMs).toBe(2500);
  });
});
