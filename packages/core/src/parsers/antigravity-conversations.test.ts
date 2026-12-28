/**
 * Antigravity 2.x conversation databases (~/.gemini/antigravity{,-cli}/
 * conversations/<cascade>.db). Fixtures are built at the wire level with the
 * shapes found in real files (2026-11-17): a retried generation with two
 * calls, a 64-bit -1 varint, nested doubles, a generation with no start
 * time, a "-default" model alias, and a WAL database with an empty -wal
 * (what macOS SQLite leaves). Ids, paths and text are made up.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localDateKey } from "../date-utils.js";
import { execSql } from "../test-sqlite.js";
import { AntigravityParser } from "./antigravity.js";
import { canonicalizeAntigravityModel, readConversationDb } from "./antigravity-conversations.js";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "antigravity-conv-test-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

// ─── Wire-format writer ─────────────────────────────────────────────

function varint(value: number | bigint): Buffer {
  let v = BigInt(value);
  const out: number[] = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) b |= 0x80;
    out.push(b);
  } while (v !== 0n);
  return Buffer.from(out);
}
const tag = (n: number, w: number) => varint((n << 3) | w);
const vf = (n: number, v: number | bigint) => Buffer.concat([tag(n, 0), varint(v)]);
const bf = (n: number, b: Buffer | string) => {
  const buf = typeof b === "string" ? Buffer.from(b) : b;
  return Buffer.concat([tag(n, 2), varint(buf.length), buf]);
};
const f64 = (n: number, x: number) => {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(x);
  return Buffer.concat([tag(n, 1), b]);
};
const msg = (...parts: Buffer[]) => Buffer.concat(parts);
const stamp = (ms: number) => msg(vf(1, Math.floor(ms / 1000)), vf(2, (ms % 1000) * 1e6));
const kv = (k: string, v: string) => bf(20, msg(bf(1, k), bf(2, v)));

interface Usage {
  input: number;
  thinking: number;
  response: number;
  cacheRead?: number;
  id?: string;
}

function usage(u: Usage): Buffer {
  return msg(
    vf(1, 1016),
    vf(2, u.input),
    vf(3, u.thinking + u.response),
    ...(u.cacheRead ? [vf(5, u.cacheRead)] : []),
    vf(6, 24),
    vf(9, u.thinking),
    vf(10, u.response),
    ...(u.id ? [bf(11, u.id)] : [])
  );
}

function generation(opts: {
  calls: Usage[];
  startMs?: number;
  modelId?: string;
  display?: string;
  modelEnum?: string;
  parentCascadeId?: string;
  subagentType?: string;
  cascadeId?: string;
  rootCascadeId?: string;
  lastStep: number;
  noCalls?: boolean;
}): Buffer {
  const sum: Usage = {
    input: opts.calls.reduce((a, c) => a + c.input, 0),
    thinking: opts.calls.reduce((a, c) => a + c.thinking, 0),
    response: opts.calls.reduce((a, c) => a + c.response, 0),
    cacheRead: opts.calls.reduce((a, c) => a + (c.cacheRead ?? 0), 0),
    id: opts.calls[0]?.id,
  };
  const timing = msg(
    vf(2, 18446744073709551615n),
    ...(opts.startMs ? [bf(4, stamp(opts.startMs))] : [])
  );
  const gen = msg(
    vf(3, 1016),
    bf(4, usage(sum)),
    bf(9, timing),
    // Sampling settings, with doubles (wire type 1), as real rows carry.
    bf(15, msg(vf(1, 1), f64(5, 1), f64(6, 0.4), bf(9, "<|user|>"))),
    ...(opts.noCalls
      ? []
      : opts.calls.map((c, i) =>
          bf(
            17,
            msg(
              bf(2, usage(c)),
              ...(i === 0 && opts.calls.length > 1 ? [bf(3, "model output error")] : [])
            )
          )
        )),
    ...(opts.modelId ? [bf(19, opts.modelId)] : []),
    ...(opts.modelEnum ? [kv("model_enum", opts.modelEnum)] : []),
    ...(opts.parentCascadeId ? [kv("parent_cascade_id", opts.parentCascadeId)] : []),
    ...(opts.subagentType ? [kv("subagent_type", opts.subagentType)] : []),
    ...(opts.cascadeId ? [kv("cascade_id", opts.cascadeId)] : []),
    ...(opts.rootCascadeId ? [kv("root_cascade_id", opts.rootCascadeId)] : []),
    kv("last_step_index", String(opts.lastStep)),
    ...(opts.display ? [bf(21, opts.display)] : [])
  );
  return msg(bf(2, ""), bf(4, "exec-1"), bf(1, gen));
}

const hex = (b: Buffer) => `X'${b.toString("hex")}'`;

function seedConversation(
  cascade: string,
  gens: Buffer[],
  steps: { idx: number; ms: number }[],
  opts: { app?: string; workspace?: string } = {}
): string {
  const dir = join(home, ".gemini", opts.app ?? "antigravity", "conversations");
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, `${cascade}.db`);
  const blob = msg(bf(7, opts.workspace ?? "file:///work/demo-app"));
  const sql = [
    "PRAGMA journal_mode=WAL;",
    "BEGIN;",
    "CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, metadata blob);",
    "CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer);",
    "CREATE TABLE trajectory_metadata_blob (id text PRIMARY KEY, data blob);",
    ...steps.map(
      (s) =>
        `INSERT INTO steps VALUES (${s.idx}, 15, ${hex(msg(bf(1, stamp(s.ms)), bf(12, "exec-1")))});`
    ),
    ...gens.map((g, i) => `INSERT INTO gen_metadata VALUES (${i}, ${hex(g)}, ${g.length});`),
    `INSERT INTO trajectory_metadata_blob VALUES ('main', ${hex(blob)});`,
    "COMMIT;",
  ].join("\n");
  execSql(dbPath, sql);
  // As Antigravity leaves a conversation once it's closed: no -shm, no -wal.
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
  return dbPath;
}

const T0 = new Date(2026, 10, 17, 12, 0, 0).getTime();

// Commit from a second connection at a deterministic point in the first read.
function onQuery(fragment: string, commit: () => void) {
  const prepare = DatabaseSync.prototype.prepare;
  let pending = true;
  return vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
    this: DatabaseSync,
    sql: string
  ) {
    if (pending && sql.includes(fragment)) {
      pending = false;
      commit();
    }
    return prepare.call(this, sql);
  });
}

describe("Antigravity conversation databases", () => {
  // The published Node entry runs in a real worker without a TS loader.
  const workerModule = new URL("../../dist/parsers/antigravity-reader.js", import.meta.url);
  it.skipIf(!existsSync(workerModule))(
    "keeps concurrent worker results separate across batches and read errors",
    async () => {
      const { ConversationReader }: typeof import("./antigravity-reader.js") = await import(
        workerModule.href
      );
      const reader = ConversationReader.forScan();
      if (!reader) throw new Error("Compiled Node reader unavailable");
      const gens = Array.from({ length: 521 }, (_, i) =>
        generation({
          calls: [{ input: i + 1, response: 2, thinking: 3, id: `row-${i}` }],
          lastStep: i,
          modelId: "gemini-2.5-pro",
          modelEnum: "M97",
        })
      );
      const steps = Array.from({ length: 4100 }, (_, idx) => ({ idx, ms: T0 + idx * 1000 }));
      const path = seedConversation("worker", gens, steps);
      const broken = join(home, "broken.db");
      writeFileSync(broken, "not a database");
      try {
        const [result, names] = await Promise.all([
          reader.read(path, false),
          reader.read(path, true),
          expect(reader.read(broken, false)).rejects.toThrow(),
        ]);
        expect(result.stepTimes).toEqual(steps.map((s) => s.ms));
        expect(result.gens.map((g) => g.calls[0].apiCallId)).toEqual(
          gens.map((_, i) => `row-${i}`)
        );
        expect(result.gens.at(-1)).toMatchObject({
          timestamp: steps[520].ms,
          calls: [{ inputTokens: 521, outputTokens: 2, reasoningTokens: 3 }],
        });
        expect(names.ids.get("M97")).toBe("gemini-2.5-pro");
        expect(result.cwd).toBe("/work/demo-app");
      } finally {
        await reader.close();
      }
    }
  );

  it("keeps step timestamps and usage on one WAL snapshot", async () => {
    const make = (input: number) =>
      generation({
        calls: [{ input, response: 1, thinking: 0, id: "wal-hit" }],
        lastStep: 0,
      });
    const path = seedConversation("working", [make(3)], [{ idx: 0, ms: T0 }]);
    const writer = new DatabaseSync(path);
    writer.exec("PRAGMA wal_autocheckpoint=0; CREATE TABLE keep_wal (id INTEGER)");
    const metadata = msg(bf(1, stamp(T0 + 1000)));
    const write = writer.prepare("UPDATE gen_metadata SET data = ?");
    const retime = writer.prepare("UPDATE steps SET metadata = ?");
    const commit = vi.fn(() => {
      writer.exec("BEGIN");
      retime.run(metadata);
      write.run(make(9));
      writer.exec("COMMIT");
    });
    const reads = onQuery("idx, data FROM gen_metadata", commit);
    try {
      const first = await readConversationDb(path);
      expect(commit).toHaveBeenCalledOnce();
      expect(first).toMatchObject([{ timestamp: T0, inputTokens: 3 }]);
      expect(await readConversationDb(path)).toMatchObject([
        { timestamp: T0 + 1000, inputTokens: 9 },
      ]);
    } finally {
      reads.mockRestore();
      writer.close();
    }
  });

  it("streams conversation rows and invalidates model names written during a read", async () => {
    const make = (id: string, modelId?: string) =>
      generation({
        calls: [{ input: 3, thinking: 1, response: 2, id }],
        modelEnum: "M97",
        modelId,
        lastStep: 1,
      });
    const names = seedConversation("names", [make("a", "gemini-2.5-pro")], [{ idx: 1, ms: T0 }]);
    const active = seedConversation("recent", [make("b")], [{ idx: 1, ms: T0 }]);
    const writer = new DatabaseSync(names);
    writer.exec("PRAGMA wal_autocheckpoint=0; CREATE TABLE keep_wal (id INTEGER)");
    const update = writer.prepare("UPDATE gen_metadata SET data = ?");
    const reads = onQuery("SELECT data FROM gen_metadata", () => {
      update.run(make("a", "gemini-2.5-flash"));
    });
    const allRows = vi.spyOn(StatementSync.prototype, "all");
    try {
      const result = await readConversationDb(active, home);
      expect(result).toMatchObject([{ apiCallId: "b", model: "gemini-2.5-pro", timestamp: T0 }]);
      expect(await readConversationDb(active, home)).toMatchObject([{ model: "gemini-2.5-flash" }]);
      expect(allRows).not.toHaveBeenCalled();
    } finally {
      allRows.mockRestore();
      reads.mockRestore();
      writer.close();
    }
  });

  it("counts every call of a retried generation once, by response id", async () => {
    seedConversation(
      "cascade-a",
      [
        generation({
          startMs: T0,
          lastStep: 0,
          modelId: "gemini-pro-default",
          display: "Gemini 3.1 Pro (High)",
          modelEnum: "M16",
          calls: [
            { input: 2879, thinking: 504, response: 58, cacheRead: 77569, id: "resp-1" },
            { input: 3050, thinking: 322, response: 55, cacheRead: 77560, id: "resp-2" },
          ],
        }),
      ],
      [{ idx: 0, ms: T0 }]
    );

    const records = await new AntigravityParser().scan(home);
    expect(records).toHaveLength(2);
    const [a, b] = records.sort((x, y) => (x.apiCallId! < y.apiCallId! ? -1 : 1));
    expect(a).toMatchObject({
      provider: "antigravity",
      model: "gemini-3.1-pro",
      inputTokens: 2879,
      outputTokens: 58,
      reasoningTokens: 504,
      cacheReadTokens: 77569,
      cacheWriteTokens: 0,
      apiCallId: "resp-1",
      timestamp: T0,
    });
    expect(a.project).toContain("demo-app");
    expect(b.apiCallId).toBe("resp-2");
    // Thinking and response are separate buckets: their sum is the call's output.
    const out = records.reduce((s, r) => s + r.outputTokens + r.reasoningTokens, 0);
    expect(out).toBe(504 + 58 + 322 + 55);
    expect(a.usage?.inputTokens).toBe("direct");
    // Never written by Antigravity, so not claimed as measured.
    expect(a.usage?.cacheWriteTokens).toBe("not_exposed");
  });

  it("dates a generation with no start time by its last step", async () => {
    seedConversation(
      "cascade-b",
      [
        generation({
          lastStep: 3,
          modelId: "gemini-3.8-flash",
          calls: [{ input: 10, thinking: 0, response: 5, id: "r" }],
        }),
      ],
      [
        { idx: 0, ms: T0 - 86_400_000 },
        { idx: 3, ms: T0 },
      ]
    );
    const [r] = await new AntigravityParser().scan(home);
    expect(r.timestamp).toBe(T0);
    expect(r.timestampInferred).toBeUndefined();
    expect(localDateKey(r.timestamp)).toBe(localDateKey(T0));
  });

  it("names an alias-only row from its model enum in another conversation, even in a today scan", async () => {
    // The real shape: 398 calls carried only "gemini-pro-default" + M16, and
    // only other conversations named M16 "Gemini 3.1 Pro (High)".
    const named = seedConversation(
      "cascade-c1",
      [
        generation({
          startMs: T0 - 5 * 86_400_000,
          lastStep: 0,
          modelId: "gemini-pro-default",
          display: "Gemini 3.1 Pro (High)",
          modelEnum: "M16",
          calls: [{ input: 1, thinking: 0, response: 1, id: "c1" }],
        }),
      ],
      [{ idx: 0, ms: T0 - 5 * 86_400_000 }]
    );
    utimesSync(named, new Date(T0 - 5 * 86_400_000), new Date(T0 - 5 * 86_400_000));
    seedConversation(
      "cascade-c2",
      [
        generation({
          startMs: T0,
          lastStep: 0,
          modelId: "gemini-pro-default",
          modelEnum: "M16",
          calls: [{ input: 1, thinking: 0, response: 1, id: "c2" }],
        }),
      ],
      [{ idx: 0, ms: T0 }]
    );
    const today = await new AntigravityParser().scan(home, { modifiedSinceMs: T0 - 86_400_000 });
    expect(today.map((r) => r.model)).toEqual(["gemini-3.1-pro"]);
    const everything = await new AntigravityParser().scan(home);
    expect(everything.map((r) => r.model).sort()).toEqual(["gemini-3.1-pro", "gemini-3.1-pro"]);
  });

  it("prefers the id an enum carries elsewhere over a slug of the display name", async () => {
    seedConversation(
      "cascade-h1",
      [
        generation({
          startMs: T0,
          lastStep: 0,
          modelId: "claude-sonnet-4-6",
          modelEnum: "M35",
          calls: [{ input: 1, thinking: 0, response: 1, id: "h1" }],
        }),
      ],
      [{ idx: 0, ms: T0 }]
    );
    seedConversation(
      "cascade-h2",
      [
        generation({
          startMs: T0,
          lastStep: 0,
          display: "Claude Sonnet 4.6 (Thinking)",
          modelEnum: "M35",
          calls: [{ input: 1, thinking: 0, response: 1, id: "h2" }],
        }),
      ],
      [{ idx: 0, ms: T0 }]
    );
    const records = await new AntigravityParser().scan(home);
    expect(records.map((r) => r.model)).toEqual(["claude-sonnet-4-6", "claude-sonnet-4-6"]);
  });

  it("skips a call with no recorded time and says so, instead of guessing a date", async () => {
    seedConversation(
      "cascade-u",
      [
        generation({
          lastStep: 9,
          modelId: "gemini-3.8-flash",
          calls: [{ input: 10, thinking: 0, response: 5, id: "u" }],
        }),
      ],
      [{ idx: 0, ms: T0 }]
    );
    const notices: string[] = [];
    const warnings: string[] = [];
    const records = await new AntigravityParser().scan(home, {
      onNotice: (m) => notices.push(m),
      onWarning: (m) => warnings.push(m),
    });
    expect(records).toHaveLength(0);
    expect(notices.join("\n")).toContain("no time recorded");
    expect(warnings).toEqual([]);
  });

  it("leaves no -shm or -wal beside a closed conversation", async () => {
    const db = seedConversation(
      "cascade-s",
      [
        generation({
          startMs: T0,
          lastStep: 0,
          calls: [{ input: 1, thinking: 0, response: 1, id: "s" }],
        }),
      ],
      [{ idx: 0, ms: T0 }]
    );
    expect(await new AntigravityParser().scan(home)).toHaveLength(1);
    expect(existsSync(`${db}-shm`)).toBe(false);
    expect(existsSync(`${db}-wal`)).toBe(false);
  });

  it("reports an opened-but-not-continued conversation as inactive that day", async () => {
    // The real shape: a conversation last used on 09-23, opened on 11-11.
    // Its file changed on 11-11 but no step was added.
    const day = new Date(2026, 10, 11).getTime();
    const db = seedConversation(
      "cascade-o",
      [
        generation({
          startMs: day - 49 * 86_400_000,
          lastStep: 0,
          calls: [{ input: 1, thinking: 0, response: 1, id: "o1" }],
        }),
      ],
      [{ idx: 0, ms: day - 49 * 86_400_000 }]
    );
    const parser = new AntigravityParser();
    expect(await parser.databaseActiveBetween(db, day, day + 86_400_000)).toBe(false);
    expect(await parser.databaseActiveBetween(db, day - 49 * 86_400_000 - 3600_000, day)).toBe(
      true
    );
  });

  it("falls back to the generation total when no per-call entries exist", async () => {
    seedConversation(
      "cascade-d",
      [
        generation({
          startMs: T0,
          lastStep: 0,
          modelId: "claude-sonnet-4-6",
          noCalls: true,
          calls: [{ input: 100, thinking: 20, response: 30, cacheRead: 400, id: "tot" }],
        }),
      ],
      [{ idx: 0, ms: T0 }]
    );
    const records = await new AntigravityParser().scan(home);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      inputTokens: 100,
      outputTokens: 30,
      reasoningTokens: 20,
      cacheReadTokens: 400,
    });
  });

  it("reads the CLI's folder and keeps one record for a response id seen twice", async () => {
    const call = { input: 7, thinking: 1, response: 2, id: "shared-id" };
    seedConversation(
      "cascade-e",
      [generation({ startMs: T0, lastStep: 0, calls: [call] })],
      [{ idx: 0, ms: T0 }]
    );
    seedConversation(
      "cascade-f",
      [generation({ startMs: T0, lastStep: 0, calls: [call] })],
      [{ idx: 0, ms: T0 }],
      {
        app: "antigravity-cli",
      }
    );
    const records = await new AntigravityParser().scan(home);
    expect(records).toHaveLength(1);
  });

  it("skips databases older than modifiedSinceMs and lists them as usage databases", async () => {
    const old = seedConversation(
      "cascade-old",
      [
        generation({
          startMs: T0,
          lastStep: 0,
          calls: [{ input: 1, thinking: 0, response: 1, id: "o" }],
        }),
      ],
      [{ idx: 0, ms: T0 }]
    );
    utimesSync(old, new Date(T0 - 3 * 86_400_000), new Date(T0 - 3 * 86_400_000));
    const parser = new AntigravityParser();
    expect(await parser.scan(home, { modifiedSinceMs: T0 - 86_400_000 })).toHaveLength(0);
    expect(await parser.scan(home)).toHaveLength(1);
    expect(parser.usageDatabases(home)).toEqual([old]);
  });

  it("drops the empty summary record of a session that has a conversation database", async () => {
    seedConversation(
      "cascade-g",
      [
        generation({
          startMs: T0,
          lastStep: 0,
          calls: [{ input: 5, thinking: 0, response: 5, id: "g" }],
        }),
      ],
      [{ idx: 0, ms: T0 }]
    );
    // state.vscdb summary entry for the same cascade, plus one without a database.
    const entry = (id: string) => {
      const summary = msg(bf(1, "title"), bf(3, vf(1, Math.floor(T0 / 1000))));
      const wrapped = bf(1, Buffer.from(summary.toString("base64")));
      return bf(1, msg(bf(1, id), bf(2, wrapped)));
    };
    const value = msg(entry("cascade-g"), entry("cascade-none")).toString("base64");
    const dir = join(
      home,
      "Library",
      "Application Support",
      "Antigravity",
      "User",
      "globalStorage"
    );
    mkdirSync(dir, { recursive: true });
    execSql(
      join(dir, "state.vscdb"),
      `CREATE TABLE ItemTable (key TEXT UNIQUE, value TEXT);
INSERT INTO ItemTable VALUES ('antigravityUnifiedStateSync.trajectorySummaries', '${value}');`
    );
    const records = await new AntigravityParser().scan(home);
    expect(records).toHaveLength(2);
    const summary = records.find((r) => r.inputTokens === 0);
    expect(summary?.usage?.inputTokens).toBe("not_exposed");
    expect(records.find((r) => r.apiCallId === "g")?.inputTokens).toBe(5);
  });

  it("persists enum-name mappings across cache clears without changing model resolution", async () => {
    const { clearAntigravityCaches } = await import("./antigravity-conversations.js");
    const oldDb = seedConversation(
      "cascade-persist-1",
      [
        generation({
          startMs: T0 - 5 * 86_400_000,
          lastStep: 0,
          modelId: "gemini-pro-default",
          display: "Gemini 3.1 Pro (High)",
          modelEnum: "M99",
          calls: [{ input: 1, thinking: 0, response: 1, id: "p1" }],
        }),
      ],
      [{ idx: 0, ms: T0 - 5 * 86_400_000 }]
    );
    utimesSync(oldDb, new Date(T0 - 5 * 86_400_000), new Date(T0 - 5 * 86_400_000));
    seedConversation(
      "cascade-persist-2",
      [
        generation({
          startMs: T0,
          lastStep: 0,
          modelId: "gemini-pro-default",
          modelEnum: "M99",
          calls: [{ input: 2, thinking: 0, response: 2, id: "p2" }],
        }),
      ],
      [{ idx: 0, ms: T0 }]
    );

    const first = await new AntigravityParser().scan(home, { modifiedSinceMs: T0 - 86_400_000 });
    expect(first.map((r) => r.model)).toEqual(["gemini-3.1-pro"]);
    expect(existsSync(join(home, ".cache", "tokmeter", "antigravity-enum-names.json"))).toBe(true);

    clearAntigravityCaches();
    const second = await new AntigravityParser().scan(home, { modifiedSinceMs: T0 - 86_400_000 });
    expect(second.map((r) => r.model)).toEqual(["gemini-3.1-pro"]);
  });

  it("flushes enum-name cache from decodeCached even when modelNames() is not called", async () => {
    const { clearAntigravityCaches } = await import("./antigravity-conversations.js");
    clearAntigravityCaches();
    seedConversation(
      "cascade-real-id-only",
      [
        generation({
          startMs: T0,
          lastStep: 0,
          modelId: "gemini-3.8-flash",
          display: "Gemini 3.8 Flash",
          modelEnum: "M77",
          calls: [{ input: 3, thinking: 0, response: 4, id: "r77" }],
        }),
      ],
      [{ idx: 0, ms: T0 }]
    );

    const records = await new AntigravityParser().scan(home);
    expect(records).toHaveLength(1);
    const cacheFile = join(home, ".cache", "tokmeter", "antigravity-enum-names.json");
    expect(existsSync(cacheFile)).toBe(true);
    expect(readFileSync(cacheFile, "utf-8")).toContain("M77");
  });

  it("ignores malformed non-string entries in persisted enum cache instead of crashing", async () => {
    const { clearAntigravityCaches } = await import("./antigravity-conversations.js");
    clearAntigravityCaches();
    const db = seedConversation(
      "cascade-malformed-cache",
      [
        generation({
          startMs: T0,
          lastStep: 0,
          modelId: "gemini-pro-default",
          display: "Gemini 3.1 Pro (High)",
          modelEnum: "M55",
          calls: [{ input: 1, thinking: 0, response: 1, id: "m55" }],
        }),
      ],
      [{ idx: 0, ms: T0 }]
    );
    const cacheDir = join(home, ".cache", "tokmeter");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, "antigravity-enum-names.json"),
      JSON.stringify({
        version: 3,
        entries: {
          [db]: { key: "fake", ids: { M55: 12345 }, displays: { M55: { bad: true } } },
        },
      }),
      { mode: 0o600 }
    );

    const records = await new AntigravityParser().scan(home);
    expect(records.map((r) => r.model)).toEqual(["gemini-3.1-pro"]);
  });

  it("ignores stale version 1 enum cache files and rebuilds valid mappings", async () => {
    const { clearAntigravityCaches } = await import("./antigravity-conversations.js");
    clearAntigravityCaches();
    const db = seedConversation(
      "cascade-stale-v1",
      [
        generation({
          startMs: T0,
          lastStep: 0,
          modelId: "gemini-4-hydrogen-tiered-high",
          display: "Gemini 4 Hydrogen (High)",
          modelEnum: "M530",
          calls: [{ input: 10, thinking: 0, response: 2, id: "v1-call" }],
        }),
      ],
      [{ idx: 0, ms: T0 }]
    );
    const cacheDir = join(home, ".cache", "tokmeter");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, "antigravity-enum-names.json"),
      JSON.stringify({
        version: 1,
        entries: {
          [db]: { key: "stale", ids: { M530: "old-name" }, displays: {} },
        },
      }),
      { mode: 0o600 }
    );
    const records = await new AntigravityParser().scan(home);
    expect(records.map((r) => r.model)).toEqual(["gemini-4-hydrogen"]);
  });

  it("canonicalizes tiered/effort suffixes and orchestrator aliases while preserving distinct tiers", async () => {
    seedConversation(
      "cascade-canon",
      [
        generation({
          startMs: T0,
          lastStep: 0,
          modelId: "gemini-4-hydrogen-tiered-high",
          display: "Gemini 4 Hydrogen (High)",
          modelEnum: "M530",
          calls: [{ input: 10, thinking: 1, response: 2, id: "k-th" }],
        }),
        generation({
          startMs: T0 + 1000,
          lastStep: 0,
          modelId: "gemini-4-hydrogen-tiered-xhigh",
          display: "Gemini 4 Hydrogen (XHigh)",
          modelEnum: "M531",
          calls: [{ input: 11, thinking: 1, response: 2, id: "k-txh" }],
        }),
        generation({
          startMs: T0 + 2000,
          lastStep: 0,
          modelId: "gemini-flash-worker-agy",
          display: "Gemini 4 Hydrogen (Orchestrator)",
          modelEnum: "M669",
          calls: [{ input: 12, thinking: 1, response: 2, id: "k-worker" }],
        }),
        generation({
          startMs: T0 + 3000,
          lastStep: 0,
          modelId: "gemini-pro-orchestrator-neon",
          display: "Orchestrator (Neon)",
          modelEnum: "M537",
          calls: [{ input: 13, thinking: 1, response: 2, id: "k-orch" }],
        }),
        generation({
          startMs: T0 + 4000,
          lastStep: 0,
          modelId: "claude-opus-5-5-high",
          display: "Claude Opus 5.5 (High)",
          modelEnum: "M402",
          calls: [{ input: 14, thinking: 1, response: 2, id: "k-opus" }],
        }),
        generation({
          startMs: T0 + 5000,
          lastStep: 0,
          modelId: "claude-opus-4-6-thinking",
          display: "Claude Opus 4.6 (Thinking)",
          modelEnum: "M26",
          calls: [{ input: 15, thinking: 1, response: 2, id: "k-think" }],
        }),
        generation({
          startMs: T0 + 6000,
          lastStep: 0,
          modelId: "gemini-4-neon-fast",
          display: "Gemini 4 Neon Fast",
          modelEnum: "M999",
          calls: [{ input: 16, thinking: 1, response: 2, id: "k-fast" }],
        }),
        generation({
          startMs: T0 + 7000,
          lastStep: 0,
          modelId: "gemini-3.5-flash-lite",
          display: "Gemini 3.5 Flash Lite",
          modelEnum: "M198",
          calls: [{ input: 17, thinking: 1, response: 2, id: "k-lite" }],
        }),
      ],
      [{ idx: 0, ms: T0 }],
      { app: "antigravity-cli" }
    );

    const records = await new AntigravityParser().scan(home);
    const byId = new Map(records.map((r) => [r.apiCallId, r.model]));
    expect(byId.get("k-th")).toBe("gemini-4-hydrogen");
    expect(byId.get("k-txh")).toBe("gemini-4-hydrogen");
    expect(byId.get("k-worker")).toBe("gemini-4-hydrogen");
    expect(byId.get("k-orch")).toBe("gemini-4-neon");
    expect(byId.get("k-opus")).toBe("claude-opus-5-5");
    expect(byId.get("k-think")).toBe("claude-opus-4-6");
    expect(byId.get("k-fast")).toBe("gemini-4-neon-fast");
    expect(byId.get("k-lite")).toBe("gemini-3.5-flash-lite");
    expect(canonicalizeAntigravityModel("", "Claude Opus 5.5 (High)")).toBe("claude-opus-5-5");
    expect(canonicalizeAntigravityModel("", "Gemini 3.5 Flash Lite")).toBe("gemini-3.5-flash-lite");
    expect(canonicalizeAntigravityModel("claude-opus-4-6-thinking-high", "")).toBe(
      "claude-opus-4-6"
    );
    expect(canonicalizeAntigravityModel("gemini-pro-orchestrator-hydrogen-tiered-high", "")).toBe(
      "gemini-4-hydrogen"
    );
    expect(canonicalizeAntigravityModel("gemini-pro-orchestrator-helium", "")).toBe(
      "gemini-4-helium"
    );
    expect(canonicalizeAntigravityModel("gemini-pro-orchestrator", "Orchestrator (Carbon)")).toBe(
      "gemini-4-carbon"
    );
    expect(canonicalizeAntigravityModel("", "Gemini Carbon (Medium)")).toBe("gemini-4-carbon");
    expect(canonicalizeAntigravityModel("", "Gemini Neon (High)")).toBe("gemini-4-neon");
    expect(canonicalizeAntigravityModel("", "Gemini Helium (Low)")).toBe("gemini-4-helium");
    expect(canonicalizeAntigravityModel("", "Orchestrator (Neon)")).toBe("gemini-4-neon");
  });

  it("resolves bare orchestrator and avoids cross-poisoning shared placeholder enums", async () => {
    const { clearAntigravityCaches } = await import("./antigravity-conversations.js");
    clearAntigravityCaches();
    seedConversation(
      "cascade-shared-enum",
      [
        generation({
          startMs: T0,
          lastStep: 0,
          modelId: "gemini-pro-orchestrator",
          display: "Orchestrator (Carbon)",
          modelEnum: "M667",
          calls: [{ input: 10, thinking: 0, response: 2, id: "bare-orch" }],
        }),
        generation({
          startMs: T0 + 1000,
          lastStep: 0,
          modelId: "gemini-flash-worker-agy",
          display: "Gemini 4 Hydrogen (Orchestrator)",
          modelEnum: "M669",
          calls: [{ input: 11, thinking: 0, response: 2, id: "shared-h" }],
        }),
        generation({
          startMs: T0 + 2000,
          lastStep: 0,
          modelId: "gemini-flash-worker-agy",
          display: "Gemini Helium (Orchestrator)",
          modelEnum: "M669",
          calls: [{ input: 12, thinking: 0, response: 2, id: "shared-he" }],
        }),
        generation({
          startMs: T0 + 3000,
          lastStep: 0,
          modelId: "gemini-flash-worker-agy",
          display: "",
          modelEnum: "M669",
          calls: [{ input: 13, thinking: 0, response: 2, id: "shared-unlabeled" }],
        }),
      ],
      [{ idx: 0, ms: T0 }],
      { app: "antigravity-cli" }
    );

    const records = await new AntigravityParser().scan(home);
    const byId = new Map(records.map((r) => [r.apiCallId, r.model]));
    expect(byId.get("bare-orch")).toBe("gemini-4-carbon");
    expect(byId.get("shared-h")).toBe("gemini-4-hydrogen");
    expect(byId.get("shared-he")).toBe("gemini-4-helium");
    expect(byId.get("shared-unlabeled")).not.toBe("gemini-4-hydrogen");
  });

  it("tags subagent cascades via metadata and clears isSubagent if also seen on a root cascade", async () => {
    seedConversation(
      "cascade-root",
      [
        generation({
          startMs: T0,
          lastStep: 0,
          modelId: "gemini-4-hydrogen",
          cascadeId: "cascade-root",
          rootCascadeId: "cascade-root",
          calls: [
            { input: 50, thinking: 5, response: 5, id: "root-only" },
            { input: 60, thinking: 5, response: 5, id: "shared-root-wins" },
          ],
        }),
      ],
      [{ idx: 0, ms: T0 }],
      { app: "antigravity-cli" }
    );
    seedConversation(
      "cascade-child-1",
      [
        generation({
          startMs: T0 + 1000,
          lastStep: 0,
          modelId: "gemini-4-hydrogen-tiered-high",
          parentCascadeId: "cascade-root",
          subagentType: "teamwork_worker",
          cascadeId: "cascade-child-1",
          rootCascadeId: "cascade-root",
          calls: [
            { input: 100, thinking: 10, response: 10, id: "sub-worker" },
            { input: 60, thinking: 5, response: 5, id: "shared-root-wins" },
          ],
        }),
      ],
      [{ idx: 0, ms: T0 + 1000 }],
      { app: "antigravity-cli" }
    );
    seedConversation(
      "cascade-child-2",
      [
        generation({
          startMs: T0 + 2000,
          lastStep: 0,
          modelId: "gemini-4-hydrogen-tiered-xhigh",
          cascadeId: "cascade-child-2",
          rootCascadeId: "cascade-root",
          calls: [{ input: 200, thinking: 20, response: 20, id: "sub-root-diff" }],
        }),
      ],
      [{ idx: 0, ms: T0 + 2000 }],
      { app: "antigravity-cli" }
    );

    const records = await new AntigravityParser().scan(home);
    const byId = new Map(records.map((r) => [r.apiCallId, r]));
    expect(byId.get("root-only")?.isSubagent).toBeUndefined();
    expect(byId.get("root-only")?.agentId).toBe("cascade-root");
    expect(byId.get("root-only")?.parentAgentId).toBeUndefined();
    expect(byId.get("root-only")?.agentRole).toBeUndefined();
    expect(byId.get("shared-root-wins")?.isSubagent).toBeUndefined();
    expect(byId.get("shared-root-wins")?.agentId).toBe("cascade-root");
    expect(byId.get("shared-root-wins")?.parentAgentId).toBeUndefined();
    expect(byId.get("shared-root-wins")?.agentRole).toBeUndefined();
    expect(byId.get("shared-root-wins")?.sourceFile).toContain("cascade-root.db");
    expect(byId.get("shared-root-wins")?.timestamp).toBe(T0);
    expect(byId.get("sub-worker")?.isSubagent).toBe(true);
    expect(byId.get("sub-worker")?.agentId).toBe("cascade-child-1");
    expect(byId.get("sub-worker")?.parentAgentId).toBe("cascade-root");
    expect(byId.get("sub-worker")?.agentRole).toBe("teamwork_worker");
    expect(byId.get("sub-root-diff")?.isSubagent).toBe(true);
    expect(byId.get("sub-root-diff")?.agentId).toBe("cascade-child-2");
    expect(byId.get("sub-root-diff")?.parentAgentId).toBe("cascade-root");
    expect(byId.get("sub-root-diff")?.agentRole).toBeUndefined();
  });

  it.skipIf(!existsSync(workerModule))(
    "rejects pending reads with ConversationReader closed on early close and stays clean on idle close",
    async () => {
      const { ConversationReader }: typeof import("./antigravity-reader.js") = await import(
        workerModule.href
      );
      const idleReader = ConversationReader.forScan();
      if (!idleReader) throw new Error("Compiled Node reader unavailable");
      await idleReader.close();
      await expect(idleReader.read(join(home, "missing.db"), false)).rejects.toThrow(
        "ConversationReader closed"
      );

      const gens = Array.from({ length: 400 }, (_, i) =>
        generation({
          calls: [{ input: i + 1, response: 2, thinking: 3, id: `close-${i}` }],
          lastStep: i,
          modelId: "gemini-2.5-pro",
        })
      );
      const path = seedConversation("close-pending", gens, [{ idx: 0, ms: T0 }]);
      const busyReader = ConversationReader.forScan()!;
      const inflight = busyReader.read(path, false);
      const rejection = expect(inflight).rejects.toThrow("ConversationReader closed");
      await busyReader.close();
      await rejection;
    }
  );
});
