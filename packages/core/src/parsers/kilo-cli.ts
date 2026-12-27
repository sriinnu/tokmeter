/**
 * @sriinnu/tokmeter-core — Kilo CLI session parser.
 *
 * Reads from ~/.local/share/kilo/kilo.db (SQLite, fork of OpenCode). Kilo CLI
 * shares OpenCode's database schema, so the schema handling — current JSON
 * `message.data` rows and the older flat `messages` table — lives in
 * opencode-db.ts.
 *
 * Reads the SQLite file via bun:sqlite (Bun) or better-sqlite3 (Node),
 * whichever is available — see openReadonlySqlite in utils.ts. Gracefully
 * returns an empty array if neither driver is available.
 */

import type { ScanFilterOptions, SessionParser, TokenRecord } from "../types.js";
import { OpenCodeDatabase } from "./opencode-db.js";
import { expandHome, fileExists, fileMtimeWithWal } from "./utils.js";

export class KiloCliParser implements SessionParser {
  readonly providerId = "kilo-cli" as const;
  private readonly database = new OpenCodeDatabase(this.providerId);

  /** Paths this parser reads; restore validates archive paths against them. */
  sessionRoots(homeDir: string): string[] {
    return [expandHome("~/.local/share/kilo/kilo.db", homeDir)];
  }

  usageDatabases(homeDir: string): string[] {
    return this.sessionRoots(homeDir);
  }

  databaseActiveBetween(dbPath: string, startMs: number, endMs: number): Promise<boolean> {
    return this.database.activeBetween(dbPath, startMs, endMs);
  }

  async scan(homeDir: string, opts?: ScanFilterOptions): Promise<TokenRecord[]> {
    const [dbPath] = this.sessionRoots(homeDir);

    if (!(await fileExists(dbPath))) return [];
    if (
      opts?.modifiedSinceMs !== undefined &&
      (await fileMtimeWithWal(dbPath)) < opts.modifiedSinceMs
    ) {
      return [];
    }

    try {
      return await this.database.read(dbPath, { sinceMs: opts?.modifiedSinceMs });
    } catch (error) {
      opts?.onWarning?.(
        `kilo-cli: failed read of ${dbPath}: ${error instanceof Error ? error.message : error}`,
        { file: dbPath }
      );
      return [];
    }
  }
}
