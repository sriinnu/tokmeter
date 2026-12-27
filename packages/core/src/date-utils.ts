/**
 * @sriinnu/tokmeter-core — Local calendar helpers.
 *
 * Keeps the definition of "today" consistent across history freezing,
 * daily aggregation, and statusline/dashboard refresh logic.
 */

/** Start of the local day for the provided timestamp (or now). */
export function startOfLocalDay(timestamp = Date.now()): number {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** End of the local day for the provided timestamp (or now). */
export function endOfLocalDay(timestamp = Date.now()): number {
  const date = new Date(timestamp);
  date.setHours(23, 59, 59, 999);
  return date.getTime();
}

/** Format a timestamp as a local YYYY-MM-DD date key. */
export function localDateKey(timestamp = Date.now()): string {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Half-open `[startMs, endMs)` epoch bounds for a local YYYY-MM-DD calendar day.
 * DST-safe (handles 23h and 25h days). Returns null if `date` is not valid YYYY-MM-DD.
 */
export function localDayBounds(date: string): [number, number] | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const start = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) {
    return null;
  }
  const end = new Date(year, month - 1, day + 1, 0, 0, 0, 0);
  return [start.getTime(), end.getTime()];
}

/** Local YYYY-MM-DD key for yesterday relative to the reference timestamp. */
export function yesterdayDateKey(referenceTimestamp = Date.now()): string {
  return localDateKey(startOfLocalDay(referenceTimestamp) - 1);
}

/** True when both timestamps land on the same local calendar day. */
export function isSameLocalDay(left: number, right: number): boolean {
  return localDateKey(left) === localDateKey(right);
}

/** True when the timestamp is before the current local day. */
export function isBeforeToday(timestamp: number, referenceTimestamp = Date.now()): boolean {
  return timestamp < startOfLocalDay(referenceTimestamp);
}
