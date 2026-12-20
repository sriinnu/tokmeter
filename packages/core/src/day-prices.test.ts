// Dated prices: a sealed day keeps the rates it was billed at, so a rebuild
// changes its cost only when its tokens change — never because kosha's rates
// moved since. These drive the REAL codex parser against fixture rollouts in a
// temp home, with a fake kosha whose prices the test can move.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { aggregateRecordsByDay, type DailyAggregate } from "./aggregates.js";
import {
  DailyAccumulator,
  readDayFile,
  sealRolledOverDay,
  writeDayFile,
} from "./aggregates-store.js";
import { computeCrossToolComparison } from "./cross-tool.js";
import {
  attachDayPrices,
  type CardSource,
  type DayPrices,
  impliedPrices,
  priceCardsFor,
  priceWithCard,
} from "./day-prices.js";
import { saveRateSnapshot } from "./price-snapshots.js";
import { costFromCard, type PriceCard, PricingService, ratesAt } from "./pricing.js";
import {
  backfillProviderIntoRelay,
  rebuildRecentWindow,
  refreshFromRelay,
} from "./relay-loader.js";
import type { ScanContext } from "./scan-pipeline.js";
import type { ScanWarning, TokenRecord } from "./types.js";

const M = 1_000_000;
const REF = Date.parse("2026-06-15T12:00:00"); // local noon
const DAY_KEY = "2026-06-13";
const dayTs = Date.parse(`${DAY_KEY}T12:00:00`);

/** A kosha stand-in: today's cards, movable between seal and rebuild. */
class FakeKosha {
  cards: Record<string, PriceCard> = {};
  async init() {}
  getRegistryMtime() {
    return 1;
  }
  hasUserOverride() {
    return false;
  }
  async getPricingWithSource(model: string) {
    const pricing = this.cards[model] ?? null;
    return {
      pricing,
      source: { tier: pricing ? ("kosha-exact" as const) : ("unpriced" as const) },
    };
  }
  async calculateCost(model: string, i: number, o: number, cr = 0, cw = 0, rs = 0, cw1h = 0) {
    const card = this.cards[model];
    return card ? costFromCard(model, card, i, o, cr, cw, rs, cw1h) : 0;
  }
}

const card = (input: number, output = input * 4): PriceCard => ({
  inputPerMillion: input,
  outputPerMillion: output,
});

function rollout(day: string, model: string, inputs: number[]): string {
  return [
    { timestamp: `${day}T12:00:00`, type: "session_meta", payload: { cwd: "/tmp/demo" } },
    { timestamp: `${day}T12:00:01`, type: "turn_context", payload: { model } },
    ...inputs.map((n, i) => ({
      timestamp: `${day}T12:00:${String(2 + i).padStart(2, "0")}`,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { last_token_usage: { input_tokens: n, output_tokens: 0 } },
      },
    })),
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");
}

function writeRollout(home: string, model: string, inputs: number[], tag = model): void {
  const [y, m, d] = DAY_KEY.split("-");
  const dir = join(home, ".codex/sessions", y, m, d);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `rollout-${DAY_KEY}-${tag}.jsonl`), rollout(DAY_KEY, model, inputs));
}

const rec = (provider: string, model: string, inputTokens: number, cost: number, i = 0) =>
  ({
    timestamp: dayTs + i,
    provider,
    model,
    project: "demo",
    inputTokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    cost,
  }) as TokenRecord;

function sealed(records: TokenRecord[], prices?: DayPrices): DailyAggregate {
  const [day] = aggregateRecordsByDay(records);
  if (prices) day.prices = prices;
  return day;
}

