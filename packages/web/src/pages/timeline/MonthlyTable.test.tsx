import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { TokmeterDailyEntry } from "../../hooks/useTokmeterData.js";
import { MonthlyTable } from "./MonthlyTable.js";

describe("MonthlyTable", () => {
  it("guards against 'unknown' or malformed dates without throwing RangeError", () => {
    const daily: TokmeterDailyEntry[] = [
      {
        date: "unknown",
        totalTokens: 500,
        inputTokens: 300,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        cost: 1.5,
        records: 2,
      },
      {
        date: "2026-10-15",
        totalTokens: 1000,
        inputTokens: 600,
        outputTokens: 400,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        cost: 3.0,
        records: 4,
      },
    ];

    const html = renderToStaticMarkup(<MonthlyTable daily={daily} todayKey="2026-10-15" />);
    expect(html).toContain("unknown");
    expect(html).toContain("2026");
    expect(html).toContain("In progress");
  });
});
