import { useMemo, useState } from "react";

export type SortDirection = "asc" | "desc";

export interface SortState<K extends string> {
  key: K;
  direction: SortDirection;
}

/** Pure comparator over already-computed rows, guarding NaN so rows never scramble. */
export function sortRows<T, K extends string>(
  rows: readonly T[],
  accessors: Record<K, (row: T) => number | string>,
  sort: SortState<K>
): T[] {
  const get = accessors[sort.key];
  const factor = sort.direction === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const left = get(a);
    const right = get(b);
    if (typeof left === "number" && typeof right === "number") {
      const leftNaN = Number.isNaN(left);
      const rightNaN = Number.isNaN(right);
      if (leftNaN && rightNaN) return 0;
      if (leftNaN) return 1;
      if (rightNaN) return -1;
      return (left - right) * factor;
    }
    return String(left).localeCompare(String(right)) * factor;
  });
}

/** Pure next-sort transition that guards against empty `rows` when choosing initial direction. */
export function nextSortState<T, K extends string>(
  current: SortState<K>,
  key: K,
  rows: readonly T[],
  accessors: Record<K, (row: T) => number | string>
): SortState<K> {
  if (current.key === key) {
    return { key, direction: current.direction === "asc" ? "desc" : "asc" };
  }
  const sample = rows.length > 0 ? accessors[key](rows[0] as T) : undefined;
  return { key, direction: typeof sample === "string" ? "asc" : "desc" };
}

/**
 * Client-side sort over already-computed rows. Accessors return the raw
 * number/string; formatting stays in the cell so sorting never runs on a
 * "1.2M" string.
 */
export function useSort<T, K extends string>(
  rows: T[],
  accessors: Record<K, (row: T) => number | string>,
  initial: SortState<NoInfer<K>>
) {
  const [sort, setSort] = useState<SortState<K>>(initial);

  const sorted = useMemo(() => sortRows(rows, accessors, sort), [rows, accessors, sort]);

  const toggle = (key: K) => setSort((current) => nextSortState(current, key, rows, accessors));

  return { sorted, sort, toggle };
}