describe("rebuilds bill a sealed day at its own prices", () => {
  let home: string;
  let kosha: FakeKosha;
  let ctx: ScanContext;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tokmeter-prices-"));
    kosha = new FakeKosha();
    ctx = { homeDir: home, pricing: kosha as unknown as PricingService, skipPricing: false };
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test("a restart after midnight bills an unsealed day from its live snapshot", async () => {
    saveRateSnapshot(home, DAY_KEY, { "gpt-5": { card: card(2), source: "kosha-exact" } });
    kosha.cards["gpt-5"] = card(9);
    writeRollout(home, "gpt-5", [M]);
    const state = await refreshFromRelay(ctx, REF, [], false);
    expect(state.aggregates.get(DAY_KEY)?.cost).toBeCloseTo(2, 10);
    expect(readDayFile(home, DAY_KEY)?.prices?.["gpt-5"]?.card.inputPerMillion).toBe(2);
  });
  test("a grown day is billed at the card it sealed with, not today's rate", async () => {
    // Sealed at $2/M with 1M tokens; kosha has since moved to $5/M; raw shows 2M.
    writeDayFile(
      home,
      sealed([rec("codex", "gpt-5", M, 2)], { "gpt-5": { card: card(2), source: "kosha-exact" } })
    );
    kosha.cards["gpt-5"] = { ...card(5), bands: [{ aboveInputTokens: 10, ...card(10) }] };
    writeRollout(home, "gpt-5", [M, M]);

    const state = await rebuildRecentWindow(ctx, REF, [], 7);
    const day = state.aggregates.get(DAY_KEY);
    expect(day?.totalTokens).toBe(2 * M);
    expect(day?.cost).toBeCloseTo(4, 10); // 2M × $2, not 2M × $5 = $10
    expect(day?.prices?.["gpt-5"]?.card.inputPerMillion).toBe(2);
    expect(readDayFile(home, DAY_KEY)?.prices?.["gpt-5"]?.card.inputPerMillion).toBe(2);
  });

  test("a rebuild uses the frozen threshold separately for each call", async () => {
    const prices = new PricingService();
    prices.seedPricing("gpt-5", {
      ...card(1),
      bands: [{ aboveInputTokens: 272_000, ...card(2) }],
    });
    const frozen = await priceCardsFor(["gpt-5"], prices);
    writeDayFile(home, sealed([rec("codex", "gpt-5", 100_000, 0.1)], frozen));
    kosha.cards["gpt-5"] = card(9);
    writeRollout(home, "gpt-5", [100_000, 200_000, 300_000]);
    await rebuildRecentWindow(ctx, REF, [], 7);
    const day = readDayFile(home, DAY_KEY);
    expect(day?.totalTokens).toBe(600_000);
    expect(day?.cost).toBeCloseTo(0.1 + 0.2 + 0.6, 10);
    expect(day?.prices).toEqual(frozen);
  });

  test("same tokens, prices moved: a forced rebuild leaves the cost exactly as sealed", async () => {
    writeDayFile(
      home,
      sealed([rec("codex", "gpt-5", M, 2)], { "gpt-5": { card: card(2), source: "kosha-exact" } })
    );
    kosha.cards["gpt-5"] = card(1); // cheaper today: the guard alone wouldn't stop a force
    writeRollout(home, "gpt-5", [M]);

    const state = await rebuildRecentWindow(ctx, REF, [], 7, true);
    expect(state.aggregates.get(DAY_KEY)?.cost).toBeCloseTo(2, 10);
  });

  test("a day sealed before cards existed rebuilds at its implied price level", async () => {
    // Legacy: 1M tokens sealed at $3, no cards. Today's card is $5/M.
    writeDayFile(home, sealed([rec("codex", "gpt-5", M, 3)]));
    kosha.cards["gpt-5"] = card(5);
    writeRollout(home, "gpt-5", [M, M]);

    const state = await rebuildRecentWindow(ctx, REF, [], 7);
    const day = state.aggregates.get(DAY_KEY);
    expect(day?.cost).toBeCloseTo(6, 10); // 2M at the day's own $3/M
    expect(day?.prices?.["gpt-5"]).toMatchObject({ source: "implied" });
    expect(day?.prices?.["gpt-5"]?.card.inputPerMillion).toBeCloseTo(3, 10);
  });

  test("a legacy day's model kosha no longer prices keeps its cost through a forced rebuild", async () => {
    // Sealed at $3 for 1M tokens (priced through an alias back then); kosha
    // has no card for it today. Force consents to a token shrink, not to $0.
    writeDayFile(home, sealed([rec("codex", "gpt-5", M, 3)]));
    writeRollout(home, "gpt-5", [M]);

    const same = await rebuildRecentWindow(ctx, REF, [], 7, true);
    expect(same.aggregates.get(DAY_KEY)?.cost).toBeCloseTo(3, 10);
    expect(same.aggregates.get(DAY_KEY)?.prices?.["gpt-5"]).toMatchObject({ source: "implied" });

    // A grown day bills the new tokens at the day's own average rate.
    writeDayFile(home, sealed([rec("codex", "gpt-5", M, 3)]));
    writeRollout(home, "gpt-5", [M, M]);
    const grown = await rebuildRecentWindow(ctx, REF, [], 7, true);
    expect(grown.aggregates.get(DAY_KEY)?.cost).toBeCloseTo(6, 10);
  });

  test("a rebuild loads kosha before implying cards (aliases resolve only once loaded)", async () => {
    // A legacy $3 day for a model kosha prices at $5/M — but only after init,
    // the way runtime-only matches (aliases, fuzzy) behave on a fresh core.
    writeDayFile(home, sealed([rec("codex", "gpt-5", M, 3)]));
    writeRollout(home, "gpt-5", [M, M]);
    let loaded = false;
    kosha.init = async () => {
      loaded = true;
    };
    const lookup = kosha.getPricingWithSource.bind(kosha);
    // Before init, every model looks unpriced.
    kosha.getPricingWithSource = async (model: string) => lookup(loaded ? model : "not-loaded");
    kosha.cards["gpt-5"] = card(5);

    const state = await rebuildRecentWindow(ctx, REF, [], 7, true);
    const day = state.aggregates.get(DAY_KEY);
    // Implied from today's $5 card scaled to the sealed $3 — the day's own
    // per-bucket level — not a flat card guessed for an "unpriced" model.
    expect(day?.prices?.["gpt-5"]?.card.inputPerMillion).toBeCloseTo(3, 10);
    expect(day?.prices?.["gpt-5"]?.card.outputPerMillion).toBeCloseTo(12, 10);
    expect(day?.cost).toBeCloseTo(6, 10);
  });

  test("a model the day had no card for is billed and carded at today's rate", async () => {
    writeDayFile(
      home,
      sealed([rec("codex", "gpt-5", M, 2)], { "gpt-5": { card: card(2), source: "kosha-exact" } })
    );
    kosha.cards["gpt-5"] = card(5);
    kosha.cards["gpt-5-mini"] = card(1);
    writeRollout(home, "gpt-5", [M]);
    writeRollout(home, "gpt-5-mini", [M]);

    const state = await rebuildRecentWindow(ctx, REF, [], 7);
    const day = state.aggregates.get(DAY_KEY);
    expect(day?.models["gpt-5"]?.cost).toBeCloseTo(2, 10);
    expect(day?.models["gpt-5-mini"]?.cost).toBeCloseTo(1, 10);
    expect(day?.prices?.["gpt-5-mini"]).toMatchObject({ source: "kosha-exact" });
  });

  test("a backfilled provider is billed at the day's card for a model it shares", async () => {
    // Claude Code used gpt-5 that day at $2/M; Codex is backfilled later.
    writeDayFile(
      home,
      sealed([rec("claude-code", "gpt-5", M, 2)], {
        "gpt-5": { card: card(2), source: "kosha-exact" },
      })
    );
    kosha.cards["gpt-5"] = card(5);
    writeRollout(home, "gpt-5", [M]);

    const warnings: ScanWarning[] = [];
    await backfillProviderIntoRelay(ctx, "codex", REF, warnings, 7);
    const day = readDayFile(home, DAY_KEY);
    expect(day?.providers.codex?.cost).toBeCloseTo(2, 10);
    expect(day?.cost).toBeCloseTo(4, 10);
  });
});

