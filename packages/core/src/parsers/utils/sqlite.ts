/**
 * @sriinnu/tokmeter-core — Read-only SQLite driver loader and WAL stat helpers.
 */

import { stat } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";

/** Minimal read-only SQLite handle shared by the available runtime drivers. */
export interface ReadonlySqlite {
  beginRead(): void;
  iterate<T>(sql: string, ...params: unknown[]): Iterable<T>;
  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | undefined;
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[];
  close(): void;
}

/** Hold one SQLite statement and let HTTP run between slices of decoding. */
export async function visitRows<T>(
  db: ReadonlySqlite,
  sql: string,
  visit: (row: T) => void,
  ...params: unknown[]
): Promise<void> {
  const sliceMs = 4;
  let deadline = performance.now() + sliceMs;
  for (const row of db.iterate<T>(sql, ...params)) {
    visit(row);
    if (performance.now() >= deadline) {
      await setImmediate();
      deadline = performance.now() + sliceMs;
    }
  }
}

/**
 * Wait briefly for a writer's lock instead of failing at once. Every driver
 * defaults to a 0 ms busy timeout, so a scan that lands while the owning app
 * (OpenCode, Cursor, …) holds a rollback-journal lock throws "database is
 * locked" and the parser silently reports nothing for that pass. Short on
 * purpose: these drivers are synchronous and block the daemon's event loop.
 */
function withBusyTimeout(db: ReadonlySqlite): ReadonlySqlite {
  try {
    db.get("PRAGMA busy_timeout = 1000");
  } catch {
    // Best effort — a driver that rejects the pragma still reads fine.
  }
  return db;
}

/**
 * Highest mtime across a SQLite database and its non-empty `-wal` sidecar
 * (returns `0` if the main database file is missing). Empty `-wal` files left
 * behind on macOS SQLite close are ignored so unchanged DBs stay skippable.
 */
export async function fileMtimeWithWal(dbPath: string): Promise<number> {
  let maxMtime = 0;
  try {
    maxMtime = (await stat(dbPath)).mtimeMs;
  } catch {
    return 0;
  }
  try {
    const wal = await stat(`${dbPath}-wal`);
    if (wal.size > 0 && wal.mtimeMs > maxMtime) maxMtime = wal.mtimeMs;
  } catch {
    /* no -wal */
  }
  return maxMtime;
}

/** Include replacements and in-place WAL writes. An empty key disables reuse. */
export async function dbFileStateKey(dbPath: string): Promise<string> {
  const one = async (path: string, wal = false) => {
    try {
      const s = await stat(path, { bigint: true });
      if (wal && s.size === 0n) return "-";
      return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
    } catch (error) {
      return wal && (error as NodeJS.ErrnoException).code === "ENOENT" ? "-" : "";
    }
  };
  const [db, wal] = await Promise.all([one(dbPath), one(`${dbPath}-wal`, true)]);
  return db && wal ? `${db}|${wal}` : "";
}

/**
 * Opens a SQLite database read-only, picking the right driver for the
 * runtime: `bun:sqlite` under Bun; under Node the built-in `node:sqlite`
 * (Node ≥ 22.5), then `better-sqlite3`.
 */
export async function openReadonlySqlite(path: string): Promise<ReadonlySqlite> {
  if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") {
    try {
      // @ts-expect-error — bun:sqlite only resolves under the Bun runtime
      const { Database } = await import("bun:sqlite");
      const db = new Database(path, { readonly: true });
      return withBusyTimeout({
        beginRead: () => {
          db.exec("BEGIN");
        },
        get: (sql, ...params) => db.query(sql).get(...params) as never,
        all: (sql, ...params) => db.query(sql).all(...params) as never,
        iterate: (sql, ...params) => {
          const stmt = db.query(sql);
          return (stmt.iterate?.(...params) ?? stmt.all(...params)) as never;
        },
        close: () => db.close(),
      });
    } catch (error) {
      throw new Error(
        `Unable to open SQLite database ${path}: ${error instanceof Error ? error.message : error}`
      );
    }
  }
  let BuiltinDatabaseSync:
    | (new (
        path: string,
        opts: { readOnly: boolean }
      ) => {
        exec(sql: string): void;
        prepare(sql: string): {
          get(...p: unknown[]): unknown;
          all(...p: unknown[]): unknown[];
          iterate?(...p: unknown[]): Iterable<unknown>;
        };
        close(): void;
      })
    | undefined;
  try {
    // Specifier in a variable so bundlers and older type libs leave it alone.
    const builtin = "node:sqlite";
    ({ DatabaseSync: BuiltinDatabaseSync } = (await import(builtin)) as {
      DatabaseSync: NonNullable<typeof BuiltinDatabaseSync>;
    });
  } catch {
    BuiltinDatabaseSync = undefined;
  }
  if (BuiltinDatabaseSync) {
    try {
      const db = new BuiltinDatabaseSync(path, { readOnly: true });
      return withBusyTimeout({
        beginRead: () => {
          db.exec("BEGIN");
        },
        get: (sql, ...params) => db.prepare(sql).get(...params) as never,
        all: (sql, ...params) => db.prepare(sql).all(...params) as never,
        iterate: (sql, ...params) => {
          const stmt = db.prepare(sql);
          return (stmt.iterate?.(...params) ?? stmt.all(...params)) as never;
        },
        close: () => db.close(),
      });
    } catch (error) {
      throw new Error(
        `Unable to open SQLite database ${path}: ${error instanceof Error ? error.message : error}`
      );
    }
  }
  try {
    // @ts-expect-error — better-sqlite3 is an optional dependency
    const { default: Database } = await import("better-sqlite3");
    const db = new Database(path, { readonly: true });
    return withBusyTimeout({
      beginRead: () => {
        db.exec("BEGIN");
      },
      get: (sql, ...params) => db.prepare(sql).get(...params),
      all: (sql, ...params) => db.prepare(sql).all(...params),
      iterate: (sql, ...params) => db.prepare(sql).iterate(...params),
      close: () => db.close(),
    });
  } catch (error) {
    throw new Error(
      `Unable to open SQLite database ${path}: ${error instanceof Error ? error.message : error}`
    );
  }
}
