import { describe, expect, it } from "vitest";
import { summarizeCosts } from "./cost-basis.js";
import { createRecord } from "./parsers/utils.js";

describe("cost provenance", () => {
  it("keeps the same model's reported and estimated costs separate across tools", () => {
    const records = [
      createRecord({ timestamp: 0, provider: "codex", model: "shared", cost: 1 }),
      createRecord({
        timestamp: 0,
        provider: "cursor",
        model: "shared",
        cost: 2,
        usage: { cost: "direct" },
      }),
    ];
    const { costBasisToday: total, modelCostBasisToday: grouped } = summarizeCosts(records);
    expect(total).toMatchObject({ estimatedCost: 1, reportedCost: 2 });
    expect(grouped["codex::shared"].estimatedCost).toBe(1);
    expect(grouped["cursor::shared"].reportedCost).toBe(2);
  });
  it("preserves ledger order across interleaved model rows and excludes ineligible charges", () => {
    const row = (model: string, cost: number) =>
      createRecord({ timestamp: 0, provider: "codex", model, cost, usage: { cost: "direct" } });
    const { costBasisToday, modelCostBasisToday } = summarizeCosts([
      row("x", 0.2),
      row("y", 0.1),
      row("x", 0.3),
      { ...row("x", 1), costEligible: false },
      { ...row("y", 1), cost: Number.NaN },
    ]);
    expect(costBasisToday).toMatchObject({
      reportedCost: 0.2 + 0.1 + 0.3,
      reportedRecords: 4,
      unavailableRecords: 1,
    });
    expect(modelCostBasisToday["codex::x"]).toMatchObject({
      reportedCost: 0.2 + 0.3,
      reportedRecords: 2,
      unavailableRecords: 1,
    });
    expect(modelCostBasisToday["codex::y"]).toMatchObject({
      reportedCost: 0.1,
      reportedRecords: 2,
      unavailableRecords: 0,
    });
  });
  it("separates estimates, tool reports, and unavailable costs without inventing charges", () => {
    const record = (cost: number, basis: "calculated" | "direct" | "not_exposed") =>
      createRecord({
        timestamp: 0,
        provider: "codex",
        model: "demo",
        inputTokens: 100,
        cost,
        usage: { cost: basis },
      });
    expect(
      summarizeCosts([
        record(1.25, "calculated"),
        record(0.5, "direct"),
        record(0, "direct"),
        record(0, "not_exposed"),
        { ...record(0, "calculated"), costEligible: false },
        { ...record(0.75, "not_exposed"), usage: undefined },
      ]).costBasisToday
    ).toEqual({
      estimatedCost: 1.25,
      reportedCost: 0.5,
      unclassifiedCost: 0.75,
      estimatedRecords: 1,
      reportedRecords: 2,
      unavailableRecords: 3,
    });
  });

  it("keeps an intentionally free estimate distinct from missing data", () => {
    const free = createRecord({
      timestamp: 0,
      provider: "codex",
      model: "free",
      usage: { cost: "calculated" },
    });
    expect(summarizeCosts([free]).costBasisToday).toMatchObject({
      estimatedCost: 0,
      estimatedRecords: 1,
      unavailableRecords: 0,
    });
  });
});
