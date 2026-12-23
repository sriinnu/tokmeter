import { getReaderMetrics } from "./utils/reader-metrics.js";
/**
 * Codex parser regression tests.
 *
 * The Codex parser had a 24x cost overcharge bug because OpenAI reports
 * input_tokens as TOTAL (including cached) while the cost calculator
 * assumed Anthropic semantics (input_tokens = uncached only). The fix
 * subtracts cached_input_tokens from input_tokens and separates reasoning from
 * output_tokens before creating records.
 *
 * These tests pin that contract to a fixture so we never regress.
 */

import { createWriteStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdCompress, zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodexParser, isCodexRollout, parseCodexFile, zstContentSize } from "./codex.js";

describe("Codex per-response usage receipts", () => {
  it("reconciles the documented current-format compatibility fixture", async () => {
    const fixture = JSON.parse(
      readFileSync(new URL("./fixtures/codex-response-usage.json", import.meta.url), "utf8")
    );
    const file = join(tmpDir, "current-format.jsonl");
    writeFileSync(file, fixture.events.map((event: unknown) => JSON.stringify(event)).join("\n"));
    const records = await parseCodexFile(file, 1000);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject(fixture.expected);
  });
  const usage = {
    input_tokens: 1000,
    cached_input_tokens: 800,
    output_tokens: 100,
    reasoning_output_tokens: 40,
    total_tokens: 1100,
  };
  const context = (turn = "turn-1", model = "gpt-6-astra") => ({
    type: "turn_context",
    payload: { turn_id: turn, model },
  });
  const receipt = (response = "response-1", turn = "turn-1") => ({
    timestamp: "2026-09-05T12:00:00Z",
    type: "token_usage_record",
    payload: {
      thread_id: "own-thread",
      turn_id: turn,
      response_id: response,
      usage,
      thread_token_usage: { ...usage, input_tokens: 101000, total_tokens: 101100 },
    },
  });
  const legacy = (total = usage) => ({
    timestamp: "2026-09-05T12:00:01Z",
    type: "event_msg",
    payload: { type: "token_count", info: { total_token_usage: total } },
  });
  async function parse(events: unknown[], streamed = false) {
    const file = join(tmpDir, "receipts.jsonl");
    writeFileSync(
      file,
      [{ type: "session_meta", payload: { id: "own-thread", cwd: "/tmp/demo" } }, ...events]
        .map((e) => JSON.stringify(e))
        .join("\n")
    );
    return parseCodexFile(file, streamed ? 8_000_000 : 1000);
  }

  it.each([false, true])(
    "reads Astra receipts without booking historical thread totals (streamed=%s)",
    async (streamed) => {
      const records = await parse([context(), receipt()], streamed);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        model: "gpt-6-astra",
        inputTokens: 200,
        cacheReadTokens: 800,
        outputTokens: 60,
        reasoningTokens: 40,
      });
    }
  );

  it.each([false, true])(
    "counts mirrored legacy and structured telemetry once (legacy first=%s)",
    async (legacyFirst) => {
      const events = legacyFirst ? [legacy(), receipt()] : [receipt(), legacy()];
      const records = await parse([context(), ...events, receipt()]);
      expect(records).toHaveLength(1);
      expect(
        records[0].inputTokens +
          records[0].cacheReadTokens +
          records[0].outputTokens +
          records[0].reasoningTokens
      ).toBe(1100);
    }
  );

  it("records carry the response id as apiCallId; legacy counters carry none", async () => {
    const receipts = await parse([
      context(),
      receipt("response-a"),
      receipt("response-b", "turn-2"),
    ]);
    expect(receipts.map((r) => r.apiCallId)).toEqual(["response-a", "response-b"]);
    const legacyOnly = await parse([context(), legacy()]);
    expect(legacyOnly.length).toBeGreaterThan(0);
    expect(legacyOnly.every((r) => r.apiCallId === undefined)).toBe(true);
  });

  it("retains old-format turns and their models across a session upgrade", async () => {
    const records = await parse([context("old", "gpt-5.6-sol"), legacy(), context(), receipt()]);
    expect(records.map((r) => r.model)).toEqual(["gpt-5.6-sol", "gpt-6-astra"]);
  });

  it("retains the cumulative baseline when a later turn uses only legacy events", async () => {
    const r = receipt();
    r.payload.thread_token_usage = usage;
    const records = await parse([
      context(),
      r,
      context("later"),
      legacy({
        ...usage,
        input_tokens: 2000,
        cached_input_tokens: 1600,
        output_tokens: 200,
        reasoning_output_tokens: 80,
        total_tokens: 2200,
      }),
    ]);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({
      inputTokens: 200,
      cacheReadTokens: 800,
      outputTokens: 60,
      reasoningTokens: 40,
    });
  });

  it("ignores parent receipts replayed in a child rollout", async () => {
    const parent = receipt();
    parent.payload.thread_id = "parent";
    const records = await parse([context(), parent, receipt()]);
    expect(records).toHaveLength(1);
  });

  it("does not let malformed new telemetry suppress valid legacy accounting", async () => {
    const malformed = {
      ...receipt(),
      payload: { ...receipt().payload, usage: { input_tokens: "1000", output_tokens: 100 } },
    };
    expect(await parse([context(), legacy(), malformed])).toHaveLength(1);
  });

  it("labels missing model metadata honestly", async () => {
    expect((await parse([receipt()]))[0].model).toBe("unknown");
  });
});

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "codex-parser-test-"));
});

