import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PricingService, parseUserOverrides } from "./pricing.js";

describe("PricingService", () => {
  it("preserves explicit free cache and reasoning rates instead of charging fallback rates", async () => {
    const pricing = new PricingService();
    pricing.seedPricing("free-buckets", {
      inputPerMillion: 10,
      outputPerMillion: 50,
      cacheReadPerMillion: 0,
      reasoningOutputPerMillion: 0,
    });
    expect(
      await pricing.calculateCost("free-buckets", 1000, 100, 1_000_000, 0, 1_000_000)
    ).toBeCloseTo(0.015, 10);
  });

  it("rejects negative rates instead of subtracting from spending totals", async () => {
    const pricing = new PricingService();
    pricing.seedPricing("invalid-rates", { inputPerMillion: 10, outputPerMillion: -50 });
    expect(await pricing.getPricing("invalid-rates")).toBeNull();
  });

  it("should create instance without errors", () => {
    const pricing = new PricingService();
    expect(pricing).toBeDefined();
  });

  // Hermetic: scripts/test/vitest-setup.ts points HOME at a temp dir and kosha
  // at the committed catalog fixture, so these run offline and in CI.
  const fixtureIt = process.env.TOKMETER_TEST_REAL_HOME === "1" ? it.skip : it;
  fixtureIt("should initialize from the local kosha catalog", async () => {
    const pricing = new PricingService();
    await pricing.init();
    expect(pricing.pricingUnavailable).toBe(false);
  });

  fixtureIt("should return the fixture's pricing for a known model", async () => {
    const pricing = new PricingService();
    await pricing.init();

    const claudePricing = await pricing.getPricing("claude-sonnet-4-20250514");
    expect(claudePricing?.inputPerMillion).toBe(3);
    expect(claudePricing?.outputPerMillion).toBe(15);
  });

  it("should return null for unknown models", async () => {
    const pricing = new PricingService();
    await pricing.init();

    const unknownPricing = await pricing.getPricing("nonexistent-model-xyz");
    expect(unknownPricing).toBeNull();
  });
});

// ─── calculateCost regression tests ─────────────────────────────────────
// These cover the bug class that produced the 24x Codex overcharge —
// the cost calculator's fallback math for cache reads/writes when the
// resolver doesn't provide explicit rates. Don't remove these without
// reading the relevant commit messages first.
//
// Tests use `seedPricing()` to inject known rates so they exercise the
// math without depending on kosha's network calls or its current data.

