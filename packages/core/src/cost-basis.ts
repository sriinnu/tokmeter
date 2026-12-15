import type { CostBasis, TokenRecord } from "./types.js";

function emptyBasis(): CostBasis {
  return {
    estimatedCost: 0,
    reportedCost: 0,
    unclassifiedCost: 0,
    estimatedRecords: 0,
    reportedRecords: 0,
    unavailableRecords: 0,
  };
}

/** Keep ledger order for both totals so grouping never changes the rounded sum. */
export function summarizeCosts(records: TokenRecord[]) {
  const total = emptyBasis();
  const groups = new Map<string, CostBasis>();
  for (const record of records) {
    const key = `${record.provider}::${record.model}`;
    let model = groups.get(key);
    if (!model) {
      model = emptyBasis();
      groups.set(key, model);
    }
    const cost = Number.isFinite(record.cost) ? Math.max(0, record.cost) : 0;
    const basis = record.usage?.cost;
    if (record.costEligible === false) {
      total.unavailableRecords++;
      model.unavailableRecords++;
    } else if (basis === "direct") {
      total.reportedCost += cost;
      model.reportedCost += cost;
      total.reportedRecords++;
      model.reportedRecords++;
    } else if (basis === "calculated" || basis === "estimated") {
      total.estimatedCost += cost;
      model.estimatedCost += cost;
      total.estimatedRecords++;
      model.estimatedRecords++;
    } else {
      total.unclassifiedCost += cost;
      model.unclassifiedCost += cost;
      total.unavailableRecords++;
      model.unavailableRecords++;
    }
  }
  return { costBasisToday: total, modelCostBasisToday: Object.fromEntries(groups) };
}