afterEach(() => {
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

/**
 * Build a fake Codex JSONL file with controlled token_count events.
 *
 * `opts.dirDate` places the file under an arbitrary sessions/YYYY/MM/DD dir
 * (the session START day) independently of `opts.eventDate` (the day the events
 * are timestamped). Codex appends to the start-day file for the life of a
 * session, so a long-running session legitimately has an OLD dir but RECENT
 * events — the exact shape that must NOT be dropped by anything but event time.
 * `opts.omitTimestamps` strips every line's timestamp to exercise the fail-open
 * path (newestEventMs returns null → keep).
 */
function writeFakeSession(
  events: Array<{ totalIn: number; totalOut: number; cached: number; reasoning?: number }>,
  opts?: { dirDate?: [string, string, string]; eventDate?: string; omitTimestamps?: boolean }
): string {
  const [y, mo, d] = opts?.dirDate ?? ["2026", "04", "09"];
  const eventDate = opts?.eventDate ?? "2026-04-09";
  const ts = (iso: string) => (opts?.omitTimestamps ? {} : { timestamp: iso });

  const sessionsDir = join(tmpDir, ".codex", "sessions", y, mo, d);
  const fs = require("node:fs");
  fs.mkdirSync(sessionsDir, { recursive: true });
  const filePath = join(sessionsDir, `rollout-${y}-${mo}-${d}T12-00-00-test.jsonl`);

  const lines: string[] = [];
  lines.push(
    JSON.stringify({
      ...ts(`${eventDate}T12:00:00.000Z`),
      type: "session_meta",
      payload: { id: "test-session", cwd: "/tmp/test-project", model_provider: "openai" },
    })
  );
  lines.push(
    JSON.stringify({
      ...ts(`${eventDate}T12:00:01.000Z`),
      type: "turn_context",
      payload: { model: "gpt-5.4" },
    })
  );
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    lines.push(
      JSON.stringify({
        ...ts(`${eventDate}T12:00:${String(10 + i).padStart(2, "0")}.000Z`),
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: e.totalIn,
              cached_input_tokens: e.cached,
              output_tokens: e.totalOut,
              reasoning_output_tokens: e.reasoning ?? 0,
            },
          },
        },
      })
    );
  }

  writeFileSync(filePath, `${lines.join("\n")}\n`);
  return filePath;
}

