import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DayPrices } from "./day-prices.js";
import { ensurePrivateFile, withFileLockSync, writePrivateFile } from "./private-files.js";

function dir(home: string) {
  return join(home, ".cache", "tokmeter", "daily-rates");
}
function path(home: string, date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Error("Invalid rate date");
  return join(dir(home), date + ".json");
}
// A process may disappear between the last live scan and tomorrow's first
// scan. Capture the day's cards independently of the five-minute journal.
export function readRateSnapshot(home: string, date: string): DayPrices | undefined {
  const file = path(home, date);
  if (!existsSync(file)) return;
  ensurePrivateFile(file);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  if (saved.date !== date || !saved.prices || typeof saved.prices !== "object")
    throw Error("Invalid rate snapshot " + date);
  return saved.prices;
}
export function saveRateSnapshot(home: string, date: string, prices: DayPrices) {
  if (!Object.keys(prices).length) return;
  const file = path(home, date);
  withFileLockSync(file + ".lock", () => {
    const previous = readRateSnapshot(home, date);
    const merged = { ...previous, ...prices };
    if (JSON.stringify(previous) !== JSON.stringify(merged))
      writePrivateFile(file, JSON.stringify({ date, prices: merged }));
  });
}
export function capturedRates(home: string, floor?: string) {
  const map = new Map<string, DayPrices>();
  if (!existsSync(dir(home))) return map;
  for (const name of readdirSync(dir(home))) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(name)) continue;
    const date = name.slice(0, 10);
    if (floor && date < floor) continue;
    const prices = readRateSnapshot(home, date);
    if (prices) map.set(date, prices);
  }
  return map;
}