describe("per-request context pricing", () => {
  const long = {
    aboveInputTokens: 272_000,
    inputPerMillion: 2,
    outputPerMillion: 6,
    cacheReadPerMillion: 0.2,
    cacheWritePerMillion: 2.5,
  };
  const base = { ...card(1, 3), cacheReadPerMillion: 0.1, cacheWritePerMillion: 1 };
  const tiered = { ...base, bands: [long] };

  test("projects each request at its own tier and ignores other days", async () => {
    const prices = new PricingService();
    prices.seedPricing("m", tiered);
    const small = rec("codex", "m", 150_000, 0.15);
    const large = { ...rec("codex", "m", 271_001, 0.542202, 1), cacheReadTokens: 1_000 };
    const previous = rec("codex", "m", M, 2, -86_400_000);
    const day = sealed([small, large]);
    const view = await computeCrossToolComparison(prices, day, [small], [previous, small, large]);
    expect(view.projections[0]?.projectedCost).toBeCloseTo(0.692202, 10);
    expect(view.todayActualCost).toBeCloseTo(0.692202, 10);
  });

  test("uses base rates when only aggregates or a partial request window survive", async () => {
    const prices = new PricingService();
    prices.seedPricing("m", tiered);
    const a = rec("codex", "m", 150_000, 0.15);
    const b = rec("codex", "m", 150_000, 0.15, 1);
    const day = sealed([a, b]);
    for (const records of [undefined, [a]]) {
      const view = await computeCrossToolComparison(prices, day, [a], records);
      expect(view.projections[0]?.projectedCost).toBeCloseTo(0.3, 10);
    }
  });

  test("counts uncached input, reads and writes once, excluding output and reasoning", async () => {
    const prices = new PricingService();
    prices.seedPricing("m", tiered);
    expect(await prices.calculateCost("m", 272_001, 1_000, 0, 1_000)).toBeCloseTo(0.552502, 10);
    expect(await prices.calculateCost("m", 271_001, 1_000, 0, 1_000)).toBeCloseTo(0.550502, 10);
    expect(await prices.calculateCost("m", 271_001, 1_000, 1_000)).toBeCloseTo(0.548202, 10);
    expect(await prices.calculateCost("m", 271_000, 1_000, 0, 1_000, 1_000, 500)).toBeCloseTo(
      0.278,
      10
    );
  });

  test("selects the highest matching tier, including zero rates and TTL-specific writes", async () => {
    const prices = new PricingService();
    const larger = {
      ...long,
      aboveInputTokens: 400_000,
      inclusive: true,
      inputPerMillion: 4,
      cacheReadPerMillion: 0,
      cacheWrites: [
        { ttlSeconds: 300, perMillion: 0 },
        { ttlSeconds: 3_600, perMillion: 7 },
      ],
    };
    prices.seedPricing("m", { ...base, bands: [larger, long] });
    expect(await prices.calculateCost("m", 397_000, 0, 1_000, 2_000, 0, 1_000)).toBeCloseTo(
      1.595,
      10
    );
    expect(await prices.calculateCost("m", 399_999, 0)).toBeCloseTo(0.799998, 10);
    expect(await prices.calculateCost("m", 1_000, 0)).toBeCloseTo(0.001, 10);
  });

  test("normalizes the legacy threshold and scales unspecified cache rates", async () => {
    const prices = new PricingService();
    prices.seedPricing("m", {
      ...base,
      longContextThresholdTokens: 100_000,
      longContextInputPerMillion: 2,
    });
    expect(await prices.calculateCost("m", 100_000, 1_000, 1_000, 1_000)).toBeCloseTo(0.2052, 10);
  });

  test("never applies a threshold to the sum of small requests on a legacy day", async () => {
    const prices = new PricingService();
    prices.seedPricing("m", tiered);
    const a = rec("codex", "m", 150_000, 0.15);
    const b = rec("codex", "m", 150_000, 0.15, 1);
    const implied = await impliedPrices(sealed([a, b]), prices);
    expect(implied.m!.card.bands).toBeUndefined();
    priceWithCard(a, implied.m!.card);
    priceWithCard(b, implied.m!.card);
    expect(a.cost + b.cost).toBeCloseTo(0.3, 10);
  });

  test.each([
    { ...long, aboveInputTokens: -1 },
    { ...long, inclusive: "false" },
    { ...long, outputPerMillion: Number.NaN },
    { ...long, cacheReadPerMillion: -1 },
    { ...long, cacheWrites: [{ ttlSeconds: 300, perMillion: Infinity }] },
  ])("rejects malformed tiers without billing a guessed price", async (band) => {
    const prices = new PricingService();
    prices.seedPricing("m", { ...base, bands: [band] } as PriceCard);
    expect(await prices.getPricing("m")).toBeNull();
  });
});