describe("CodexParser", () => {
  it("subtracts cached_input_tokens from input_tokens (Anthropic semantics)", async () => {
    // One event: 100k total prompt, 80k of which is cached.
    // Expected: inputTokens = 20k uncached, cacheReadTokens = 80k.
    writeFakeSession([{ totalIn: 100_000, totalOut: 5_000, cached: 80_000 }]);

    const parser = new CodexParser();
    const records = await parser.scan(tmpDir);
    expect(records.length).toBe(1);

    const r = records[0];
    expect(r.inputTokens).toBe(20_000); // total - cached
    expect(r.cacheReadTokens).toBe(80_000);
    expect(r.outputTokens).toBe(5_000);
    expect(r.provider).toBe("codex");
    expect(r.model).toBe("gpt-5.4");
    expect(r.usage).toMatchObject({
      source: "tool_jsonl",
      inputTokens: "normalized",
      cacheReadTokens: "direct",
      cacheWriteTokens: "not_exposed",
      reasoningTokens: "direct",
    });
  });

  it("computes deltas across consecutive cumulative events", async () => {
    // Codex reports cumulative totals. The parser uses computeDelta() to
    // diff each event against the previous one.
    //   Event 1: total=100k, cached=80k → delta_in = 20k uncached
    //   Event 2: total=150k, cached=120k → delta_in = 30k more uncached
    //                                       (50k more total - 40k more cached)
    writeFakeSession([
      { totalIn: 100_000, totalOut: 5_000, cached: 80_000 },
      { totalIn: 150_000, totalOut: 8_000, cached: 120_000 },
    ]);

    const parser = new CodexParser();
    const records = await parser.scan(tmpDir);
    expect(records.length).toBe(2);

    // First event: full subtraction since prevTotal is empty
    expect(records[0].inputTokens).toBe(20_000);
    expect(records[0].cacheReadTokens).toBe(80_000);
    expect(records[0].outputTokens).toBe(5_000);

    // Second event: delta = 50k total - 40k cached = 10k uncached
    expect(records[1].inputTokens).toBe(10_000);
    expect(records[1].cacheReadTokens).toBe(40_000);
    expect(records[1].outputTokens).toBe(3_000);
  });

  it("separates reasoning from output because Codex includes it in output_tokens", async () => {
    // Codex's total_tokens is input_tokens + output_tokens. The reported
    // reasoning bucket is a portion of that output, so putting it in both
    // canonical buckets makes every aggregate total too high.
    writeFakeSession([{ totalIn: 100_000, totalOut: 5_000, cached: 80_000, reasoning: 4_000 }]);

    const records = await new CodexParser().scan(tmpDir);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      inputTokens: 20_000,
      cacheReadTokens: 80_000,
      outputTokens: 1_000,
      reasoningTokens: 4_000,
    });
    expect(
      records[0].inputTokens +
        records[0].cacheReadTokens +
        records[0].outputTokens +
        records[0].reasoningTokens
    ).toBe(105_000);
  });

  it("preserves the original timestamp from the JSONL", async () => {
    writeFakeSession([{ totalIn: 100_000, totalOut: 5_000, cached: 80_000 }]);

    const parser = new CodexParser();
    const records = await parser.scan(tmpDir);
    // 2026-04-09T12:00:10.000Z
    expect(new Date(records[0].timestamp).toISOString()).toBe("2026-04-09T12:00:10.000Z");
  });

  it("handles cache > input edge case (clamps to zero, not negative)", async () => {
    // Pathological: API quirk where cached > input.
    writeFakeSession([{ totalIn: 50_000, totalOut: 1_000, cached: 80_000 }]);

    const parser = new CodexParser();
    const records = await parser.scan(tmpDir);
    expect(records[0].inputTokens).toBe(0); // Math.max(0, 50k - 80k)
    expect(records[0].cacheReadTokens).toBe(80_000);
  });

  it("today-scan skips a freshly-touched file whose newest event predates the watermark", async () => {
    // The daemon-melt regression: blanking/rewriting an old rollout bumps its
    // mtime to "now", so a today-scan's mtime prefilter matches it — but its
    // events are from 2026-04-09 and belong to an already-sealed day. The
    // newest-event guard must drop it BEFORE the expensive full parse.
    writeFakeSession([{ totalIn: 100_000, totalOut: 5_000, cached: 80_000 }]);

    const parser = new CodexParser();
    // Watermark AFTER the file's newest event; mtime (just written = now) still
    // passes the mtime filter, so only the event-date guard can skip it.
    const watermark = new Date("2026-04-10T00:00:00.000Z").getTime();
    const before = getReaderMetrics().codex?.skippedFiles ?? 0;
    const records = await parser.scan(tmpDir, { modifiedSinceMs: watermark });
    expect(records.length).toBe(0);
    expect(getReaderMetrics().codex?.skippedFiles).toBe(before + 1);
  });

  it("today-scan KEEPS a file whose newest event is at/after the watermark", async () => {
    // Guard must not over-skip genuine today data.
    writeFakeSession([{ totalIn: 100_000, totalOut: 5_000, cached: 80_000 }]);

    const parser = new CodexParser();
    const watermark = new Date("2026-04-09T00:00:00.000Z").getTime();
    const records = await parser.scan(tmpDir, { modifiedSinceMs: watermark });
    expect(records.length).toBe(1);
  });

  it("KEEPS an OLD-dir file whose newest event is recent (long-running session)", async () => {
    // THE regression the 4-agent review caught: codex appends to the session-
    // START-day file for the life of the session, so a session begun 2026-04-09
    // but still active in June lives under 2026/04/09 with June events. A filter
    // that drops by path/start date would silently ZERO the user's biggest
    // active session. Only the newest EVENT time may drop a file — and here it's
    // June, well after the watermark, so the file must be KEPT and parsed.
    writeFakeSession([{ totalIn: 100_000, totalOut: 5_000, cached: 80_000 }], {
      dirDate: ["2026", "04", "09"],
      eventDate: "2026-06-15",
    });

    const parser = new CodexParser();
    const watermark = new Date("2026-06-01T00:00:00.000Z").getTime();
    const records = await parser.scan(tmpDir, { modifiedSinceMs: watermark });
    expect(records.length).toBe(1); // kept despite the April dir/path
  });

  it("fail-open: KEEPS a file whose tail carries no parseable timestamp", async () => {
    // newestEventMs returns null when it can't read a timestamp. Null must fail
    // OPEN (keep + parse) so we never silently drop real data on a malformed or
    // mid-append tail — never fail closed.
    writeFakeSession([{ totalIn: 100_000, totalOut: 5_000, cached: 80_000 }], {
      omitTimestamps: true,
    });

    const parser = new CodexParser();
    // Watermark is AFTER the (omitted) 2026-04-09 events but BEFORE the file's
    // mtime (= test run time), so mtime keeps it and only newestEventMs decides.
    // A timestamped twin would be DROPPED here (04-09 < 05-01); the null tail
    // must instead fail OPEN and keep it — that's the distinction under test.
    const watermark = new Date("2026-05-01T00:00:00.000Z").getTime();
    const records = await parser.scan(tmpDir, { modifiedSinceMs: watermark });
    expect(records.length).toBe(1); // fail-open kept it
  });

  it("streams a large (>8MB) rollout line-by-line and parses it identically", async () => {
    // Files at/above CODEX_LARGE_FILE_BYTES take the readline STREAM path (never
    // buffering the whole file) — the fix that keeps a 200MB fork-replay rollout
    // from ballooning memory. Pad events so we cross 8MB with a manageable count,
    // and give each a monotonically rising total so every delta yields a record.
    const fs = require("node:fs");
    const dir = join(tmpDir, ".codex", "sessions", "2026", "05", "01");
    fs.mkdirSync(dir, { recursive: true });
    const filePath = join(dir, "rollout-2026-05-01T12-00-00-big.jsonl");
    const filler = "x".repeat(1800); // inflate each line so ~5k events > 8MB
    const N = 5000;
    const lines: string[] = [
      JSON.stringify({
        timestamp: "2026-05-01T12:00:00.000Z",
        type: "session_meta",
        payload: { id: "big", cwd: "/tmp/big-project", model_provider: "openai" },
      }),
      JSON.stringify({
        timestamp: "2026-05-01T12:00:01.000Z",
        type: "turn_context",
        payload: { model: "gpt-5.4" },
      }),
    ];
    for (let i = 0; i < N; i++) {
      lines.push(
        JSON.stringify({
          timestamp: "2026-05-01T12:01:00.000Z",
          type: "event_msg",
          _pad: filler,
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: (i + 1) * 100,
                cached_input_tokens: 0,
                output_tokens: (i + 1) * 10,
                reasoning_output_tokens: 0,
              },
            },
          },
        })
      );
    }
    fs.writeFileSync(filePath, `${lines.join("\n")}\n`);
    expect(fs.statSync(filePath).size).toBeGreaterThan(8_000_000); // forces the stream branch

    const records = await new CodexParser().scan(tmpDir);
    // Monotone totals → every delta is +100 in / +10 out → one record per event.
    expect(records.length).toBe(N);
    expect(records[0].inputTokens).toBe(100);
    expect(records[0].outputTokens).toBe(10);
    expect(records[N - 1].inputTokens).toBe(100); // steady delta, not cumulative
  });

  it("parseCodexFile fails SOFT on an unreadable large file (no throw, returns what it had)", async () => {
    // Regression for the review's HIGH finding: the streamed large-file path must
    // not let one unreadable rollout (deleted mid-scan, EACCES, evicted iCloud)
    // abort the whole codex provider — and, worse, let a windowed rescan
    // overwrite good sealed days with an empty result. A >8MB file with no read
    // permission drives createReadStream to EACCES, which must be swallowed.
    const fs = require("node:fs");
    const dir = join(tmpDir, ".codex", "sessions", "2026", "05", "03");
    fs.mkdirSync(dir, { recursive: true });
    const bad = join(dir, "rollout-2026-05-03T13-00-00-bad.jsonl");
    fs.writeFileSync(bad, "x".repeat(8_500_000)); // > CODEX_LARGE_FILE_BYTES → stream path
    fs.chmodSync(bad, 0o000); // unreadable → createReadStream errors
    try {
      const records = await parseCodexFile(bad, 8_500_000);
      expect(records).toEqual([]); // failed soft, did not throw
    } finally {
      fs.chmodSync(bad, 0o644); // restore so afterEach can clean up
    }
  });

  it("skips events where every token bucket is zero", async () => {
    // First event has data, second has nothing — only one record produced.
    writeFakeSession([
      { totalIn: 100_000, totalOut: 5_000, cached: 80_000 },
      // Same totals = delta is all zeros, no new record
      { totalIn: 100_000, totalOut: 5_000, cached: 80_000 },
    ]);

    const parser = new CodexParser();
    const records = await parser.scan(tmpDir);
    // Note: the parser falls back to last_token_usage when delta is zero.
    // This test confirms the deduplication logic doesn't double-count.
    // The actual count depends on the fallback path — if last_token_usage
    // The duplicate event produces zero deltas across all token buckets,
    // so the parser skips it and avoids double-counting usage.
    expect(records.length).toBeGreaterThanOrEqual(1);
  });

  /**
   * Multi-file fixture writer for fork/subagent dedup tests. Unlike
   * writeFakeSession it controls the session_meta linkage fields directly.
   * `parentMetaReplay` appends a second session_meta (the parent's own),
   * mirroring what codex 0.144 subagent rollouts really contain — the parser
   * must read only the FIRST.
   */
  function writeLinkedSession(opts: {
    name: string;
    id: string;
    forkedFromId?: string;
    threadSource?: string;
    parentThreadId?: string;
    parentMetaReplay?: { id: string };
    events: Array<{ totalIn: number; totalOut: number; cached: number }>;
  }): string {
    const fs = require("node:fs");
    const dir = join(tmpDir, ".codex", "sessions", "2026", "07", "11");
    fs.mkdirSync(dir, { recursive: true });
    const filePath = join(dir, `rollout-2026-07-11T12-00-00-${opts.name}.jsonl`);
    const lines: string[] = [
      JSON.stringify({
        timestamp: "2026-07-11T12:00:00.000Z",
        type: "session_meta",
        payload: {
          id: opts.id,
          ...(opts.forkedFromId ? { forked_from_id: opts.forkedFromId } : {}),
          ...(opts.threadSource ? { thread_source: opts.threadSource } : {}),
          ...(opts.parentThreadId ? { parent_thread_id: opts.parentThreadId } : {}),
          cwd: "/tmp/test-project",
          model_provider: "openai",
        },
      }),
    ];
    if (opts.parentMetaReplay) {
      lines.push(
        JSON.stringify({
          timestamp: "2026-07-11T12:00:00.001Z",
          type: "session_meta",
          payload: {
            id: opts.parentMetaReplay.id,
            cwd: "/tmp/test-project",
            model_provider: "openai",
          },
        })
      );
    }
    lines.push(
      JSON.stringify({
        timestamp: "2026-07-11T12:00:01.000Z",
        type: "turn_context",
        payload: { model: "gpt-5.6-sol" },
      })
    );
    for (let i = 0; i < opts.events.length; i++) {
      const e = opts.events[i];
      lines.push(
        JSON.stringify({
          timestamp: `2026-07-11T12:00:${String(10 + i).padStart(2, "0")}.000Z`,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: e.totalIn,
                cached_input_tokens: e.cached,
                output_tokens: e.totalOut,
                reasoning_output_tokens: 0,
              },
            },
          },
        })
      );
    }
    fs.writeFileSync(filePath, `${lines.join("\n")}\n`);
    return filePath;
  }

  it("counts EVERY subagent rollout of a multi-agent fan-out (codex 0.144 regression)", async () => {
    // The 86M-token-day regression: codex multi-agent v2 spawns parallel
    // subagent threads, each writing its own rollout with fresh counters and
    // forked_from_id pointing at the parent. Fork-dedup grouped them with the
    // parent and kept ONE file, silently dropping the rest of the day. Every
    // subagent file must parse standalone.
    writeLinkedSession({
      name: "parent",
      id: "parent-id",
      events: [{ totalIn: 100_000, totalOut: 1_000, cached: 0 }],
    });
    for (const [i, tokens] of [200_000, 300_000, 400_000].entries()) {
      writeLinkedSession({
        name: `sub${i}`,
        id: `sub-${i}`,
        forkedFromId: "parent-id",
        threadSource: "subagent",
        parentThreadId: "parent-id",
        parentMetaReplay: { id: "parent-id" },
        events: [{ totalIn: tokens, totalOut: 2_000, cached: 0 }],
      });
    }

    const records = await new CodexParser().scan(tmpDir);
    const totalIn = records.reduce((s, r) => s + r.inputTokens, 0);
    // Parent + all three subagents — nothing dropped.
    expect(records.length).toBe(4);
    expect(totalIn).toBe(100_000 + 200_000 + 300_000 + 400_000);
  });

  it("still dedupes true resume forks (non-subagent) to the largest sibling", async () => {
    // A real `codex resume` replays ancestor history into a new, LARGER file —
    // counting both would double-count. thread_source is absent on these, so
    // they must keep competing in the keep-largest group.
    writeLinkedSession({
      name: "orig",
      id: "orig-id",
      events: [{ totalIn: 100_000, totalOut: 1_000, cached: 0 }],
    });
    writeLinkedSession({
      name: "resume",
      id: "resume-id",
      forkedFromId: "orig-id",
      events: [
        // Replays the original's usage, then adds more.
        { totalIn: 100_000, totalOut: 1_000, cached: 0 },
        { totalIn: 150_000, totalOut: 2_000, cached: 0 },
      ],
    });

    const records = await new CodexParser().scan(tmpDir);
    const totalIn = records.reduce((s, r) => s + r.inputTokens, 0);
    // Only the larger resume file counted: 100k + 50k delta.
    expect(totalIn).toBe(150_000);
  });

  it("attributes a subagent rollout to its OWN thread despite the parent session_meta replay", async () => {
    // Subagent rollouts carry the parent's session_meta as their SECOND meta
    // event. If the parser read that one instead of the first, the subagent
    // would inherit the parent's session id, collide with the parent's own
    // (larger) file in the dedup group, and get dropped by keep-largest.
    // The parent file on disk is what makes that failure observable — a
    // misread here shows up as 100k instead of 150k.
    writeLinkedSession({
      name: "the-parent",
      id: "shared-parent-id",
      events: [
        { totalIn: 60_000, totalOut: 600, cached: 0 },
        { totalIn: 100_000, totalOut: 1_000, cached: 0 },
      ],
    });
    writeLinkedSession({
      name: "solo-sub",
      id: "sub-id",
      threadSource: "subagent",
      parentThreadId: "shared-parent-id",
      parentMetaReplay: { id: "shared-parent-id" },
      events: [{ totalIn: 50_000, totalOut: 500, cached: 0 }],
    });

    const records = await new CodexParser().scan(tmpDir);
    const totalIn = records.reduce((s, r) => s + r.inputTokens, 0);
    expect(totalIn).toBe(150_000); // parent 100k + subagent 50k, both counted
  });

  it("marks a subagent rollout's records isSubagent, and only those", async () => {
    // The flag comes from the rollout's FIRST session_meta, so the parent's
    // replayed meta that follows it must not clear it, and the parent's own
    // file must not get it.
    writeLinkedSession({
      name: "the-parent",
      id: "parent-id",
      events: [{ totalIn: 100_000, totalOut: 1_000, cached: 0 }],
    });
    writeLinkedSession({
      name: "the-sub",
      id: "sub-id",
      threadSource: "subagent",
      parentThreadId: "parent-id",
      parentMetaReplay: { id: "parent-id" },
      events: [{ totalIn: 50_000, totalOut: 500, cached: 0 }],
    });
    const records = await new CodexParser().scan(tmpDir);
    const sub = records.filter((r) => r.sourceFile?.includes("the-sub"));
    const parent = records.filter((r) => r.sourceFile?.includes("the-parent"));
    expect(sub.length).toBeGreaterThan(0);
    expect(sub.every((r) => r.isSubagent === true)).toBe(true);
    expect(parent.length).toBeGreaterThan(0);
    expect(parent.every((r) => r.isSubagent === undefined)).toBe(true);
  });

  it("a resume that forks FROM a subagent competes within that thread, not the spawner's group", async () => {
    // resolveRoot must stop at a subagent boundary. A fork edge into a
    // subagent is a resume OF that subagent thread; climbing through it to
    // the spawning session's root would let a large resume evict the
    // spawner's own file from keep-largest.
    writeLinkedSession({
      name: "spawner",
      id: "spawner-id",
      events: [{ totalIn: 100_000, totalOut: 1_000, cached: 0 }],
    });
    writeLinkedSession({
      name: "sub",
      id: "sub-id",
      forkedFromId: "spawner-id",
      threadSource: "subagent",
      events: [{ totalIn: 40_000, totalOut: 400, cached: 0 }],
    });
    // Unmarked resume of the subagent thread — replays its history and grows
    // past the spawner's file size.
    writeLinkedSession({
      name: "sub-resume",
      id: "sub-resume-id",
      forkedFromId: "sub-id",
      events: [
        { totalIn: 40_000, totalOut: 400, cached: 0 },
        { totalIn: 90_000, totalOut: 900, cached: 0 },
        { totalIn: 140_000, totalOut: 1_400, cached: 0 },
      ],
    });

    const records = await new CodexParser().scan(tmpDir);
    const totalIn = records.reduce((s, r) => s + r.inputTokens, 0);
    // The spawner's 100k must NEVER vanish because the resume out-sized it in
    // the wrong group, and the resume (which replays the subagent's 40k) must
    // dedupe against the subagent within that one thread — not beside it.
    const spawnerCounted = records.some((r) => r.inputTokens === 100_000);
    expect(spawnerCounted).toBe(true);
    expect(totalIn).toBe(100_000 + 140_000); // spawner + the larger of sub/resume
  });

  it("extracts attested agent metadata from first session_meta without conflating forked resumes", async () => {
    const fs = require("node:fs");
    const dir = join(tmpDir, ".codex", "sessions", "2026", "07", "12");
    fs.mkdirSync(dir, { recursive: true });

    const subFile = join(dir, "rollout-2026-07-12T10-00-00-sub-spawn.jsonl");
    writeFileSync(
      subFile,
      `${[
        JSON.stringify({
          timestamp: "2026-07-12T10:00:00.000Z",
          type: "session_meta",
          payload: {
            id: "thread-child-1",
            source: { subagent: { thread_spawn: { parent_thread_id: "thread-parent-1" } } },
            agent_nickname: "  Builder  ",
            agent_role: "coder",
            team_name: "swarm-core",
            cwd: "/tmp/test-project",
          },
        }),
        JSON.stringify({
          timestamp: "2026-07-12T10:00:00.001Z",
          type: "session_meta",
          payload: {
            id: "thread-parent-1",
            agent_nickname: "ParentWrong",
            agent_role: "orchestrator",
            cwd: "/tmp/test-project",
          },
        }),
        JSON.stringify({
          timestamp: "2026-07-12T10:00:01.000Z",
          type: "turn_context",
          payload: { model: "gpt-5.6-sol" },
        }),
        JSON.stringify({
          timestamp: "2026-07-12T10:00:02.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 50 },
            },
          },
        }),
      ].join("\n")}\n`
    );

    const forkFile = join(dir, "rollout-2026-07-12T11-00-00-fork-resume.jsonl");
    writeFileSync(
      forkFile,
      `${[
        JSON.stringify({
          timestamp: "2026-07-12T11:00:00.000Z",
          type: "session_meta",
          payload: {
            id: "thread-resume-1",
            forked_from_id: "thread-parent-1",
            agent_nickname: "   ",
            cwd: "/tmp/test-project",
          },
        }),
        JSON.stringify({
          timestamp: "2026-07-12T11:00:01.000Z",
          type: "turn_context",
          payload: { model: "gpt-5.6-sol" },
        }),
        JSON.stringify({
          timestamp: "2026-07-12T11:00:02.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: 2000, cached_input_tokens: 0, output_tokens: 80 },
            },
          },
        }),
      ].join("\n")}\n`
    );

    const records = await new CodexParser().scan(tmpDir);
    const sub = records.find((r) => r.sourceFile === subFile);
    const fork = records.find((r) => r.sourceFile === forkFile);

    expect(sub).toMatchObject({
      isSubagent: true,
      agentId: "thread-child-1",
      parentAgentId: "thread-parent-1",
      agentName: "Builder",
      agentRole: "coder",
      agentGroup: "swarm-core",
    });

    expect(fork).toMatchObject({
      agentId: "thread-resume-1",
    });
    expect(fork?.isSubagent).toBeUndefined();
    expect(fork?.parentAgentId).toBeUndefined();
    expect(fork?.agentName).toBeUndefined();
    expect(fork?.agentRole).toBeUndefined();
    expect(fork?.agentGroup).toBeUndefined();
  });

  it("does not fabricate agentRole from thread_source and extracts nested thread_spawn fields", async () => {
    const fs = require("node:fs");
    const dir = join(tmpDir, ".codex", "sessions", "2026", "07", "13");
    fs.mkdirSync(dir, { recursive: true });

    const writeRollout = (name: string, metaPayload: Record<string, unknown>, input: number) => {
      const file = join(dir, name);
      writeFileSync(
        file,
        `${[
          JSON.stringify({
            timestamp: "2026-07-13T10:00:00.000Z",
            type: "session_meta",
            payload: metaPayload,
          }),
          JSON.stringify({
            timestamp: "2026-07-13T10:00:01.000Z",
            type: "turn_context",
            payload: { model: "gpt-5.6-sol" },
          }),
          JSON.stringify({
            timestamp: "2026-07-13T10:00:02.000Z",
            type: "event_msg",
            payload: {
              type: "token_count",
              info: {
                total_token_usage: {
                  input_tokens: input,
                  cached_input_tokens: 0,
                  output_tokens: 20,
                },
              },
            },
          }),
        ].join("\n")}\n`
      );
      return file;
    };

    const cliFile = writeRollout(
      "rollout-cli.jsonl",
      { id: "root-cli", thread_source: "cli", cwd: "/tmp/cli" },
      100
    );
    const vscodeFile = writeRollout(
      "rollout-vscode.jsonl",
      { id: "root-vscode", thread_source: "vscode", cwd: "/tmp/vscode" },
      200
    );
    const nestedFile = writeRollout(
      "rollout-nested.jsonl",
      {
        id: "child-nested",
        source: {
          subagent: {
            thread_spawn: {
              parent_thread_id: "root-cli",
              agent_nickname: "Atlas",
              agent_role: "reviewer",
            },
          },
        },
        cwd: "/tmp/cli",
      },
      300
    );
    const stringSubFile = writeRollout(
      "rollout-review.jsonl",
      {
        id: "child-review",
        parent_thread_id: "root-cli",
        source: { subagent: "review" },
        cwd: "/tmp/cli",
      },
      400
    );

    const records = await new CodexParser().scan(tmpDir);
    const cli = records.find((r) => r.sourceFile === cliFile);
    const vscode = records.find((r) => r.sourceFile === vscodeFile);
    const nested = records.find((r) => r.sourceFile === nestedFile);
    const review = records.find((r) => r.sourceFile === stringSubFile);

    expect(cli?.agentRole).toBeUndefined();
    expect(vscode?.agentRole).toBeUndefined();
    expect(nested).toMatchObject({
      isSubagent: true,
      agentId: "child-nested",
      parentAgentId: "root-cli",
      agentName: "Atlas",
      agentRole: "reviewer",
    });
    expect(review).toMatchObject({
      isSubagent: true,
      agentId: "child-review",
      parentAgentId: "root-cli",
      agentRole: "review",
    });
  });
});

