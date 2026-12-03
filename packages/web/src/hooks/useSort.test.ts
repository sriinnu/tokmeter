import { describe, expect, it } from "vitest";
import { nextSortState, sortRows } from "./useSort.js";

describe("useSort helpers", () => {
  const accessors = {
    name: (r: { name: string; cost: number }) => r.name,
    cost: (r: { name: string; cost: number }) => r.cost,
  };

  it("guards toggle against empty rows without throwing", () => {
    const empty: Array<{ name: string; cost: number }> = [];
    expect(nextSortState({ key: "cost", direction: "desc" }, "name", empty, accessors)).toEqual({
      key: "name",
      direction: "desc",
    });
    expect(nextSortState({ key: "cost", direction: "desc" }, "cost", empty, accessors)).toEqual({
      key: "cost",
      direction: "asc",
    });
  });

  it("handles NaN numeric values cleanly in comparator", () => {
    const rows = [
      { name: "a", cost: Number.NaN },
      { name: "b", cost: 10 },
      { name: "c", cost: 2 },
    ];
    expect(
      sortRows(rows, accessors, { key: "cost", direction: "desc" }).map((r) => r.name)
    ).toEqual(["b", "c", "a"]);
    expect(sortRows(rows, accessors, { key: "cost", direction: "asc" }).map((r) => r.name)).toEqual(
      ["c", "b", "a"]
    );
  });
});
