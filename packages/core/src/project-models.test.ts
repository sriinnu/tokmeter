import { describe, expect, it } from "vitest";
import {
  classifyModelFamily,
  computeMatchedModelTotals,
  formatTopProjectModels,
  projectMatchesModelFilter,
  summarizeProjectModels,
} from "./project-models.js";

describe("project-models helpers", () => {
  it("classifies major model families including routed ids", () => {
    expect(classifyModelFamily("claude-opus-4-6@vertex")).toBe("claude");
    expect(classifyModelFamily("gpt-astra")).toBe("gpt");
    expect(classifyModelFamily("gpt-5.6-codex")).toBe("gpt");
    expect(classifyModelFamily("o3-mini")).toBe("gpt");
    expect(classifyModelFamily("gemini-carbon")).toBe("gemini");
    expect(classifyModelFamily("deepseek-flash-free@opencode")).toBe("deepseek");
    expect(classifyModelFamily("qwen-3-coder")).toBe("qwen");
    expect(classifyModelFamily("kimi-k2")).toBe("kimi");
    expect(classifyModelFamily("custom-internal-v1")).toBe("other");
  });

  it("deduplicates models across harnesses, skips empty synthetic rows, and detects volume/spend divergence", () => {
    const summary = summarizeProjectModels({
      models: [
        { model: "<synthetic>", provider: "claude-code", cost: 0, totalTokens: 0 },
        { model: "claude-opus-4-6", provider: "claude-code", cost: 8.4, totalTokens: 5_000_000 },
        { model: "claude-opus-4-6", provider: "antigravity", cost: 2.8, totalTokens: 2_000_000 },
        { model: "gemini-carbon", provider: "antigravity", cost: 1.4, totalTokens: 28_000_000 },
        { model: "deepseek-flash:free", provider: "opencode", cost: 0, totalTokens: 15_000_000 },
      ],
    });

    expect(summary.hasMultipleModels).toBe(true);
    expect(summary.items).toHaveLength(3);
    expect(summary.items[0]?.model).toBe("claude-opus-4-6");
    expect(summary.items[0]?.cost).toBeCloseTo(11.2, 5);
    expect(summary.items[0]?.totalTokens).toBe(7_000_000);
    expect(summary.items[0]?.providers).toEqual(["claude-code", "antigravity"]);
    expect(summary.items[2]?.isFree).toBe(true);
    expect(summary.items[2]?.totalTokens).toBe(15_000_000);

    expect(summary.byTokens[0]?.model).toBe("gemini-carbon");
    expect(summary.hasVolumeSpendDivergence).toBe(true);
    expect(summary.leverageNote).toBe("gemini-carbon handled 56% of tokens for 11% of spend");
  });

  it("handles balanced single-harness multi-model projects without false divergence", () => {
    const summary = summarizeProjectModels({
      models: [
        { model: "gpt-astra", provider: "antigravity", cost: 5.0, totalTokens: 5_000_000 },
        { model: "gpt-oss", provider: "antigravity", cost: 5.0, totalTokens: 5_000_000 },
      ],
    });

    expect(summary.hasMultipleModels).toBe(true);
    expect(summary.hasVolumeSpendDivergence).toBe(false);
    expect(summary.leverageNote).toBeNull();
  });

  it("matches model filter substrings, totals matched entries, and formats top models", () => {
    const project = {
      models: [
        { model: "gpt-astra", provider: "antigravity", cost: 14.2, totalTokens: 7_100_000 },
        { model: "gpt-oss", provider: "antigravity", cost: 3.1, totalTokens: 12_400_000 },
        { model: "gemini-carbon", provider: "antigravity", cost: 1.4, totalTokens: 34_700_000 },
        { model: "claude-sonnet-4-6", provider: "claude-code", cost: 0.9, totalTokens: 1_200_000 },
      ],
    };

    expect(projectMatchesModelFilter(project, undefined)).toBe(true);
    expect(projectMatchesModelFilter(project, "  ")).toBe(true);
    expect(projectMatchesModelFilter(project, "ASTRA")).toBe(true);
    expect(projectMatchesModelFilter(project, "grok")).toBe(false);

    const matched = computeMatchedModelTotals(project, "gpt");
    expect(matched.cost).toBeCloseTo(17.3, 5);
    expect(matched.totalTokens).toBe(19_500_000);
    expect(matched.models).toHaveLength(2);

    expect(formatTopProjectModels(project)).toBe("gpt-astra, gpt-oss, gemini-carbon +1");
    expect(formatTopProjectModels({ models: [] })).toBe("—");
  });

  it("ignores empty synthetic rows in model filter and deduplicates cross-provider entries in computeMatchedModelTotals", () => {
    const project = {
      models: [
        { model: "<synthetic>", provider: "claude-code", cost: 0, totalTokens: 0 },
        { model: "claude-opus-4-6", provider: "claude-code", cost: 6, totalTokens: 1000 },
        { model: "claude-opus-4-6", provider: "antigravity", cost: 4, totalTokens: 500 },
      ],
    };
    expect(projectMatchesModelFilter(project, "synthetic")).toBe(false);
    const matched = computeMatchedModelTotals(project, "opus");
    expect(matched.cost).toBe(10);
    expect(matched.totalTokens).toBe(1500);
    expect(matched.models).toEqual([
      {
        model: "claude-opus-4-6",
        cost: 10,
        totalTokens: 1500,
        providers: ["claude-code", "antigravity"],
      },
    ]);
  });
});