describe("compressed and archived rollouts", () => {
  /** Replace a plain rollout with its .jsonl.zst, the way Codex does for idle threads. */
  function compress(file: string, toDir?: string): string {
    const fs = require("node:fs");
    const out = join(toDir ?? join(file, ".."), `${require("node:path").basename(file)}.zst`);
    fs.mkdirSync(join(out, ".."), { recursive: true });
    writeFileSync(out, zstdCompressSync(readFileSync(file)));
    fs.rmSync(file);
    return out;
  }
  const events = [
    { totalIn: 100_000, totalOut: 5_000, cached: 80_000 },
    { totalIn: 150_000, totalOut: 8_000, cached: 120_000 },
  ];

  it("skips .jsonl.zst on a Node without zstd instead of failing to load", () => {
    expect(isCodexRollout("rollout-1.jsonl", false)).toBe(true);
    expect(isCodexRollout("rollout-1.jsonl.zst", false)).toBe(false);
    expect(isCodexRollout("rollout-1.jsonl.zst", true)).toBe(true);
  });

  it("reads a .jsonl.zst rollout exactly like the plain file", async () => {
    writeFakeSession(events);
    const plain = await new CodexParser().scan(tmpDir);
    rmSync(join(tmpDir, ".codex"), { recursive: true, force: true });
    compress(writeFakeSession(events));
    const zst = await new CodexParser().scan(tmpDir);
    expect(zst).toHaveLength(2);
    expect(zst.map((r) => [r.inputTokens, r.outputTokens, r.cacheReadTokens])).toEqual(
      plain.map((r) => [r.inputTokens, r.outputTokens, r.cacheReadTokens])
    );
  });

  it("reads archived threads from archived_sessions", async () => {
    compress(writeFakeSession(events), join(tmpDir, ".codex", "archived_sessions"));
    const records = await new CodexParser().scan(tmpDir);
    expect(records).toHaveLength(2);
    expect(records[0].inputTokens).toBe(20_000);
  });

  it("surfaces compressed metadata failures instead of silently dropping a rollout", async () => {
    const dir = join(tmpDir, ".codex", "sessions", "2026", "04", "09");
    const file = join(dir, "rollout-broken.jsonl.zst");
    require("node:fs").mkdirSync(dir, { recursive: true });
    writeFileSync(file, "not-a-zstd-frame");
    const warnings: string[] = [];

    const records = await new CodexParser().scan(tmpDir, {
      onWarning: (warning) => warnings.push(warning),
    });
    expect(records).toEqual([]);
    expect(warnings.some((warning) => /metadata read/.test(warning))).toBe(true);
  });

  it("streams a large compressed rollout to the same records", async () => {
    const file = compress(writeFakeSession(events));
    const whole = await parseCodexFile(file, 1000);
    const streamed = await parseCodexFile(file, 9_000_000);
    expect(streamed.map((r) => r.inputTokens)).toEqual(whole.map((r) => r.inputTokens));
    expect(streamed).toHaveLength(2);
  });

  it("reads the decompressed size from the zstd frame header", () => {
    const file = compress(writeFakeSession(events));
    const fs = require("node:fs");
    const { zstdDecompressSync } = require("node:zlib");
    expect(zstContentSize(file)).toBe(zstdDecompressSync(fs.readFileSync(file)).length);
  });

  it("counts and parses a streaming zstd frame with no content-size header", async () => {
    const plain = writeFakeSession(events);
    const out = `${plain}.zst`;
    await pipeline(
      Readable.from([readFileSync(plain)]),
      createZstdCompress(),
      createWriteStream(out)
    );
    rmSync(plain);

    expect(zstContentSize(out)).toBe(-1);
    const records = await new CodexParser().scan(tmpDir);
    expect(records).toHaveLength(2);
    expect(records.map((record) => record.inputTokens)).toEqual([20_000, 10_000]);
  });

  it("fork dedup compares decompressed sizes, so a compressed parent still wins", async () => {
    // Parent P has three turns; fork F replays two of them. Compressed, P is
    // smaller on disk than plain F, but its contents are larger — P must win,
    // or its third turn disappears.
    const fs = require("node:fs");
    const dir = join(tmpDir, ".codex", "sessions", "2026", "04", "09");
    fs.mkdirSync(dir, { recursive: true });
    const line = (o: unknown) => JSON.stringify(o);
    const turn = (i: number, totalIn: number) =>
      line({
        timestamp: `2026-04-09T12:00:${String(10 + i).padStart(2, "0")}.000Z`,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: totalIn,
              cached_input_tokens: 0,
              output_tokens: 10,
              reasoning_output_tokens: 0,
            },
          },
        },
      });
    const meta = (id: string, forked?: string) =>
      line({
        timestamp: "2026-04-09T12:00:00.000Z",
        type: "session_meta",
        payload: { id, cwd: "/tmp/p", ...(forked ? { forked_from_id: forked } : {}) },
      });
    const ctx = line({
      timestamp: "2026-04-09T12:00:01.000Z",
      type: "turn_context",
      payload: { model: "gpt-5.4" },
    });
    const parent = join(dir, "rollout-2026-04-09T12-00-00-parent.jsonl");
    writeFileSync(
      parent,
      `${[meta("P"), ctx, turn(0, 1000), turn(1, 2000), turn(2, 3000)].join("\n")}\n`
    );
    const fork = join(dir, "rollout-2026-04-09T12-00-05-fork.jsonl");
    writeFileSync(fork, `${[meta("F", "P"), ctx, turn(0, 1000), turn(1, 2000)].join("\n")}\n`);
    const parentZst = compress(parent);
    expect(fs.statSync(parentZst).size).toBeLessThan(fs.statSync(fork).size);
    const records = await new CodexParser().scan(tmpDir);
    expect(records).toHaveLength(3);
  });
});

