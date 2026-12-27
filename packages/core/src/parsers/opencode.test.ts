/**
 * OpenCode parser tests.
 *
 * The fixture DB mirrors OpenCode's real drizzle schema (verified against a
 * live install): `message.data` is a JSON blob, sessions carry `directory`.
 * The parser previously queried a flat `messages` table that does not exist
 * on this schema, so every DB-era message was silently dropped.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execSql } from "../test-sqlite.js";
import { KiloCliParser } from "./kilo-cli.js";
import { OpenCodeParser } from "./opencode.js";
import { openReadonlySqlite, visitRows } from "./utils.js";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "opencode-parser-test-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const sq = (s: string) => `'${s.replace(/'/g, "''")}'`;

function seedDb(
  dbPath: string,
  messages: Array<{ id: string; session: string; data: object | string }>
) {
  const sql = [
    "CREATE TABLE project (id text PRIMARY KEY, worktree text NOT NULL);",
    "CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, directory text NOT NULL);",
    "CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);",
    "INSERT INTO project VALUES ('p1', '/Users/me/code/alpha');",
    "INSERT INTO session VALUES ('s1', 'p1', '/Users/me/code/alpha');",
    ...messages.map(
      (m) =>
        `INSERT INTO message VALUES (${sq(m.id)}, ${sq(m.session)}, 1790000000000, 1790000000000, ${sq(typeof m.data === "string" ? m.data : JSON.stringify(m.data))});`
    ),
  ].join("\n");
  execSql(dbPath, sql);
}

const assistant = (id: string, extra: object = {}) => ({
  id,
  role: "assistant",
  modelID: "muse-spark-1.3-contributor-free",
  providerID: "opencode",
  cost: 0,
  tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 900, write: 10 } },
  time: { created: 1790000001000 },
  ...extra,
});

function openCodePath() {
  const dir = join(home, ".local/share/opencode");
  mkdirSync(dir, { recursive: true });
  return join(dir, "opencode.db");
}

describe("OpenCodeParser", () => {
  it("services queued work between slices without restarting the SQL statement", async () => {
    const path = join(home, "opencode.db");
    const writer = new DatabaseSync(path);
    writer.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE message (id INTEGER PRIMARY KEY); INSERT INTO message VALUES (1), (2);"
    );
    const reader = await openReadonlySqlite(path);
    const events: (string | number)[] = [];
    let queued: NodeJS.Immediate | undefined;
    let ms = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => ms);
    try {
      await visitRows<{ id: number }>(reader, "SELECT id FROM message ORDER BY id", ({ id }) => {
        events.push(id);
        if (id === 1) {
          queued = setImmediate(() => {
            writer.exec("INSERT INTO message VALUES (3)");
            events.push("commit");
          });
          ms += 100;
        }
      });
      expect(events).toEqual([1, "commit", 2]);
      expect(reader.get<{ count: number }>("SELECT COUNT(*) AS count FROM message")?.count).toBe(3);
    } finally {
      clearImmediate(queued);
      clock.mockRestore();
      reader.close();
      writer.close();
    }
  });

  it("reuses unchanged reads, isolates mutable prices and sees commits still in the WAL", async () => {
    const path = openCodePath();
    seedDb(path, [{ id: "m", session: "s1", data: assistant("m", { cost: 0.1 }) }]);
    const writer = new DatabaseSync(path);
    const parser = new OpenCodeParser();
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
      const update = writer.prepare("UPDATE message SET data = ?");
      update.run(JSON.stringify(assistant("m", { cost: 0.2 })));
      const first = await parser.scan(home);
      expect(first[0].cost).toBe(0.2);
      first[0].cost = 99;
      if (first[0].usage) {
        first[0].usage.cost = "calculated";
        first[0].usage.notes?.push("changed after reading");
      }
      prepare.mockClear();
      const next = await parser.scan(home);
      expect(prepare).not.toHaveBeenCalled();
      expect(next[0]).toMatchObject({ cost: 0.2, usage: { cost: "direct" } });
      expect(next[0].usage?.notes ?? []).not.toContain("changed after reading");
      const before = statSync(path);
      update.run(JSON.stringify(assistant("m", { cost: 0.3 })));
      expect(statSync(path).mtimeMs).toBe(before.mtimeMs);
      expect((await parser.scan(home))[0].cost).toBe(0.3);
    } finally {
      prepare.mockRestore();
      writer.close();
    }
  });

  it("drops a cached read when a same-size database is replaced with the same mtime", async () => {
    const path = openCodePath();
    const parser = new OpenCodeParser();
    const replacement = `${path}.new`;
    for (const id of ["a", "b"]) {
      seedDb(replacement, [{ id, session: "s1", data: assistant(id) }]);
      utimesSync(replacement, 1700000000, 1700000000);
      renameSync(replacement, path);
      expect((await parser.scan(home)).map((r) => r.apiCallId)).toEqual([id]);
    }
  });

  it("reports a broken read instead of returning or caching partial usage, then retries", async () => {
    const path = openCodePath();
    seedDb(path, [{ id: "ok", session: "s1", data: assistant("ok") }]);
    const parser = new OpenCodeParser();
    expect(await parser.scan(home)).toHaveLength(1);
    execSql(path, "INSERT INTO message VALUES ('bad', 's1', 1, 1, '{')");
    const onWarning = vi.fn();
    expect(await parser.scan(home, { onWarning })).toEqual([]);
    expect(await parser.scan(home, { onWarning })).toEqual([]);
    expect(onWarning).toHaveBeenCalledTimes(2);
    expect(onWarning.mock.calls[0][0]).toContain("Malformed opencode message bad");
    execSql(path, "DELETE FROM message WHERE id='bad'");
    expect(await parser.scan(home)).toHaveLength(1);
  });

  it("reads assistant messages from the current message.data schema", async () => {
    const dir = join(home, ".local/share/opencode");
    mkdirSync(dir, { recursive: true });
    seedDb(join(dir, "opencode.db"), [
      { id: "msg_u", session: "s1", data: { id: "msg_u", role: "user", time: { created: 1 } } },
      // The message's own path beats the session directory.
      {
        id: "msg_a",
        session: "s1",
        data: assistant("msg_a", {
          path: { cwd: "/Users/me/code/beta", root: "/Users/me/code/beta" },
        }),
      },
      // No path on the message — project falls back to the session directory.
      { id: "msg_b", session: "s1", data: assistant("msg_b", { cost: 0.25 }) },
      // A non-object row must be skipped, not throw away every other record.
      { id: "msg_null", session: "s1", data: "null" },
    ]);

    const records = await new OpenCodeParser().scan(home);

    expect(records).toHaveLength(2);
    const a = records.find((r) => r.apiCallId === "msg_a");
    expect(a).toMatchObject({
      provider: "opencode",
      model: "muse-spark-1.3-contributor-free@opencode",
      inputTokens: 100,
      outputTokens: 20,
      reasoningTokens: 5,
      cacheReadTokens: 900,
      cacheWriteTokens: 10,
      timestamp: 1790000001000,
      cwd: "/Users/me/code/beta",
    });
    const b = records.find((r) => r.apiCallId === "msg_b");
    expect(b?.cwd).toBe("/Users/me/code/alpha");
    // OpenCode's own figure is tool-reported: kept, and never repriced away.
    expect(b?.cost).toBe(0.25);
    expect(b?.usage?.cost).toBe("direct");
  });

  it("merges legacy JSON storage with the DB, deduped on message id", async () => {
    const dir = join(home, ".local/share/opencode");
    const legacy = join(dir, "storage/message/ses_old");
    mkdirSync(legacy, { recursive: true });
    seedDb(join(dir, "opencode.db"), [{ id: "msg_a", session: "s1", data: assistant("msg_a") }]);
    writeFileSync(
      join(legacy, "msg_old.json"),
      JSON.stringify(
        assistant("msg_old", { modelID: "glm-4.7", path: { cwd: "/Users/me/code/beta" } })
      )
    );
    // Same id as a DB row — must not be counted twice.
    writeFileSync(join(legacy, "msg_a.json"), JSON.stringify(assistant("msg_a")));

    const records = await new OpenCodeParser().scan(home);

    expect(records.map((r) => r.apiCallId).sort()).toEqual(["msg_a", "msg_old"]);
    expect(records.find((r) => r.apiCallId === "msg_old")?.model).toBe("glm-4.7@opencode");
  });

  it("reads session v2 `session_message` rows and dedups them against `message`", async () => {
    const dir = join(home, ".local/share/opencode");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "opencode.db");
    // An old row the migration copied into session_message, with identical usage.
    seedDb(dbPath, [{ id: "msg_old", session: "s1", data: assistant("msg_old") }]);
    // Shape copied from a live OpenCode install: model nested, no role/path,
    // role carried by the `type` column.
    const v2 = (model: string, provider: string) => ({
      time: { created: 1790000002000, completed: 1790000003000 },
      agent: "build",
      model: { id: model, providerID: provider, variant: "default" },
      finish: "tool-calls",
      cost: 0.0969158,
      tokens: { input: 7202, output: 202, reasoning: 2014, cache: { read: 603518, write: 0 } },
    });
    const rows: Array<[string, string, string, object]> = [
      ["msg_old", "s2", "assistant", assistant("msg_old")],
      ["msg_new", "s2", "assistant", v2("gemini-4-carbon", "google")],
      ["msg_user", "s2", "user", { time: { created: 1790000001000 } }],
    ];
    execSql(
      dbPath,
      [
        "CREATE TABLE session_v2 (id text PRIMARY KEY, project_id text NOT NULL, directory text NOT NULL);",
        "CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);",
        "INSERT INTO session_v2 VALUES ('s2', 'p1', '/Users/me/code/delta');",
        ...rows.map(
          ([id, session, type, data], i) =>
            `INSERT INTO session_message VALUES (${sq(id)}, ${sq(session)}, ${sq(type)}, ${i}, 1790000002000, 1790000002000, ${sq(JSON.stringify(data))});`
        ),
      ].join("\n")
    );

    const records = await new OpenCodeParser().scan(home);

    expect(records.map((r) => r.apiCallId).sort()).toEqual(["msg_new", "msg_old"]);
    // A migrated row still in the v1 shape keeps its model and provider.
    expect(records.find((r) => r.apiCallId === "msg_old")?.model).toBe(
      "muse-spark-1.3-contributor-free@opencode"
    );
    expect(records.find((r) => r.apiCallId === "msg_new")).toMatchObject({
      model: "gemini-4-carbon@google",
      inputTokens: 7202,
      outputTokens: 202,
      reasoningTokens: 2014,
      cacheReadTokens: 603518,
      cost: 0.0969158,
      timestamp: 1790000002000,
      cwd: "/Users/me/code/delta",
    });
  });

  it("reports a free-tier $0 as a fact, but leaves a coding-plan $0 to pricing", async () => {
    const dir = join(home, ".local/share/opencode");
    mkdirSync(dir, { recursive: true });
    seedDb(join(dir, "opencode.db"), [
      { id: "msg_free", session: "s1", data: assistant("msg_free") },
      {
        id: "msg_plan",
        session: "s1",
        data: assistant("msg_plan", { modelID: "glm-4.7", providerID: "zai-coding-plan" }),
      },
    ]);

    const records = await new OpenCodeParser().scan(home);

    expect(records.find((r) => r.apiCallId === "msg_free")?.usage?.cost).toBe("direct");
    expect(records.find((r) => r.apiCallId === "msg_plan")?.usage?.cost).not.toBe("direct");
  });
});

describe("KiloCliParser", () => {
  it("reads the shared OpenCode message.data schema", async () => {
    const dir = join(home, ".local/share/kilo");
    mkdirSync(dir, { recursive: true });
    seedDb(join(dir, "kilo.db"), [{ id: "msg_k", session: "s1", data: assistant("msg_k") }]);

    const records = await new KiloCliParser().scan(home);

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      provider: "kilo-cli",
      apiCallId: "msg_k",
      outputTokens: 20,
    });
  });

  it("still reads the older flat `messages` schema", async () => {
    const dir = join(home, ".local/share/kilo");
    mkdirSync(dir, { recursive: true });
    execSql(
      join(dir, "kilo.db"),
      [
        "CREATE TABLE sessions (id text, title text, path text, cwd text);",
        "CREATE TABLE messages (id text, role text, model_id text, provider_id text, input_tokens int, output_tokens int, reasoning_tokens int, cache_read int, cache_write int, created_at int, session_id text);",
        "INSERT INTO sessions VALUES ('s1', 't', '/Users/me/code/gamma', NULL);",
        "INSERT INTO messages VALUES ('m1', 'assistant', 'glm-4.7', 'zai', 10, 2, 0, 30, 0, 1790000000000, 's1');",
        "INSERT INTO messages VALUES ('m2', 'user', NULL, NULL, 0, 0, 0, 0, 0, 1790000000000, 's1');",
      ].join("\n")
    );

    const records = await new KiloCliParser().scan(home);

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      apiCallId: "m1",
      model: "glm-4.7@zai",
      inputTokens: 10,
      cacheReadTokens: 30,
    });
    expect(records[0].project).not.toBe("kilo-cli"); // resolved from the session path
  });

  it("extracts session, session_v2, and legacy parent_id subagent/sub-sub-agent links while ignoring message.parentID", async () => {
    const dir = join(home, ".local/share/opencode");
    mkdirSync(dir, { recursive: true });
    execSql(
      join(dir, "opencode.db"),
      [
        "CREATE TABLE session_v2 (id text, parent_id text, agent text, directory text);",
        "CREATE TABLE session_message (id text, session_id text, type text, time_created int, data text);",
        "INSERT INTO session_v2 VALUES ('ses_root', NULL, 'build', '/work/app');",
        "INSERT INTO session_v2 VALUES ('ses_child', 'ses_root', 'explore', '/work/app');",
        "INSERT INTO session_v2 VALUES ('ses_grand', 'ses_child', 'general', '/work/app');",
        `INSERT INTO session_message VALUES ('m_root', 'ses_root', 'assistant', 1790000000000, '{"parentID":"msg_user_1","model":{"id":"claude-sonnet-4-6","providerID":"anthropic"},"tokens":{"input":10,"output":5}}');`,
        `INSERT INTO session_message VALUES ('m_child', 'ses_child', 'assistant', 1790000001000, '{"parentID":"msg_user_2","model":{"id":"claude-sonnet-4-6","providerID":"anthropic"},"tokens":{"input":20,"output":5}}');`,
        `INSERT INTO session_message VALUES ('m_grand', 'ses_grand', 'assistant', 1790000002000, '{"parentID":"msg_user_3","model":{"id":"claude-sonnet-4-6","providerID":"anthropic"},"tokens":{"input":30,"output":5}}');`,
      ].join("\n")
    );
    // Legacy storage/session + storage/message JSON pair
    const legacySessDir = join(dir, "storage/session/proj");
    const legacyMsgDir = join(dir, "storage/message/ses_leg_sub");
    mkdirSync(legacySessDir, { recursive: true });
    mkdirSync(legacyMsgDir, { recursive: true });
    writeFileSync(
      join(legacySessDir, "ses_leg_sub.json"),
      JSON.stringify({ id: "ses_leg_sub", parentID: "ses_leg_root", directory: "/work/leg" })
    );
    writeFileSync(
      join(legacyMsgDir, "m_leg.json"),
      JSON.stringify({
        id: "m_leg",
        sessionID: "ses_leg_sub",
        parentID: "msg_not_a_session",
        role: "assistant",
        modelID: "claude-sonnet-4-6",
        providerID: "anthropic",
        tokens: { input: 40, output: 5 },
        time: { created: 1790000003000 },
      })
    );

    const records = await new OpenCodeParser().scan(home);
    const byId = new Map(records.map((r) => [r.apiCallId, r]));
    expect(byId.get("m_root")?.isSubagent).toBeUndefined();
    expect(byId.get("m_root")?.agentId).toBe("ses_root");
    expect(byId.get("m_child")).toMatchObject({
      isSubagent: true,
      agentId: "ses_child",
      parentAgentId: "ses_root",
      agentRole: "explore",
    });
    expect(byId.get("m_grand")).toMatchObject({
      isSubagent: true,
      agentId: "ses_grand",
      parentAgentId: "ses_child",
      agentRole: "general",
    });
    expect(byId.get("m_leg")).toMatchObject({
      isSubagent: true,
      agentId: "ses_leg_sub",
      parentAgentId: "ses_leg_root",
    });
  });

  it("still reads older session tables without parent_id or agent columns", async () => {
    const dir = join(home, ".local/share/opencode");
    mkdirSync(dir, { recursive: true });
    execSql(
      join(dir, "opencode.db"),
      [
        "CREATE TABLE session (id text, directory text);",
        "CREATE TABLE message (id text, session_id text, time_created int, data text);",
        "INSERT INTO session VALUES ('s_old', '/work/old');",
        `INSERT INTO message VALUES ('m_old', 's_old', 1790000000000, '{"role":"assistant","modelID":"gpt-5","tokens":{"input":11,"output":3}}');`,
      ].join("\n")
    );
    const records = await new OpenCodeParser().scan(home);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ apiCallId: "m_old", agentId: "s_old", inputTokens: 11 });
    expect(records[0]?.isSubagent).toBeUndefined();
  });

  it("reports databaseActiveBetween accurately for metadata-only, active, and unknown schemas", async () => {
    const dir = join(home, ".local/share/opencode");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "opencode.db");
    const dayStart = new Date("2026-12-23T00:00:00").getTime();
    const dayEnd = new Date("2026-12-24T00:00:00").getTime();
    execSql(
      dbPath,
      [
        "CREATE TABLE session_v2 (id text PRIMARY KEY, directory text);",
        "CREATE TABLE session_message (id text PRIMARY KEY, session_id text, type text, time_created int, data text);",
        "CREATE TABLE kv (k text PRIMARY KEY, time_updated int);",
        `INSERT INTO kv VALUES ('ui', ${dayStart + 1000});`,
        `INSERT INTO session_message VALUES ('m_old', 's1', 'assistant', ${dayStart - 86_400_000}, '{"model":{"id":"gpt-5"},"tokens":{"input":1,"output":1}}');`,
        `INSERT INTO session_message VALUES ('m_user', 's1', 'user', ${dayStart + 5000}, '{}');`,
      ].join("\n")
    );
    const parser = new OpenCodeParser();
    expect(await parser.databaseActiveBetween(dbPath, dayStart, dayEnd)).toBe(false);

    execSql(
      dbPath,
      `INSERT INTO session_message VALUES ('m_new', 's1', 'assistant', ${dayStart + 5000}, '{"model":{"id":"gpt-5"},"tokens":{"input":1,"output":1}}');`
    );
    expect(await parser.databaseActiveBetween(dbPath, dayStart, dayEnd)).toBe(true);

    // Unrecognized schema must still return true so coverage warns on upstream migrations.
    const unknownDb = join(dir, "unknown.db");
    execSql(unknownDb, "CREATE TABLE future_events (id text PRIMARY KEY);");
    expect(await parser.databaseActiveBetween(unknownDb, dayStart, dayEnd)).toBe(true);
  });

  it("filters session_message, message, and flat schemas by modifiedSinceMs with a 2h lookback without poisoning full scans", async () => {
    const dir = join(home, ".local/share/opencode");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "opencode.db");
    const watermark = 1_795_000_000_000;
    const hour = 60 * 60 * 1000;
    const oldTs = watermark - 3 * hour;
    const lookbackTs = watermark - 1 * hour;
    const newTs = watermark + 1 * hour;
    execSql(
      dbPath,
      [
        "CREATE TABLE session_v2 (id text PRIMARY KEY, directory text);",
        "CREATE TABLE session_message (id text PRIMARY KEY, session_id text, type text, time_created int, data text);",
        "CREATE TABLE session (id text PRIMARY KEY, project_id text, directory text);",
        "CREATE TABLE project (id text PRIMARY KEY, worktree text);",
        "CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created int, time_updated int, data text);",
        "INSERT INTO session_v2 VALUES ('s2', '/work/v2');",
        "INSERT INTO session VALUES ('s1', 'p1', '/work/v1');",
        "INSERT INTO project VALUES ('p1', '/work/v1');",
        `INSERT INTO session_message VALUES ('v2_old', 's2', 'assistant', ${oldTs}, ${sq(JSON.stringify({ model: { id: "gpt-5", providerID: "openai" }, tokens: { input: 10, output: 1 }, time: { created: oldTs } }))});`,
        `INSERT INTO session_message VALUES ('v2_lookback', 's2', 'assistant', ${lookbackTs}, ${sq(JSON.stringify({ model: { id: "gpt-5", providerID: "openai" }, tokens: { input: 20, output: 2 }, time: { created: lookbackTs } }))});`,
        `INSERT INTO session_message VALUES ('v2_new', 's2', 'assistant', ${newTs}, ${sq(JSON.stringify({ model: { id: "gpt-5", providerID: "openai" }, tokens: { input: 30, output: 3 }, time: { created: newTs } }))});`,
        `INSERT INTO message VALUES ('v1_old', 's1', ${oldTs}, ${oldTs}, ${sq(JSON.stringify(assistant("v1_old", { time: { created: oldTs } })))});`,
        `INSERT INTO message VALUES ('v1_updated', 's1', ${oldTs}, ${newTs}, ${sq(JSON.stringify(assistant("v1_updated", { time: { created: newTs } })))});`,
        `INSERT INTO message VALUES ('v1_new', 's1', ${newTs}, ${newTs}, ${sq(JSON.stringify(assistant("v1_new", { time: { created: newTs } })))});`,
      ].join("\n")
    );

    const parser = new OpenCodeParser();
    const filtered = await parser.scan(home, { modifiedSinceMs: watermark });
    expect(filtered.map((r) => r.apiCallId).sort()).toEqual([
      "v1_new",
      "v1_updated",
      "v2_lookback",
      "v2_new",
    ]);

    // Subsequent full scan must NOT reuse the filtered cache entry.
    const full = await parser.scan(home);
    expect(full.map((r) => r.apiCallId).sort()).toEqual([
      "v1_new",
      "v1_old",
      "v1_updated",
      "v2_lookback",
      "v2_new",
      "v2_old",
    ]);
  });

  // Runs the compiled Node worker without a TS loader, matching production dist/.
  const workerModule = new URL("../../dist/parsers/opencode-reader.js", import.meta.url);
  it.skipIf(!existsSync(workerModule))(
    "reads OpenCode databases and surfaces errors in a real Node worker thread",
    async () => {
      const { readOpenCodeInWorker }: typeof import("./opencode-reader.js") = await import(
        workerModule.href
      );
      const dir = join(home, ".local/share/opencode");
      mkdirSync(dir, { recursive: true });
      const dbPath = join(dir, "opencode.db");
      const watermark = 1_795_000_000_000;
      const oldTs = watermark - 5 * 60 * 60 * 1000;
      const newTs = watermark + 1000;
      seedDb(dbPath, [
        { id: "m_old", session: "s1", data: assistant("m_old", { time: { created: oldTs } }) },
        { id: "m_new", session: "s1", data: assistant("m_new", { time: { created: newTs } }) },
      ]);
      execSql(
        dbPath,
        `UPDATE message SET time_created = ${oldTs}, time_updated = ${oldTs} WHERE id = 'm_old';` +
          `UPDATE message SET time_created = ${newTs}, time_updated = ${newTs} WHERE id = 'm_new';`
      );
      const workerFiltered = readOpenCodeInWorker(dbPath, "opencode", watermark);
      expect(workerFiltered).toBeDefined();
      expect((await workerFiltered!).map((r) => r.apiCallId)).toEqual(["m_new"]);

      const workerFull = readOpenCodeInWorker(dbPath, "opencode");
      expect(workerFull).toBeDefined();
      expect((await workerFull!).map((r) => r.apiCallId).sort()).toEqual(["m_new", "m_old"]);

      const broken = join(home, "broken.db");
      writeFileSync(broken, "not a database");
      const workerErr = readOpenCodeInWorker(broken, "opencode");
      expect(workerErr).toBeDefined();
      await expect(workerErr!).rejects.toThrow();
    }
  );
});