describe("implied cards", () => {
  const kosha = new FakeKosha();
  kosha.cards["gpt-5"] = card(2, 8);

  test("scale today's card so the sealed mix costs exactly what was sealed", async () => {
    const day = sealed([
      { ...rec("codex", "gpt-5", M, 0), outputTokens: M, cost: 15 }, // $10 at today's card
    ]);
    const p = await impliedPrices(day, kosha);
    expect(p["gpt-5"]?.card.inputPerMillion).toBeCloseTo(3, 10);
    expect(p["gpt-5"]?.card.outputPerMillion).toBeCloseTo(12, 10);
    const b = day.models["gpt-5"];
    expect(costFromCard("gpt-5", p["gpt-5"]!.card, b.inputTokens, b.outputTokens)).toBeCloseTo(
      15,
      10
    );
  });

  test("none for a model sealed at $0", async () => {
    const day = sealed([rec("codex", "gpt-5", M, 0, 0)]);
    expect(await impliedPrices(day, kosha)).toEqual({});
  });

  test("a flat card at the day's average rate for a model unpriced today", async () => {
    const day = sealed([
      { ...rec("codex", "mystery", M, 0), outputTokens: M, cacheReadTokens: 2 * M, cost: 4 },
    ]);
    const p = await impliedPrices(day, kosha);
    expect(p.mystery).toMatchObject({ source: "implied" });
    expect(p.mystery?.card.inputPerMillion).toBeCloseTo(1, 10); // $4 over 4M tokens
    expect(p.mystery?.card.outputPerMillion).toBeCloseTo(1, 10);
    const b = day.models.mystery;
    expect(
      costFromCard("mystery", p.mystery!.card, b.inputTokens, b.outputTokens, b.cacheReadTokens)
    ).toBeCloseTo(4, 10);
  });
});

