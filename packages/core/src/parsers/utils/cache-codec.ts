// Offload large JSON documents in the built Node daemon. Keep messages
// bounded so cloning the decoded records cannot block a whole refresh.
import { readFileSync } from "node:fs";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { parentPort, Worker, workerData } from "node:worker_threads";
import type { CacheFile, RecordCacheEntry } from "./record-cache.js";

const BATCH = 512;
type Chunk = { name: string; entry: RecordCacheEntry };
function* chunks(data: CacheFile): Generator<Chunk> {
  for (const [name, entry] of Object.entries(data.files)) {
    for (let i = 0; i < Math.max(1, entry.records.length); i += BATCH) {
      yield { name, entry: { ...entry, records: entry.records.slice(i, i + BATCH) } };
    }
  }
}
function add(data: CacheFile, { name, entry }: Chunk) {
  if (Object.hasOwn(data.files, name)) data.files[name]!.records.push(...entry.records);
  else data.files[name] = entry;
}
function header(data: CacheFile) {
  return { ...data, files: Object.create(null) } as CacheFile;
}
const port = parentPort;
if (port && workerData?.codec === "tokmeter-v1") {
  if (workerData.action === "read") {
    const data: CacheFile = JSON.parse(readFileSync(workerData.path, "utf8"));
    port.postMessage({ header: header(data) });
    if (data.version === workerData.version) {
      for (const chunk of chunks(data)) port.postMessage({ chunk });
    }
    port.postMessage({ done: true });
  } else {
    const data: CacheFile = header(workerData.header);
    port.on("message", (chunk: Chunk | null) => {
      if (chunk) {
        add(data, chunk);
        return;
      }
      const bytes = new TextEncoder().encode(JSON.stringify(data));
      port.postMessage(bytes, [bytes.buffer]);
    });
  }
}

async function run<T>(
  params: object,
  setup: (w: Worker, done: (value: T) => void) => Promise<void>
): Promise<T> {
  const w = new Worker(new URL("./cache-codec.js", import.meta.url), {
    workerData: { codec: "tokmeter-v1", ...params },
    execArgv: [],
  });
  let settled = false;
  let onError: ((err: Error) => void) | undefined;
  let onExit: ((code: number) => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      const settleResolve = (value: T) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const settleReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      onError = (err: Error) => settleReject(err);
      onExit = () => settleReject(new Error("Cache codec stopped early"));
      w.once("error", onError);
      w.once("exit", onExit);
      setup(w, settleResolve).catch(settleReject);
    });
  } finally {
    if (onError) w.off("error", onError);
    if (onExit) w.off("exit", onExit);
    w.removeAllListeners("message");
    w.removeAllListeners("messageerror");
    await w.terminate().catch(() => {});
  }
}
export function decodeCache(path: string, version: number) {
  return run<CacheFile>({ action: "read", path, version }, async (w, done) => {
    let data: CacheFile;
    w.on("message", (m) => {
      if (m.header) data = header(m.header);
      else if (m.chunk) add(data, m.chunk);
      else done(data);
    });
  });
}
export function encodeCache(data: CacheFile) {
  return run<Buffer>({ action: "write", header: header(data) }, async (w, done) => {
    w.once("message", (bytes: Uint8Array) =>
      done(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    );
    let count = 0;
    for (const chunk of chunks(data)) {
      w.postMessage(chunk);
      count += chunk.entry.records.length + 1;
      if (count >= BATCH) {
        count = 0;
        await yieldTurn();
      }
    }
    w.postMessage(null);
  });
}