describe("calculateCost", () => {
  it("charges Anthropic-style models with explicit cache rates correctly", async () => {
    const pricing = new PricingService();
    // Seed with Anthropic-style rates ($5 input, $25 output, $0.5 read, $6.25 write).
    pricing.seedPricing("test-anthropic", {
      inputPerMillion: 5,
      outputPerMillion: 25,
      cacheReadPerMillion: 0.5,
      cacheWritePerMillion: 6.25,
    });
    // 1M input + 1M output + 1M cache read + 1M cache write
    // = $5 + $25 + $0.5 + $6.25 = $36.75
    const cost = await pricing.calculateCost(
      "test-anthropic",
      1_000_000,
      1_000_000,
      1_000_000,
      1_000_000
    );
    expect(cost).toBeCloseTo(36.75, 2);
  });

  it("does not double-charge cached input as full input", async () => {
    const pricing = new PricingService();
    pricing.seedPricing("test-anthropic", {
      inputPerMillion: 5,
      outputPerMillion: 25,
      cacheReadPerMillion: 0.5,
      cacheWritePerMillion: 6.25,
    });
    // Anthropic semantics: input_tokens = uncached only.
    // 100k uncached input + 900k cached input + 1k output.
    // = 100k * $5/M + 900k * $0.5/M + 1k * $25/M
    // = $0.50 + $0.45 + $0.025 = $0.975
    const cost = await pricing.calculateCost("test-anthropic", 100_000, 1_000, 900_000);
    expect(cost).toBeCloseTo(0.975, 3);
  });

  it("applies 10% cache-read fallback when no explicit rate", async () => {
    const pricing = new PricingService();
    // No cacheReadPerMillion → fallback is 10% of input = $0.3/M cache read.
    // 100k cached → 100k * $0.3/M = $0.03
    pricing.seedPricing("test-grok-style", {
      inputPerMillion: 3,
      outputPerMillion: 15,
    });
    const cost = await pricing.calculateCost("test-grok-style", 0, 0, 100_000);
    expect(cost).toBeCloseTo(0.03, 3);
  });

  it("does NOT apply cache-write fallback (must be explicit)", async () => {
    const pricing = new PricingService();
    // No cacheWritePerMillion → cache writes should be free.
    // The 1.25x fallback is gated to Anthropic-only by requiring an
    // explicit rate; otherwise providers without cache write billing
    // would be wrongly charged.
    pricing.seedPricing("test-grok-style", {
      inputPerMillion: 3,
      outputPerMillion: 15,
    });
    const cost = await pricing.calculateCost("test-grok-style", 0, 0, 0, 100_000);
    expect(cost).toBe(0);
  });

  // Claude Code caches with the 1h TTL exclusively. Anthropic bills 1h writes
  // at 2× input; the registry's cacheWritePerMillion is the 5m (1.25×) rate.
  it("bills the 1h-TTL share of cache writes at 2× input for Claude models", async () => {
    const pricing = new PricingService();
    pricing.seedPricing("claude-test", {
      inputPerMillion: 10,
      outputPerMillion: 50,
      cacheReadPerMillion: 0.25,
      cacheWritePerMillion: 12.5,
    });
    // 1M cache writes, 600k of them 1h: 400k × $12.5/M + 600k × $20/M = $5 + $12 = $17
    const cost = await pricing.calculateCost("claude-test", 0, 0, 0, 1_000_000, 0, 600_000);
    expect(cost).toBeCloseTo(17, 6);
  });

  it("bills a non-Claude vendor's 1h share at its own write rate (2× is Anthropic's rule)", async () => {
    const pricing = new PricingService();
    // Claude Code pointed at another vendor via ANTHROPIC_BASE_URL still
    // reports a 1h share; that vendor's 0.625× write rate must not become 2×.
    pricing.seedPricing("other-vendor-m2", {
      inputPerMillion: 1,
      outputPerMillion: 4,
      cacheWritePerMillion: 0.625,
    });
    const cost = await pricing.calculateCost("other-vendor-m2", 0, 0, 0, 1_000_000, 0, 1_000_000);
    expect(cost).toBeCloseTo(0.625, 6);
  });

  it("honors an override that carries only cacheWrite1hPerMillion", async () => {
    const pricing = new PricingService();
    pricing.seedPricing("claude-only-1h", {
      inputPerMillion: 5,
      outputPerMillion: 25,
      cacheWrite1hPerMillion: 10,
    });
    // 1h share billed at $10/M; the 5m remainder has no rate and stays free.
    const cost = await pricing.calculateCost("claude-only-1h", 0, 0, 0, 1_000_000, 0, 400_000);
    expect(cost).toBeCloseTo(4, 6);
  });

  it("prefers an explicit cacheWrite1hPerMillion over the 2× fallback", async () => {
    const pricing = new PricingService();
    pricing.seedPricing("claude-test-1h", {
      inputPerMillion: 10,
      outputPerMillion: 50,
      cacheWritePerMillion: 12.5,
      cacheWrite1hPerMillion: 18,
    });
    // all 1M writes are 1h → 1M × $18/M
    const cost = await pricing.calculateCost("claude-test-1h", 0, 0, 0, 1_000_000, 0, 1_000_000);
    expect(cost).toBeCloseTo(18, 6);
  });

  it("leaves 5m-only writes and write-free providers unchanged", async () => {
    const pricing = new PricingService();
    pricing.seedPricing("claude-test", {
      inputPerMillion: 10,
      outputPerMillion: 50,
      cacheWritePerMillion: 12.5,
    });
    // No 1h share → the old math, to the cent.
    expect(await pricing.calculateCost("claude-test", 0, 0, 0, 1_000_000)).toBeCloseTo(12.5, 6);
    // A 1h share can't exceed the total; clamp instead of inventing tokens.
    expect(
      await pricing.calculateCost("claude-test", 0, 0, 0, 1_000_000, 0, 5_000_000)
    ).toBeCloseTo(20, 6);
    // A negative share can't refund anything.
    expect(
      await pricing.calculateCost("claude-test", 0, 0, 0, 1_000_000, 0, -5_000_000)
    ).toBeCloseTo(12.5, 6);
    // Providers without a write rate stay free even with a 1h share reported.
    pricing.seedPricing("test-grok-style", { inputPerMillion: 3, outputPerMillion: 15 });
    expect(await pricing.calculateCost("test-grok-style", 0, 0, 0, 100_000, 0, 100_000)).toBe(0);
  });

  it("returns 0 for unknown model (no kosha hit)", async () => {
    const pricing = new PricingService();
    const cost = await pricing.calculateCost("totally-fake-model-xyz-9000", 1_000_000, 1_000_000);
    expect(cost).toBe(0);
  });

  it("Gemini-style explicit ~25% cache rate is honored, not overridden by 10% fallback", async () => {
    const pricing = new PricingService();
    // $1.25 input, $10 output, $0.31 cache read (25% of input — explicit).
    // 1M cached → 1M * $0.31/M = $0.31
    // (If the 10% fallback fired wrongly, we'd get $0.125 — visibly different)
    pricing.seedPricing("test-gemini-style", {
      inputPerMillion: 1.25,
      outputPerMillion: 10,
      cacheReadPerMillion: 0.31,
    });
    const cost = await pricing.calculateCost("test-gemini-style", 0, 0, 1_000_000);
    expect(cost).toBeCloseTo(0.31, 2);
  });

  // ─── User overrides ────────────────────────────────────────────────────
  // These exercise the resolution chain by priming `seedPricing` with what
  // the user-overrides loader would have produced. The disk-read path is
  // covered by the schema + integration tests; here we lock in the priority
  // order so a future refactor doesn't accidentally let kosha shadow user
  // rates.

  it("user-override beats kosha for the same model id", async () => {
    const pricing = new PricingService();
    // Simulate a user override applied at init() — the cache prime mimics
    // what `loadUserOverrides()` puts in place before any kosha lookup.
    pricing.seedPricing("claude-opus-4-7", {
      inputPerMillion: 4,
      outputPerMillion: 20,
    });
    const cost = await pricing.calculateCost("claude-opus-4-7", 1_000_000, 1_000_000);
    // Negotiated rate: $4 + $20 = $24 (vs kosha's $5 + $25 = $30)
    expect(cost).toBeCloseTo(24, 2);
  });

  it("applies 2x input rate for Claude 1h cache writes when override omits cacheWrite rates, while honoring explicit 0", async () => {
    const pricing = new PricingService();
    pricing.seedPricing("claude-opus-4-7", {
      inputPerMillion: 4,
      outputPerMillion: 20,
    });
    const cost1h = await pricing.calculateCost("claude-opus-4-7", 0, 0, 0, 1_000_000, 0, 1_000_000);
    expect(cost1h).toBeCloseTo(8, 6);

    pricing.seedPricing("claude-opus-4-7", {
      inputPerMillion: 4,
      outputPerMillion: 20,
      cacheWritePerMillion: 0,
    });
    const zeroOverride = await pricing.calculateCost(
      "claude-opus-4-7",
      0,
      0,
      0,
      1_000_000,
      0,
      1_000_000
    );
    expect(zeroOverride).toBe(0);

    pricing.seedPricing("claude-opus-4-7", {
      inputPerMillion: 4,
      outputPerMillion: 20,
      cacheWritePerMillion: 5,
      cacheWrite1hPerMillion: 0,
    });
    const zero1hOverride = await pricing.calculateCost(
      "claude-opus-4-7",
      0,
      0,
      0,
      1_000_000,
      0,
      1_000_000
    );
    expect(zero1hOverride).toBe(0);
  });

  it("zero-priced user overrides are respected (free internal deployments)", async () => {
    const pricing = new PricingService();
    pricing.seedPricing("internal-llama-deployment", {
      inputPerMillion: 0,
      outputPerMillion: 0,
    });
    const cost = await pricing.calculateCost("internal-llama-deployment", 10_000_000, 10_000_000);
    expect(cost).toBe(0);
  });
  it("does not poison pricing cache during concurrent init() and preserves seeded rates", async () => {
    const home = mkdtempSync(join(tmpdir(), "tokmeter-pricing-race-"));
    try {
      mkdirSync(join(home, ".tokmeter"), { recursive: true });
      writeFileSync(
        join(home, ".tokmeter", "pricing-overrides.json"),
        JSON.stringify({
          "race-override-model": { inputPerMillion: 12, outputPerMillion: 48 },
        })
      );
      const pricing = new PricingService(undefined, home);
      pricing.seedPricing("preseeded-model", { inputPerMillion: 7, outputPerMillion: 21 });

      const initPromise = pricing.init();
      const midInitPrice = await pricing.getPricing("race-override-model");
      expect(midInitPrice).toBeNull();
      await initPromise;

      const resolved = await pricing.getPricing("race-override-model");
      expect(resolved?.inputPerMillion).toBe(12);
      expect(resolved?.outputPerMillion).toBe(48);

      const seeded = await pricing.getPricing("preseeded-model");
      expect(seeded?.inputPerMillion).toBe(7);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("parseUserOverrides", () => {
  it("reads prices and `as` entries, skipping anything malformed", () => {
    const { prices, priceAs } = parseUserOverrides({
      "codex-auto-review": { as: " gpt-5.6-luna " },
      "internal-model": { inputPerMillion: 0, outputPerMillion: 0 },
      "self-loop": { as: "self-loop" },
      "empty-as": { as: "" },
      "half-price": { inputPerMillion: 1 },
      "not-an-object": 5,
    });
    expect([...priceAs]).toEqual([["codex-auto-review", "gpt-5.6-luna"]]);
    expect([...prices.keys()]).toEqual(["internal-model"]);
  });

  it("returns empty maps for a non-object file", () => {
    for (const bad of [null, [], "x", 3]) {
      const { prices, priceAs } = parseUserOverrides(bad);
      expect(prices.size + priceAs.size).toBe(0);
    }
  });
});

describe("manifest preview/EAP suffix fallback", () => {
  it("resolves unpriced base model via its direct EAP/preview sibling without cross-matching tiers", async () => {
    const home = mkdtempSync(join(tmpdir(), "tokmeter-pricing-eap-"));
    try {
      mkdirSync(join(home, ".kosha"), { recursive: true });
      writeFileSync(
        join(home, ".kosha", "registry.json"),
        JSON.stringify({
          schemaVersion: 1,
          models: [
            {
              providerId: "google",
              canonicalProviderId: "google",
              modelId: "gemini-4-helium",
              pricing: null,
              originPricing: null,
            },
            {
              providerId: "openrouter",
              canonicalProviderId: "google",
              modelId: "gemini-4-helium-eap",
              pricing: { inputPerMillion: 9, outputPerMillion: 99 },
              originPricing: null,
            },
            {
              providerId: "google",
              canonicalProviderId: "google",
              modelId: "gemini-4-helium-eap",
              pricing: { inputPerMillion: 1.5, outputPerMillion: 7.5, cacheReadPerMillion: 0.075 },
              originPricing: null,
            },
            {
              providerId: "google",
              canonicalProviderId: "google",
              modelId: "gemini-4-helium-eap:batch",
              pricing: { inputPerMillion: 0.75, outputPerMillion: 3.75 },
              originPricing: null,
            },
            {
              providerId: "google",
              canonicalProviderId: "google",
              modelId: "gemini-4-argon-fast",
              pricing: { inputPerMillion: 6, outputPerMillion: 30 },
              originPricing: null,
            },
          ],
        })
      );
      const pricing = new PricingService(join(home, ".kosha", "cache"), home);
      // Lookup via manifest directly (skipping external kosha network/registry).
      const resolved = await pricing.getPricingWithSource("gemini-4-helium");
      expect(resolved.pricing).toMatchObject({
        inputPerMillion: 1.5,
        outputPerMillion: 7.5,
        cacheReadPerMillion: 0.075,
      });
      expect(resolved.source).toEqual({ tier: "manifest", matchedId: "gemini-4-helium-eap" });

      // Must never cross-match distinct tier suffixes like -fast.
      const miss = await pricing.getPricingWithSource("gemini-4-argon");
      expect(miss.pricing).toBeNull();
      expect(miss.source.tier).toBe("unpriced");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("falls back across effort suffixes while preserving exact effort rows and distinct tiers", async () => {
    const home = mkdtempSync(join(tmpdir(), "tokmeter-effort-pricing-"));
    try {
      mkdirSync(join(home, ".kosha"), { recursive: true });
      writeFileSync(
        join(home, ".kosha", "registry.json"),
        JSON.stringify({
          schemaVersion: 1,
          models: [
            {
              providerId: "google",
              canonicalProviderId: "google",
              modelId: "gemini-4-neon",
              pricing: { inputPerMillion: 2, outputPerMillion: 10 },
              originPricing: null,
            },
            {
              providerId: "google",
              canonicalProviderId: "google",
              modelId: "gemini-4-helium-eap",
              pricing: { inputPerMillion: 1.5, outputPerMillion: 7.5 },
              originPricing: null,
            },
            {
              providerId: "google",
              canonicalProviderId: "google",
              modelId: "gemini-4-neon-xhigh",
              pricing: { inputPerMillion: 9, outputPerMillion: 45 },
              originPricing: null,
            },
          ],
        })
      );
      const pricing = new PricingService(join(home, ".kosha", "cache"), home);

      expect((await pricing.getPricingWithSource("gemini-4-neon-high")).pricing).toMatchObject({
        inputPerMillion: 2,
        outputPerMillion: 10,
      });
      expect((await pricing.getPricingWithSource("gemini-4-helium-high")).pricing).toMatchObject({
        inputPerMillion: 1.5,
        outputPerMillion: 7.5,
      });
      // Exact effort-named row wins over base fallback.
      expect((await pricing.getPricingWithSource("gemini-4-neon-xhigh")).pricing).toMatchObject({
        inputPerMillion: 9,
        outputPerMillion: 45,
      });
      // Distinct tier suffixes like -fast are never stripped.
      expect((await pricing.getPricingWithSource("gemini-4-neon-fast")).pricing).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
