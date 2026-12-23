/** Lightweight cumulative reader telemetry. No source paths or content leave the process. */

export type ReaderCacheOutcome = "hit" | "miss" | "append" | "replacement";

export interface ProviderReaderMetrics {
  skippedFiles: number;
  faultEvents: number;
  cacheHits: number;
  cacheMisses: number;
  appendReads: number;
  replacementReads: number;
  sourceBytesRead: number;
  validationBytesRead: number;
}

export type ReaderMetricsSnapshot = Record<string, ProviderReaderMetrics>;

const metrics = new Map<string, ProviderReaderMetrics>();

function counters(providerId: string): ProviderReaderMetrics {
  let value = metrics.get(providerId);
  if (!value) {
    value = {
      skippedFiles: 0,
      faultEvents: 0,
      cacheHits: 0,
      cacheMisses: 0,
      appendReads: 0,
      replacementReads: 0,
      sourceBytesRead: 0,
      validationBytesRead: 0,
    };
    metrics.set(providerId, value);
  }
  return value;
}

export function recordReaderCacheOutcome(providerId: string, outcome: ReaderCacheOutcome): void {
  const value = counters(providerId);
  if (outcome === "hit") value.cacheHits++;
  else if (outcome === "append") value.appendReads++;
  else if (outcome === "replacement") value.replacementReads++;
  else value.cacheMisses++;
}

export function recordReaderBytes(
  providerId: string,
  sourceBytesRead: number,
  validationBytesRead = 0
): void {
  const value = counters(providerId);
  value.sourceBytesRead += Math.max(0, sourceBytesRead);
  value.validationBytesRead += Math.max(0, validationBytesRead);
}

/** Snapshot for daemon diagnostics. Counters are process-lifetime totals unless reset. */
export function getReaderMetrics(): ReaderMetricsSnapshot {
  return Object.fromEntries([...metrics].map(([provider, value]) => [provider, { ...value }]));
}

export function resetReaderMetrics(): void {
  metrics.clear();
}

/** Source files filtered out before parsing (watermark or fork selection). */
export function recordReaderSkips(providerId: string, count: number) {
  if (count > 0) counters(providerId).skippedFiles += count;
}

/** One source can emit multiple partial-read warnings. Never expose its path. */
export function recordReaderFault(providerId: string) {
  counters(providerId).faultEvents++;
}