describe("attaching cards", () => {
  test("kept cards win, today's fill the rest, unpriced models get none", async () => {
    const kosha = new FakeKosha();
    kosha.cards.a = card(9);
    kosha.cards.b = card(1);
    const day = sealed([
      rec("codex", "a", M, 2, 0),
      rec("codex", "b", M, 1, 1),
      rec("codex", "c", M, 0, 2),
    ]);
    await attachDayPrices(day, kosha, { a: { card: card(2), source: "kosha-exact" } });
    expect(day.prices?.a?.card.inputPerMillion).toBe(2);
    expect(day.prices?.b?.card.inputPerMillion).toBe(1);
    expect(day.prices?.c).toBeUndefined();
  });

  test("only billing rates are stored", async () => {
    const kosha = new FakeKosha();
    kosha.cards.a = { ...card(2), batchInputPerMillion: 1 } as PriceCard;
    const day = sealed([rec("codex", "a", M, 2)]);
    await attachDayPrices(day, kosha);
    expect(Object.keys(day.prices?.a?.card ?? {}).sort()).toEqual([
      "inputPerMillion",
      "outputPerMillion",
    ]);
  });

  test("the midnight seal keeps cards only for models the day used", () => {
    const home = mkdtempSync(join(tmpdir(), "tokmeter-seal-"));
    try {
      const acc = new DailyAccumulator(DAY_KEY);
      acc.fold(rec("codex", "gpt-5", M, 2));
      const day = sealRolledOverDay(home, acc, "2026-06-14", {
        "gpt-5": { card: card(2), source: "kosha-exact" },
        unused: { card: card(7), source: "kosha-exact" },
      });
      expect(Object.keys(day?.prices ?? {})).toEqual(["gpt-5"]);
      expect(readDayFile(home, DAY_KEY)?.prices?.["gpt-5"]?.card.inputPerMillion).toBe(2);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("costFromCard is calculateCost's arithmetic", () => {
  test("same result for a Claude mix with 1h cache writes, cache reads and reasoning", async () => {
    const ps = new PricingService(mkdtempSync(join(tmpdir(), "tokmeter-pricing-")));
    const c: PriceCard = {
      inputPerMillion: 3,
      outputPerMillion: 15,
      cacheReadPerMillion: 0.3,
      cacheWritePerMillion: 3.75,
    };
    ps.seedPricing("claude-sonnet-test", c);
    const args = [1000, 2000, 30_000, 4000, 500, 2500] as const;
    expect(await ps.calculateCost("claude-sonnet-test", ...args)).toBe(
      costFromCard("claude-sonnet-test", c, ...args)
    );
  });
});

describe("time-of-day rates", () => {
  const card: PriceCard = {
    inputPerMillion: 0.3,
    outputPerMillion: 1.2,
    cacheReadPerMillion: 0.006,
    schedule: {
      offPeak: { inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.003 },
      peakWindows: [
        { days: [1, 2, 3, 4, 5], startHourUtc: 1, endHourUtc: 4 },
        { days: [1, 2, 3, 4, 5], startHourUtc: 6, endHourUtc: 10 },
      ],
      source: "https://example.test",
    },
  };
  const at = (iso: string) => ratesAt(card, Date.parse(iso)).inputPerMillion;

  test("charges peak rates only inside a window on a weekday", () => {
    expect(at("2026-11-03T09:59:59Z")).toBe(0.3); // Tuesday
    expect(at("2026-11-03T10:00:00Z")).toBe(0.15); // the end hour is exclusive
    expect(at("2026-11-03T05:00:00Z")).toBe(0.15); // between the windows
    expect(at("2026-11-07T08:00:00Z")).toBe(0.15); // Saturday
  });

  test("keeps the card's rates for a cost with no moment", () => {
    expect(ratesAt(card).inputPerMillion).toBe(0.3);
  });

  test("bills writes priced as input at the request's time, including on sealed days", async () => {
    const ps = new PricingService();
    ps.seedPricing("timed", {
      ...card,
      cacheWriteBilling: "as-input",
      cacheWritePerMillion: card.inputPerMillion,
      bands: [{ aboveInputTokens: 200_000, inputPerMillion: 0.6, outputPerMillion: 2.4 }],
    });
    const noon = Date.parse("2026-11-03T12:00:00Z");
    const stored = (await priceCardsFor(["timed"], ps)).timed.card;
    for (const writes of [100_000, 200_000]) {
      const expected = writes === 100_000 ? 0.03 : 0.18;
      const row = {
        ...rec("codex", "timed", 100_000, 0),
        timestamp: noon,
        cacheWriteTokens: writes,
      };
      expect(await ps.calculateCost("timed", 100_000, 0, 0, writes, 0, 0, noon)).toBeCloseTo(
        expected,
        10
      );
      priceWithCard(row, stored);
      expect(row.cost).toBeCloseTo(expected, 10);
    }
    expect(await ps.calculateCost("timed", 100_000, 0, 0, 100_000)).toBeCloseTo(0.06, 10);
  });

  test("a real PricingService bills by the time it's given", async () => {
    const ps = new PricingService();
    (ps as unknown as { seedPricing(m: string, c: PriceCard): void }).seedPricing("timed", card);
    const noon = Date.parse("2026-11-03T12:00:00Z");
    const morning = Date.parse("2026-11-03T08:00:00Z");
    expect(await ps.calculateCost("timed", 1e6, 0, 0, 0, 0, 0, noon)).toBeCloseTo(0.15);
    expect(await ps.calculateCost("timed", 1e6, 0, 0, 0, 0, 0, morning)).toBeCloseTo(0.3);
  });

  test("bills a stored card by the record's own time", () => {
    const r = {
      model: "deepseek-flash",
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      timestamp: Date.parse("2026-11-03T12:00:00Z"),
      cost: 0,
    } as TokenRecord;
    priceWithCard(r, card);
    expect(r.cost).toBeCloseTo(0.15);
  });

  test("keeps the schedule on a stored card but not on an implied one", async () => {
    const source = {
      getPricingWithSource: async () => ({ pricing: card, source: { tier: "kosha" } }),
    } as unknown as CardSource;
    const stored = await priceCardsFor(["deepseek-flash"], source);
    expect(stored["deepseek-flash"].card.schedule).toEqual(card.schedule);

    const day = {
      models: {
        "deepseek-flash": {
          cost: 0.2,
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
        },
      },
    } as unknown as DailyAggregate;
    const implied = await impliedPrices(day, source);
    expect(implied["deepseek-flash"].card.schedule).toBeUndefined();
    expect(implied["deepseek-flash"].card.inputPerMillion).toBeCloseTo(0.2);
  });
});
