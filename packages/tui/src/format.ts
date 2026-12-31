/**
 * Shared formatting and truncation helpers for TUI views.
 */

export function formatNum(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toFixed(0);
}

export function truncateLabel(value: string, maxWidth: number): string {
  if (value.length <= maxWidth) return value;
  if (maxWidth <= 1) return value.slice(0, Math.max(0, maxWidth));
  return `${value.slice(0, maxWidth - 1)}…`;
}

/** Read terminal columns from Ink's stdout stream without unsafe casts. */
export function getStdoutColumns(stdout: NodeJS.WritableStream | undefined, fallback = 80): number {
  if (stdout && "columns" in stdout && typeof stdout.columns === "number" && stdout.columns > 0) {
    return stdout.columns;
  }
  return fallback;
}
