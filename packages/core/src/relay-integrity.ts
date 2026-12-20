import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { cloneDay, type DailyAggregate, isValidRecord, losesKnownUsage } from "./aggregates.js";
import {
  aggregatesStoreDir,
  deleteDayFile,
  finalizeDay,
  foldRecordIntoDay,
  readDayFile,
  writeDayFile,
} from "./aggregates-store.js";
import { localDateKey } from "./date-utils.js";
import { priceWithCard } from "./day-prices.js";
import { CACHE_VERSION } from "./parsers/utils/record-cache.js";
import { saveRateSnapshot } from "./price-snapshots.js";
import {
  ensurePrivateDirectory,
  ensurePrivateFile,
  withFileLockSync,
  writePrivateFile,
} from "./private-files.js";
import { reconcileResponseRecords, stableResponseKey } from "./response-identity.js";
import type { ScanWarning, TokenRecord } from "./types.js";

export { losesKnownUsage };
export type RelayIssue =
  "pending" | "blocked" | "failed" | "late" | "conflict" | "quarantined" | "empty";
function stateDir(home: string) {
  return join(home, ".cache", "tokmeter", "relay-state");
}
function datePath(home: string, date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Error("Invalid relay date");
  return join(stateDir(home), date + ".state.json");
}
export function relayIssues(home: string): Map<string, RelayIssue> {
  const result = new Map<string, RelayIssue>();
  const dir = stateDir(home);
  if (!existsSync(dir)) return result;
  ensurePrivateDirectory(dir);
  for (const name of readdirSync(dir)) {
    if (!/^\d{4}-\d{2}-\d{2}\.state\.json$/.test(name)) continue;
    const date = name.slice(0, 10);
    try {
      const path = datePath(home, date);
      ensurePrivateFile(path);
      const issue = JSON.parse(readFileSync(path, "utf8")).status;
      result.set(
        date,
        ["pending", "blocked", "failed", "late", "conflict", "quarantined", "empty"].includes(issue)
          ? issue
          : "quarantined"
      );
    } catch {
      result.set(date, "quarantined");
    }
  }
  return result;
}
export function markRelay(home: string, date: string, status: RelayIssue | undefined) {
  const path = datePath(home, date);
  if (!status) {
    try {
      unlinkSync(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    return;
  }
  writePrivateFile(path, JSON.stringify({ date, status }));
}

export function relayWarnings(home: string): ScanWarning[] {
  return [...relayIssues(home)]
    .filter(([, issue]) => issue !== "empty")
    .map(([date, status]) => ({
      scope: "history",
      message: `Relay ${date}: ${status}. ${status === "late" || status === "conflict" || status === "quarantined" ? "Review before replacing sealed history." : "Incomplete day awaiting a retry."}`,
    }));
}

function revision(day: DailyAggregate) {
  return createHash("sha256").update(JSON.stringify(day)).digest("hex");
}
// Keep only keyed digests, outside API-visible aggregates. A revision-specific
// filename makes a crash between the proof and the day rename harmless.
type Counts = number[];
type Proof = Map<string, Counts>;
const receipts = new WeakMap<DailyAggregate, Proof>();
export function rememberReceipts(day: DailyAggregate, keys: Proof) {
  receipts.set(day, keys);
}
export function keysByDay(records: Iterable<TokenRecord>) {
  const result = new Map<string, Proof>();
  for (const r of records) {
    const date = localDateKey(r.timestamp);
    let keys = result.get(date);
    if (!keys) {
      keys = new Map();
      result.set(date, keys);
    }
    const key = stableResponseKey(r);
    if (!key) continue;
    const old = keys.get(key);
    keys.set(
      key,
      [
        r.inputTokens,
        r.cacheReadTokens,
        r.cacheWriteTokens,
        r.cacheWrite1hTokens ?? 0,
        r.outputTokens,
        r.reasoningTokens,
      ].map((n, i) => Math.max(n, old?.[i] ?? 0))
    );
  }
  return result;
}
function receiptFile(home: string, day: DailyAggregate) {
  return join(stateDir(home), "receipts", day.date + "-" + revision(day) + ".json");
}
function proofStamp(home: string, body: string) {
  const path = join(stateDir(home), "receipt-key");
  ensurePrivateFile(path);
  const secret = readFileSync(path);
  if (secret.length !== 32) throw Error("Invalid relay receipt key");
  return createHmac("sha256", secret).update("proof-v1/").update(body).digest("base64url");
}
function readProof(home: string, day: DailyAggregate, forAddition = false) {
  const path = receiptFile(home, day);
  if (!existsSync(path)) return;
  ensurePrivateFile(path);
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (data.revision !== revision(day) || !Array.isArray(data.responses))
    throw Error("Invalid relay receipt proof");
  const { stamp, ...body } = data;
  // A restore may include receipts but omit the original local key. Never
  // count an entire replay as new under a different key or parser.
  if (stamp !== proofStamp(home, JSON.stringify(body)))
    throw Error("Relay receipts no longer match their original key or data");
  if (forAddition && (data.parserVersion !== CACHE_VERSION || data.unknown !== 0)) return;
  return new Map<string, Counts>(data.responses);
}
function persistProof(home: string, day: DailyAggregate, proof: Proof) {
  const body = {
    revision: revision(day),
    parserVersion: CACHE_VERSION,
    unknown: Math.max(0, day.recordCount - proof.size),
    responses: [...proof],
  };
  writePrivateFile(
    receiptFile(home, day),
    JSON.stringify({ ...body, stamp: proofStamp(home, JSON.stringify(body)) })
  );
}
function digests(home: string, date: string, keys: Proof) {
  const path = join(stateDir(home), "receipt-key");
  if (!existsSync(path))
    withFileLockSync(path + ".lock", () => {
      if (!existsSync(path)) writePrivateFile(path, randomBytes(32));
    });
  ensurePrivateFile(path);
  const secret = readFileSync(path);
  const result: Proof = new Map();
  for (const [key, counts] of keys)
    result.set(
      createHmac("sha256", secret).update(date).update(key).digest("base64url").slice(0, 22),
      counts
    );
  return result;
}
function shrank(before: Counts, after?: Counts) {
  return !after || before.some((n, i) => n > (after[i] ?? 0));
}
export function lateDates(
  home: string,
  sealed: Map<string, DailyAggregate>,
  records: TokenRecord[]
) {
  const late: string[] = [];
  for (const [date, keys] of keysByDay(records)) {
    const day = sealed.get(date);
    if (!day) continue;
    let proof: Proof | undefined;
    try {
      proof = readProof(home, day);
    } catch {
      late.push(date);
      continue;
    }
    // A partial scan can prove an addition or an increase, never a deletion.
    const exceeds =
      proof &&
      keys.size &&
      [...digests(home, date, keys)].some(([id, counts]) => shrank(counts, proof.get(id)));
    if (
      exceeds ||
      records.some(
        (r) =>
          localDateKey(r.timestamp) === date &&
          (r.timestamp > day.lastUsed || !day.providers[r.provider])
      )
    )
      late.push(date);
  }
  return late;
}
export function storeProof(home: string, day: DailyAggregate, keys: Proof) {
  withFileLockSync(join(aggregatesStoreDir(home), `.${day.date}.seal.lock`), () => {
    const saved = readDayFile(home, day.date);
    if (!saved || revision(saved) !== revision(day)) return;
    if (keys.size) persistProof(home, day, digests(home, day.date, keys));
    confirmDay(home, day);
  });
}
export function changeDay(
  home: string,
  date: string,
  expected: DailyAggregate | null | undefined,
  next: DailyAggregate | null,
  options: { force?: boolean; allowRemoval?: boolean; additive?: boolean } = {}
) {
  datePath(home, date);
  const dir = aggregatesStoreDir(home);
  withFileLockSync(join(dir, `.${date}.seal.lock`), () => {
    const path = join(dir, date + ".json");
    let current: DailyAggregate | null;
    try {
      current = readDayFile(home, date);
    } catch (e) {
      if (!options.force || expected) throw e;
      // Quarantined days are only replaced after their original bytes are preserved.
      ensurePrivateFile(path);
      const raw = readFileSync(path);
      writePrivateFile(
        join(
          stateDir(home),
          "originals",
          date + "-" + createHash("sha256").update(raw).digest("hex") + ".json"
        ),
        raw
      );
      current = null;
    }
    if ((current ? revision(current) : null) !== (expected ? revision(expected) : null)) {
      throw Error("Concurrent relay change. Reload the day before retrying.");
    }
    const keys = next && receipts.get(next);
    const prior = current && readProof(home, current);
    let nextProof = keys ? digests(home, date, keys) : undefined;
    if (prior && options.additive) {
      if (nextProof && [...nextProof.keys()].some((id) => prior.has(id)))
        throw Error("Additive relay write would duplicate a known response.");
      nextProof = new Map([...prior, ...(nextProof ?? [])]);
    }
    if (current) {
      if (
        prior &&
        !options.force &&
        !options.allowRemoval &&
        [...prior].some(([id, counts]) => shrank(counts, nextProof?.get(id)))
      ) {
        markRelay(home, date, "conflict");
        throw Error("Known response IDs or their usage would disappear. Kept the original day.");
      }
      if (!options.force && !options.allowRemoval && (!next || losesKnownUsage(current, next))) {
        markRelay(home, date, "conflict");
        throw Error("Known usage would disappear from a sealed bucket. Kept the original day.");
      }
      if (next && revision(current) === revision(next)) {
        if (nextProof?.size) persistProof(home, next, nextProof);
        confirmDay(home, next);
        markRelay(home, date, undefined);
        return;
      }
      const original = join(stateDir(home), "originals", date + "-" + revision(current) + ".json");
      if (!existsSync(original)) writePrivateFile(original, readFileSync(path));
    } else if (next) {
      markRelay(home, date, "pending");
    }
    if (next && nextProof?.size) persistProof(home, next, nextProof);
    if (next?.prices) saveRateSnapshot(home, date, next.prices);
    if (current) forgetConfirmation(home, date);
    if (next) {
      writeDayFile(home, next);
      confirmDay(home, next);
    } else deleteDayFile(home, date);
    markRelay(home, date, undefined);
  });
}

// Only a complete set of response receipts can prove that a late arrival
// is new. Never infer deletions or net a vanished receipt against an addition.
export function addLateReceipts(
  home: string,
  day: DailyAggregate,
  records: TokenRecord[],
  skipPricing: boolean
) {
  const proof = readProof(home, day, true);
  if (!proof || proof.size !== day.recordCount) return;
  const incoming = reconcileResponseRecords(
    records.filter((r) => localDateKey(r.timestamp) === day.date)
  );
  if (incoming.some((r) => !stableResponseKey(r) || !isValidRecord(r))) return;
  const keys = keysByDay(incoming).get(day.date);
  if (!keys) return;
  const hashed = digests(home, day.date, keys);
  const additions: TokenRecord[] = [];
  let position = 0;
  for (const [id, counts] of hashed) {
    const r = incoming[position++]!;
    const before = proof.get(id);
    if (before) {
      if (shrank(counts, before)) return; // changed response needs a full comparison
      continue;
    }
    const copy = { ...r, ...(r.usage ? { usage: { ...r.usage } } : {}) };
    if (!skipPricing && r.costEligible !== false && r.usage?.cost !== "direct") {
      const price = day.prices?.[r.model];
      if (!price || price.estimated || price.source === "implied" || price.source === "unpriced")
        return;
      priceWithCard(copy, price.card);
    } else if (skipPricing && day.cost > 0 && r.usage?.cost !== "direct") return;
    additions.push(copy);
  }
  if (!additions.length) return;
  const candidate = cloneDay(day);
  for (const r of additions) foldRecordIntoDay(candidate, r);
  finalizeDay(candidate);
  rememberReceipts(candidate, keysByDay(additions).get(day.date)!);
  changeDay(home, day.date, day, candidate, { additive: true });
  return candidate;
}

// A confirmed seal is recoverable even if a later date advanced the relay.
// Never restore over an existing file, including quarantined files. Explicit
// cleanup removes the recovery copy under the same date lock.
function confirmedPath(home: string, date: string) {
  return join(stateDir(home), "confirmed", date + ".sealed.json");
}
function confirmDay(home: string, day: DailyAggregate) {
  writePrivateFile(confirmedPath(home, day.date), JSON.stringify({ revision: revision(day), day }));
}
function forgetConfirmation(home: string, date: string) {
  try {
    unlinkSync(confirmedPath(home, date));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}
export function recoverAbsentSeals(home: string, warnings: ScanWarning[]) {
  const root = join(stateDir(home), "confirmed");
  if (!existsSync(root)) return;
  ensurePrivateDirectory(root);
  const dir = aggregatesStoreDir(home);
  for (const name of readdirSync(root)) {
    if (!/^\d{4}-\d{2}-\d{2}\.sealed\.json$/.test(name)) continue;
    const date = name.slice(0, 10);
    const target = join(dir, date + ".json");
    if (existsSync(target)) continue;
    withFileLockSync(join(dir, `.${date}.seal.lock`), () => {
      if (existsSync(target) || !existsSync(confirmedPath(home, date))) return;
      const file = confirmedPath(home, date);
      ensurePrivateFile(file);
      const saved = JSON.parse(readFileSync(file, "utf8"));
      if (saved.day?.date !== date || saved.revision !== revision(saved.day))
        throw Error("Invalid recovery copy for " + date);
      writeDayFile(home, saved.day);
      warnings.push({
        scope: "history",
        notice: true,
        message: `Restored missing day ${date} from its verified relay copy.`,
      });
    });
  }
}
