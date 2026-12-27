/**
 * @sriinnu/tokmeter-core — Off-thread SQLite reader for OpenCode / Kilo CLI.
 *
 * OpenCode's database can grow past 2 GB with 600+ MB of JSON blobs; stepping
 * SQLite rows and running JSON.parse synchronously on the daemon's HTTP thread
 * freezes /api/ready and /api/quick. When running from compiled JS under Node,
 * offload each DB read to a short-lived worker thread and terminate it cleanly
 * once the read completes. Under Bun or Vitest-on-TS-source, return undefined
 * so callers read in-process with the same decoder.
 */

import { existsSync } from "node:fs";
import { parentPort, Worker, workerData } from "node:worker_threads";
import type { ProviderId, TokenRecord } from "../types.js";

type Job = {
  id: number;
  path: string;
  provider: ProviderId;
  sinceMs?: number;
};

type Reply = { id: number } & ({ records: TokenRecord[] } | { error: string });

const marker = "tokmeter-opencode-v1";
const port = parentPort;

if (port && workerData === marker) {
  port.on("message", async ({ id, path, provider, sinceMs }: Job) => {
    try {
      const { readOpenCodeDbFile } = await import("./opencode-db.js");
      const records = await readOpenCodeDbFile(path, provider, sinceMs);
      port.postMessage({ id, records } satisfies Reply);
    } catch (error) {
      port.postMessage({
        id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies Reply);
    }
  });
}

const workerURL = new URL("./opencode-reader.js", import.meta.url);

export function readOpenCodeInWorker(
  path: string,
  provider: ProviderId,
  sinceMs?: number
): Promise<TokenRecord[]> | undefined {
  if (process.versions.bun || !existsSync(workerURL)) {
    return undefined;
  }

  return new Promise<TokenRecord[]>((resolve, reject) => {
    let settled = false;
    const worker = new Worker(workerURL, { workerData: marker, execArgv: [] });

    const cleanup = () => {
      worker.off("message", onMessage);
      worker.off("messageerror", onError);
      worker.off("error", onError);
      worker.off("exit", onExit);
    };

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate().catch(() => {});
      fn();
    };

    const onMessage = (reply: Reply) => {
      if (reply.id !== 1) return;
      if ("error" in reply) {
        finish(() => reject(new Error(reply.error)));
      } else {
        finish(() => resolve(reply.records));
      }
    };

    const onError = (err: Error) => {
      finish(() => reject(err));
    };

    const onExit = (code: number) => {
      if (!settled) {
        finish(() => reject(new Error(`OpenCode reader worker stopped early (code ${code})`)));
      }
    };

    worker.on("message", onMessage);
    worker.on("messageerror", onError);
    worker.on("error", onError);
    worker.on("exit", onExit);
    worker.postMessage({
      id: 1,
      path,
      provider,
      ...(sinceMs !== undefined ? { sinceMs } : {}),
    } satisfies Job);
  });
}
