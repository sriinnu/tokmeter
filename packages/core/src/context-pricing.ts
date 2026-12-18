import type { ModelPricing } from "@sriinnu/kosha-discovery";
import { effectiveBands } from "@sriinnu/kosha-discovery/pricing-resolve";

type RequestRates = Pick<ModelPricing, "bands" | "cacheWrites" | "cacheWriteBilling" | "schedule">;

export function isValidRate(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && Number.isFinite(value * 1_000_000);
}

export function roundRate(rate: number): number {
  return Math.round(rate * 1_000_000) / 1_000_000;
}

function writes(tiers: RequestRates["cacheWrites"]): RequestRates["cacheWrites"] | null {
  if (tiers === undefined) return undefined;
  if (!Array.isArray(tiers)) return null;
  const out = [];
  for (const tier of tiers) {
    if (
      !tier ||
      !Number.isSafeInteger(tier.ttlSeconds) ||
      tier.ttlSeconds <= 0 ||
      !isValidRate(tier.perMillion)
    )
      return null;
    out.push({ ttlSeconds: tier.ttlSeconds, perMillion: roundRate(tier.perMillion) });
  }
  return out.length ? out : undefined;
}

function scheduledRates(
  schedule: NonNullable<ModelPricing["schedule"]>
): ModelPricing["schedule"] | null {
  if (
    !schedule ||
    typeof schedule !== "object" ||
    !Array.isArray(schedule.peakWindows) ||
    !schedule.offPeak ||
    typeof schedule.offPeak !== "object"
  ) {
    return null;
  }
  const peakWindows = [];
  for (const w of schedule.peakWindows) {
    if (
      !w ||
      typeof w !== "object" ||
      !Array.isArray(w.days) ||
      !w.days.every((d) => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6) ||
      typeof w.startHourUtc !== "number" ||
      !Number.isFinite(w.startHourUtc) ||
      typeof w.endHourUtc !== "number" ||
      !Number.isFinite(w.endHourUtc)
    ) {
      return null;
    }
    peakWindows.push({
      days: [...w.days],
      startHourUtc: w.startHourUtc,
      endHourUtc: w.endHourUtc,
    });
  }
  const op = schedule.offPeak as Record<string, unknown>;
  if (
    !isValidRate(op.inputPerMillion) ||
    !isValidRate(op.outputPerMillion) ||
    (op.cacheReadPerMillion !== undefined && !isValidRate(op.cacheReadPerMillion))
  ) {
    return null;
  }
  const offPeak: NonNullable<ModelPricing["schedule"]>["offPeak"] = {
    inputPerMillion: roundRate(op.inputPerMillion),
    outputPerMillion: roundRate(op.outputPerMillion),
    ...(op.cacheReadPerMillion !== undefined
      ? { cacheReadPerMillion: roundRate(op.cacheReadPerMillion) }
      : {}),
  };
  return {
    source: schedule.source ?? "",
    peakWindows,
    offPeak,
  };
}

/** Validate catalog and saved prices before using a tier or time window to bill a request. */
export function contextPricing(card: ModelPricing): RequestRates | null {
  if (card.bands !== undefined && !Array.isArray(card.bands)) return null;
  const cacheWrites = writes(card.cacheWrites);
  if (cacheWrites === null) return null;
  const out: RequestRates = cacheWrites ? { cacheWrites } : {};
  if (card.schedule !== undefined) {
    const schedule = scheduledRates(card.schedule);
    if (!schedule) return null;
    out.schedule = schedule;
  }
  if (card.cacheWriteBilling !== undefined) {
    if (card.cacheWriteBilling !== "premium" && card.cacheWriteBilling !== "as-input") return null;
    out.cacheWriteBilling = card.cacheWriteBilling;
  }
  for (const band of effectiveBands(card)) {
    if (
      !band ||
      !Number.isSafeInteger(band.aboveInputTokens) ||
      band.aboveInputTokens < 0 ||
      (band.inclusive !== undefined && typeof band.inclusive !== "boolean") ||
      !isValidRate(band.inputPerMillion) ||
      !isValidRate(band.outputPerMillion) ||
      (band.cacheReadPerMillion !== undefined && !isValidRate(band.cacheReadPerMillion)) ||
      (band.cacheWritePerMillion !== undefined && !isValidRate(band.cacheWritePerMillion))
    )
      return null;
    const bandWrites = writes(band.cacheWrites);
    if (bandWrites === null) return null;
    out.bands ??= [];
    out.bands.push({
      aboveInputTokens: band.aboveInputTokens,
      ...(band.inclusive !== undefined ? { inclusive: band.inclusive } : {}),
      inputPerMillion: roundRate(band.inputPerMillion),
      outputPerMillion: roundRate(band.outputPerMillion),
      ...(band.cacheReadPerMillion !== undefined
        ? { cacheReadPerMillion: roundRate(band.cacheReadPerMillion) }
        : {}),
      ...(band.cacheWritePerMillion !== undefined
        ? { cacheWritePerMillion: roundRate(band.cacheWritePerMillion) }
        : {}),
      ...(bandWrites ? { cacheWrites: bandWrites } : {}),
    });
  }
  return out;
}