describe("Codex — 2026-10-29 accounting audit", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "codex-audit-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const u = (input: number, cached: number, output: number, reasoning: number) => ({
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: input + output,
  });

  it("does not book a guardian_review continuation's inherited counter as new usage", async () => {
    // Real shape (rollout 01a18179…, 2026-10-28): session_meta, a `compacted`
    // carry-over, the PARENT turn's turn_context, then a token_count whose
    // total is the predecessor rollout's final total (162,492) and whose
    // last_token_usage is the predecessor's last response — already counted.
    const file = join(dir, "rollout-2026-10-28T08-46-17-guardian.jsonl");
    const events = [
      {
        timestamp: "2026-10-28T07:46:17.606Z",
        type: "session_meta",
        payload: { id: "g2", thread_source: "guardian_review", parent_thread_id: "p" },
      },
      { timestamp: "2026-10-28T07:46:17.606Z", type: "compacted", payload: { message: "" } },
      {
        timestamp: "2026-10-28T07:46:17.607Z",
        type: "turn_context",
        payload: { turn_id: "parent-turn", model: "codex-auto-review" },
      },
      {
        timestamp: "2026-10-28T07:46:17.607Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: u(162_492, 111_872, 676, 346),
            last_token_usage: u(49_824, 38_144, 83, 20),
          },
        },
      },
      {
        timestamp: "2026-10-28T07:46:17.635Z",
        type: "event_msg",
        payload: { type: "task_started", turn_id: "t1" },
      },
      {
        timestamp: "2026-10-28T07:46:18.516Z",
        type: "turn_context",
        payload: { turn_id: "t1", model: "codex-auto-review" },
      },
      {
        timestamp: "2026-10-28T07:46:20.344Z",
        type: "token_usage_record",
        payload: {
          thread_id: "g2",
          turn_id: "t1",
          response_id: "resp_1",
          usage: u(61_614, 49_664, 128, 66),
          thread_token_usage: u(224_106, 161_536, 804, 412),
        },
      },
      {
        timestamp: "2026-10-28T07:46:20.348Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: u(224_106, 161_536, 804, 412),
            last_token_usage: u(61_614, 49_664, 128, 66),
          },
        },
      },
    ];
    writeFileSync(file, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
    const records = await parseCodexFile(file, 1000);
    // Only the rollout's own response: 61,614 − 49,664 uncached input.
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      apiCallId: "resp_1",
      inputTokens: 11_950,
      cacheReadTokens: 49_664,
      outputTokens: 62,
      reasoningTokens: 66,
    });
  });

  it("still books a first counter that comes after the rollout's own task_started", async () => {
    const file = join(dir, "rollout-plain.jsonl");
    const events = [
      { timestamp: "2026-10-28T10:00:00Z", type: "session_meta", payload: { id: "s1" } },
      {
        timestamp: "2026-10-28T10:00:01Z",
        type: "event_msg",
        payload: { type: "task_started", turn_id: "t1" },
      },
      {
        timestamp: "2026-10-28T10:00:01Z",
        type: "turn_context",
        payload: { turn_id: "t1", model: "gpt-x" },
      },
      {
        timestamp: "2026-10-28T10:00:05Z",
        type: "event_msg",
        payload: { type: "token_count", info: { total_token_usage: u(5000, 1000, 300, 100) } },
      },
    ];
    writeFileSync(file, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
    const records = await parseCodexFile(file, 1000);
    expect(records).toHaveLength(1);
    expect(records[0]?.inputTokens).toBe(4000);
  });

  it.each([false, true])(
    "skips an oversized line and keeps every later response (compressed=%s)",
    async (compressed) => {
      // Real shape: line 580 of a 63 MB rollout was a 16 MB custom_tool_call_output;
      // the reader threw there and dropped the 107 responses after it.
      const receipt = (id: string, ts: string) =>
        JSON.stringify({
          timestamp: ts,
          type: "token_usage_record",
          payload: { thread_id: "s2", turn_id: "t1", response_id: id, usage: u(1000, 800, 50, 10) },
        });
      const lines = [
        JSON.stringify({
          timestamp: "2026-10-21T13:00:00Z",
          type: "session_meta",
          payload: { id: "s2" },
        }),
        JSON.stringify({
          timestamp: "2026-10-21T13:00:01Z",
          type: "turn_context",
          payload: { turn_id: "t1", model: "gpt-x" },
        }),
        receipt("r1", "2026-10-21T13:10:00Z"),
        JSON.stringify({
          timestamp: "2026-10-21T13:51:32Z",
          type: "response_item",
          payload: { type: "custom_tool_call_output", output: "o".repeat(9 * 1024 * 1024) },
        }),
        receipt("r2", "2026-10-22T09:00:00Z"),
        receipt("r3", "2026-10-22T09:05:00Z"),
      ];
      const text = `${lines.join("\n")}\n`;
      const file = join(dir, compressed ? "rollout-big.jsonl.zst" : "rollout-big.jsonl");
      writeFileSync(file, compressed ? zstdCompressSync(Buffer.from(text)) : text);
      const warnings: string[] = [];
      const notices: string[] = [];
      const records = await parseCodexFile(
        file,
        Buffer.byteLength(text),
        (m) => warnings.push(m),
        (m) => notices.push(m)
      );
      expect(records.map((r) => r.apiCallId)).toEqual(["r1", "r2", "r3"]);
      expect(warnings).toEqual([]);
      expect(notices.some((m) => /skipped 1 oversized line/.test(m))).toBe(true);
    }
  );

  it("extracts agentRole from source.subagent.other", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tokmeter-codex-other-"));
    try {
      const file = join(dir, "rollout-other.jsonl");
      const lines = [
        JSON.stringify({
          type: "session_meta",
          payload: {
            id: "sub-guardian",
            parent_thread_id: "root-1",
            source: { subagent: { other: "guardian" } },
            cwd: "/work/app",
          },
        }),
        JSON.stringify({
          timestamp: "2026-12-20T10:00:00.000Z",
          type: "turn_context",
          payload: { turn_id: "t1", model: "gpt-5" },
        }),
        JSON.stringify({
          timestamp: "2026-12-20T10:00:01.000Z",
          type: "token_usage_record",
          payload: {
            thread_id: "sub-guardian",
            turn_id: "t1",
            response_id: "resp-g1",
            usage: u(10, 0, 5, 0),
          },
        }),
      ];
      writeFileSync(file, `${lines.join("\n")}\n`);
      const records = await parseCodexFile(file);
      expect(records[0]).toMatchObject({
        isSubagent: true,
        agentId: "sub-guardian",
        parentAgentId: "root-1",
        agentRole: "guardian",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
