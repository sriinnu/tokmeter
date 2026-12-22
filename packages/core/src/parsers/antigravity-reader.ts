/**
 * SQLite iterators yield between rows, but stepping a single statement (or
 * waiting for a writer's lock) is synchronous. Keep that work off the HTTP
 * thread. One lazy worker per scan handles all misses, including enum lookups.
 * Warm hits, file identity, cache admission and response ownership stay local.
 */
import { existsSync } from "node:fs";
import { parentPort, Worker, workerData } from "node:worker_threads";
import type { decodeDb, readEnumNamesOnly } from "./antigravity-conversations.js";

type Decoded = Awaited<ReturnType<typeof decodeDb>>;
type Names = Awaited<ReturnType<typeof readEnumNamesOnly>>;
type Job = { id: number; path: string; namesOnly: boolean };
type Reply = { id: number } & (
  | { gens: Decoded["gens"] }
  | { times: number[] }
  | { result: Names | Pick<Decoded, "project" | "cwd"> }
  | { error: string }
);

const marker = "tokmeter-antigravity-v1";
const port = parentPort;
if (port && workerData === marker) {
  port.on("message", async ({ id, path, namesOnly }: Job) => {
    try {
      const { decodeDb, readEnumNamesOnly } = await import("./antigravity-conversations.js");
      if (namesOnly) {
        port.postMessage({ id, result: await readEnumNamesOnly(path) });
        return;
      }
      // Never send SQLite blobs. Bound the work to deserialize each message
      // even when one cascade spans thousands of generations.
      const { gens, stepTimes, ...result } = await decodeDb(path);
      for (let i = 0; i < gens.length; i += 256)
        port.postMessage({ id, gens: gens.slice(i, i + 256) });
      for (let i = 0; i < stepTimes.length; i += 4096)
        port.postMessage({ id, times: stepTimes.slice(i, i + 4096) });
      port.postMessage({ id, result });
    } catch (error) {
      port.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
    }
  });
}

const workerURL = new URL("./antigravity-reader.js", import.meta.url);

export class ConversationReader {
  private worker?: Worker;
  private detachListeners?: () => void;
  private next = 0;
  private closed = false;
  private failed?: Error;
  private pending = new Map<
    number,
    {
      receive: (reply: Reply) => void;
      reject: (error: Error) => void;
    }
  >();

  static forScan() {
    // Source checkouts and Bun use the same decoders in process.
    return !process.versions.bun && existsSync(workerURL) ? new ConversationReader() : undefined;
  }

  private start() {
    const worker = new Worker(workerURL, { workerData: marker, execArgv: [] });
    const fail = (error: Error) => {
      if (this.closed || this.failed) return;
      this.failed = error;
      const detach = this.detachListeners;
      this.detachListeners = undefined;
      detach?.();
      if (this.worker === worker) this.worker = undefined;
      void worker.terminate().catch(() => {});
      for (const job of this.pending.values()) job.reject(error);
      this.pending.clear();
    };
    const onMessage = (reply: Reply) => this.pending.get(reply.id)?.receive(reply);
    const onMessageError = (err: Error) => fail(err);
    const onError = (err: Error) => fail(err);
    const onExit = () => fail(new Error("Antigravity reader stopped early"));
    worker.on("message", onMessage);
    worker.on("messageerror", onMessageError);
    worker.on("error", onError);
    worker.on("exit", onExit);
    this.detachListeners = () => {
      worker.off("message", onMessage);
      worker.off("messageerror", onMessageError);
      worker.off("error", onError);
      worker.off("exit", onExit);
    };
    return worker;
  }

  read(path: string, namesOnly: true): Promise<Names>;
  read(path: string, namesOnly: false): Promise<Decoded>;
  read(path: string, namesOnly: boolean): Promise<Names | Decoded> {
    if (this.closed) return Promise.reject(new Error("ConversationReader closed"));
    if (this.failed) return Promise.reject(this.failed);
    this.worker ??= this.start();
    const worker = this.worker;
    const id = this.next++;
    const gens: Decoded["gens"] = [];
    const stepTimes: number[] = [];
    return new Promise<Names | Decoded>((resolve, reject) => {
      this.pending.set(id, {
        reject,
        receive: (reply) => {
          if ("gens" in reply) gens.push(...reply.gens);
          else if ("times" in reply) stepTimes.push(...reply.times);
          else if ("error" in reply) reject(new Error(reply.error));
          else if ("project" in reply.result) resolve({ ...reply.result, gens, stepTimes });
          else resolve(reply.result);
        },
      });
      worker.postMessage({ id, path, namesOnly } satisfies Job);
    }).finally(() => this.pending.delete(id));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.pending.size > 0) {
      const err = new Error("ConversationReader closed");
      const jobs = [...this.pending.values()];
      this.pending.clear();
      for (const job of jobs) job.reject(err);
    }
    const worker = this.worker;
    this.worker = undefined;
    const detach = this.detachListeners;
    this.detachListeners = undefined;
    detach?.();
    if (worker) {
      await worker.terminate().catch(() => {});
    }
  }
}
