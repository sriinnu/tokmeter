import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { TokmeterModelSummary } from "../hooks/useTokmeterData.js";
import { ModelTable } from "../pages/models/ModelTable.js";
import { classifyCostStatus } from "./pricing-status.js";

describe("classifyCostStatus and ModelTable pricing display", () => {
  it("distinguishes priced, free, unpriced, and zero entries consistently", () => {
    const unpricedSet = new Set(["local-llama", "weird-free"]);
    expect(classifyCostStatus("gpt-5", 1.25, 1000, unpricedSet)).toBe("priced");
    expect(classifyCostStatus("qwen-coder:free", 0, 5000, unpricedSet)).toBe("free");
    expect(classifyCostStatus("kimi-k2-free@openrouter", 0, 5000, unpricedSet)).toBe("free");
    expect(classifyCostStatus("local-llama", 0, 5000, unpricedSet)).toBe("unpriced");
    expect(classifyCostStatus("weird-free", 0, 5000, unpricedSet)).toBe("unpriced");
    expect(classifyCostStatus("custom-model", 0, 5000)).toBe("unpriced");
    expect(classifyCostStatus("idle-model", 0, 0, unpricedSet)).toBe("zero");
  });

  it("renders '—' in $/1M for unpriced models and distinguishes free vs unpriced", () => {
    const models: TokmeterModelSummary[] = [
      {
        model: "qwen-3:free",
        provider: "openrouter",
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1500,
        cost: 0,
        percentageOfTotal: 0,
      },
      {
        model: "local-ollama",
        provider: "ollama",
        inputTokens: 2000,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 2500,
        cost: 0,
        percentageOfTotal: 0,
      },
    ];

    const html = renderToStaticMarkup(
      <ModelTable models={models} unpricedModels={new Set(["local-ollama"])} />
    );
    expect(html).toContain(">free<");
    expect(html).toContain(">unpriced<");
    expect(html).toContain(">—<");
    expect(html).not.toContain("$0.0000/1M");
  });
});
