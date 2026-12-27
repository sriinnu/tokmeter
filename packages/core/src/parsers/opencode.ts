/**
 * @sriinnu/tokmeter-core — OpenCode session parser.
 *
 * Reads BOTH stores and merges them, deduped on message id:
 *   - ~/.local/share/opencode/opencode.db (SQLite, current)
 *   - ~/.local/share/opencode/storage/message/ (legacy JSON, one file per message)
 *
 * The two are disjoint on real installs — OpenCode did not migrate old JSON
 * messages into the DB — so reading only one of them loses the other's history.
 * Schema handling lives in opencode-db.ts (shared with Kilo CLI).
 */

import type { ScanFilterOptions, SessionParser, TokenRecord } from "../types.js";
import {
  OpenCodeDatabase,
  type OpenCodeMessageData,
  openCodeMessageToRecord,
} from "./opencode-db.js";
import {
  expandHome,
  fileExists,
  fileMtimeWithWal,
  filterFilesByMtime,
  findFiles,
  readJsonFile,
} from "./utils.js";

export class OpenCodeParser implements SessionParser {
  readonly providerId = "opencode" as const;
  private readonly database = new OpenCodeDatabase(this.providerId);

  /** Paths this parser reads; restore validates archive paths against them. */
  sessionRoots(homeDir: string): string[] {
    return [
      expandHome("~/.local/share/opencode/opencode.db", homeDir),
      expandHome("~/.local/share/opencode/storage/message", homeDir),
    ];
  }

  /** The database's records name it as their sourceFile (coverage check). */
  usageDatabases(homeDir: string): string[] {
    return [this.sessionRoots(homeDir)[0]];
  }

  /** Ignore non-usage DB writes (e.g. project.time_active / kv.time_updated). */
  databaseActiveBetween(dbPath: string, startMs: number, endMs: number): Promise<boolean> {
    return this.database.activeBetween(dbPath, startMs, endMs);
  }

  async scan(homeDir: string, opts?: ScanFilterOptions): Promise<TokenRecord[]> {
    const [dbPath, storageDir] = this.sessionRoots(homeDir);
    const records: TokenRecord[] = [];
    const seen = new Set<string>();
    const add = (rec: TokenRecord) => {
      if (rec.apiCallId) {
        if (seen.has(rec.apiCallId)) return;
        seen.add(rec.apiCallId);
      }
      records.push(rec);
    };

    if (
      (await fileExists(dbPath)) &&
      (opts?.modifiedSinceMs === undefined ||
        (await fileMtimeWithWal(dbPath)) >= opts.modifiedSinceMs)
    ) {
      try {
        for (const rec of await this.database.read(dbPath, { sinceMs: opts?.modifiedSinceMs })) {
          add(rec);
        }
      } catch (error) {
        opts?.onWarning?.(
          `opencode: failed read of ${dbPath}: ${error instanceof Error ? error.message : error}`,
          { file: dbPath }
        );
      }
    }

    let jsonFiles = await findFiles(storageDir, (f) => f.endsWith(".json"), 3);
    if (opts?.modifiedSinceMs !== undefined) {
      jsonFiles = await filterFilesByMtime(jsonFiles, opts.modifiedSinceMs);
    }
    const legacySessions = new Map<string, { parentId?: string; directory?: string }>();
    if (jsonFiles.length > 0) {
      const sessionDir = expandHome("~/.local/share/opencode/storage/session", homeDir);
      const sessionFiles = await findFiles(sessionDir, (f) => f.endsWith(".json"), 3).catch(
        () => []
      );
      for (const sf of sessionFiles) {
        try {
          const meta = await readJsonFile<{
            id?: string;
            parentID?: string;
            directory?: string;
          }>(sf);
          if (meta?.id) {
            legacySessions.set(meta.id, {
              ...(typeof meta.parentID === "string" && meta.parentID.trim()
                ? { parentId: meta.parentID.trim() }
                : {}),
              ...(typeof meta.directory === "string" && meta.directory.trim()
                ? { directory: meta.directory.trim() }
                : {}),
            });
          }
        } catch {
          // Best-effort metadata join for legacy storage.
        }
      }
    }
    for (const file of jsonFiles) {
      try {
        const msg = await readJsonFile<OpenCodeMessageData>(file);
        const sess = msg?.sessionID ? legacySessions.get(msg.sessionID) : undefined;
        const rec = openCodeMessageToRecord(msg, "opencode", file, {
          legacyJson: true,
          sessionId: msg?.sessionID,
          parentSessionId: sess?.parentId,
          cwd: sess?.directory,
        });
        if (rec) add(rec);
      } catch (error) {
        opts?.onWarning?.(
          `opencode: failed read of ${file}: ${error instanceof Error ? error.message : error}`,
          { file }
        );
      }
    }

    return records;
  }
}
