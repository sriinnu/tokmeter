import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { TokmeterData, TokmeterTimeOfDay } from "../hooks/useTokmeterData.js";
import type { SummaryState } from "../lib/data-context.js";
import { TimeOfDayStrip } from "../pages/dashboard/TimeOfDayStrip.js";
import { DataGate } from "./DataGate.js";
import { ProjectModelMix } from "./ProjectModelMix.js";
import { SummaryStatusBanner } from "./SummaryStatusBanner.js";

const mockUseSummaryData = vi.fn<() => SummaryState>();

vi.mock("../lib/data-context.js", () => ({
  useSummaryData: () => mockUseSummaryData(),
}));

function sampleData(): TokmeterData {
  return {
    records: [],
    projects: [],
    models: [],
    daily: [],
    stats: {
      totalTokens: 1000,
      totalCost: 2.5,
      inputTokens: 800,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalRecords: 1,
      projects: 1,
      models: 1,
      providers: 1,
      activeDays: 1,
      longestStreak: 1,
      firstUsed: 1,
      lastUsed: 2,
    },
    meta: {
      stableThrough: "2026-11-24",
      historySource: "snapshot",
      todayState: "live",
      lastScanAt: 1_764_000_000_000,
      warnings: [],
    },
  };
}

describe("Web UI components", () => {
  it("DataGate renders loading, error with Retry, empty, and loaded states", () => {
    mockUseSummaryData.mockReturnValue({
      data: null,
      loading: true,
      error: null,
      warning: null,
      lastLoadedAt: null,
      source: null,
      refreshing: false,
      retry: vi.fn(),
    });
    expect(renderToStaticMarkup(<DataGate>{() => <p>ok</p>}</DataGate>)).toContain("aria-busy");

    mockUseSummaryData.mockReturnValue({
      data: null,
      loading: false,
      error: "daemon offline",
      warning: null,
      lastLoadedAt: null,
      source: null,
      refreshing: false,
      retry: vi.fn(),
    });
    const errHtml = renderToStaticMarkup(<DataGate>{() => <p>ok</p>}</DataGate>);
    expect(errHtml).toContain("Usage data unavailable");
    expect(errHtml).toContain("daemon offline");
    expect(errHtml).toContain("Retry");

    mockUseSummaryData.mockReturnValue({
      data: null,
      loading: false,
      error: null,
      warning: null,
      lastLoadedAt: null,
      source: null,
      refreshing: false,
      retry: vi.fn(),
    });
    expect(renderToStaticMarkup(<DataGate>{() => <p>ok</p>}</DataGate>)).toContain(
      "No usage data yet"
    );

    mockUseSummaryData.mockReturnValue({
      data: sampleData(),
      loading: false,
      error: null,
      warning: null,
      lastLoadedAt: 1_764_000_000_000,
      source: "live-api",
      refreshing: false,
      retry: vi.fn(),
    });
    expect(
      renderToStaticMarkup(
        <DataGate>{(d) => <span>Cost ${d.stats.totalCost.toFixed(2)}</span>}</DataGate>
      )
    ).toContain("Cost $2.50");
  });

  it("SummaryStatusBanner renders healthy, degraded, and unpriced model banners", () => {
    const healthyHtml = renderToStaticMarkup(
      <SummaryStatusBanner
        meta={sampleData().meta}
        warning={null}
        lastLoadedAt={1_764_000_000_000}
        summarySource="live-api"
        daemonStatus="connected"
      />
    );
    expect(healthyHtml).toContain("History sealed through");
    expect(healthyHtml).not.toContain("warning");
    expect(healthyHtml).not.toContain("Syncing history…");

    const syncingHtml = renderToStaticMarkup(
      <SummaryStatusBanner
        meta={sampleData().meta}
        warning={null}
        lastLoadedAt={1_764_000_000_000}
        summarySource="live-api"
        daemonStatus="connected"
        refreshing
      />
    );
    expect(syncingHtml).toContain("Syncing history…");
    expect(syncingHtml).not.toMatch(/<details[^>]*\sopen(?:=""|\s|>)/);

    const unpricedHtml = renderToStaticMarkup(
      <SummaryStatusBanner
        meta={{
          ...sampleData().meta,
          unpricedModels: ["local-llama", "custom-model"],
          unpricedRecords: 7,
        }}
        warning={null}
        lastLoadedAt={1_764_000_000_000}
        summarySource="live-api"
        daemonStatus="connected"
      />
    );
    expect(unpricedHtml).toContain("2 unpriced models");
    expect(unpricedHtml).toContain("local-llama, custom-model");

    const degradedHtml = renderToStaticMarkup(
      <SummaryStatusBanner
        meta={{
          ...sampleData().meta,
          todayState: "degraded",
          warnings: [{ scope: "provider", provider: "codex", message: "corrupt tail skipped" }],
        }}
        warning="stale cache refresh"
        lastLoadedAt={1_764_000_000_000}
        summarySource="cached-api"
        daemonStatus="connecting"
      />
    );
    expect(degradedHtml).toContain("2 warnings");
    expect(degradedHtml).toContain("corrupt tail skipped");
    expect(degradedHtml).toContain("stale cache refresh");
  });

  it("TimeOfDayStrip handles missing, insufficient, and ok profiles", () => {
    expect(renderToStaticMarkup(<TimeOfDayStrip profile={undefined} />)).toContain(
      "Not in this summary"
    );

    const insufficient: TokmeterTimeOfDay = {
      status: "insufficient",
      windowDays: 30,
      minDays: 7,
      daysCounted: 3,
      daysSkipped: 0,
      totalCost: 0,
      blocks: [],
      peak: null,
    };
    expect(renderToStaticMarkup(<TimeOfDayStrip profile={insufficient} />)).toContain(
      "Needs 7 days with an hourly cost curve; 3 so far."
    );

    const blocks = Array.from({ length: 8 }, (_, i) => ({
      startHour: i * 3,
      endHour: (i + 1) * 3,
      cost: i === 5 ? 3 : 1,
      share: i === 5 ? 0.3 : 0.1,
    }));
    const ok: TokmeterTimeOfDay = {
      status: "ok",
      windowDays: 30,
      minDays: 7,
      daysCounted: 10,
      daysSkipped: 1,
      totalCost: 10,
      blocks,
      peak: blocks[5],
    };
    const okHtml = renderToStaticMarkup(<TimeOfDayStrip profile={ok} />);
    expect(okHtml).toContain("Busiest 15–18");
    expect(okHtml).toContain("share of est. cost, not tokens");
    expect(okHtml).toContain("10 days");
  });

  it("ProjectModelMix pins activeModel beyond maxPills and uses exact equality", () => {
    const project = {
      totalCost: 100,
      totalTokens: 1000,
      providers: [
        { provider: "openai", totalTokens: 1000, cost: 100, models: [], percentageOfTotal: 100 },
      ],
      models: [
        {
          model: "gpt-5-mini",
          provider: "openai",
          inputTokens: 100,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 100,
          cost: 50,
          percentageOfTotal: 50,
        },
        {
          model: "claude-opus",
          provider: "anthropic",
          inputTokens: 100,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 100,
          cost: 30,
          percentageOfTotal: 30,
        },
        {
          model: "gemini-pro",
          provider: "google",
          inputTokens: 100,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 100,
          cost: 15,
          percentageOfTotal: 15,
        },
        {
          model: "gpt-5",
          provider: "openai",
          inputTokens: 100,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 100,
          cost: 5,
          percentageOfTotal: 5,
        },
      ],
    };

    const html = renderToStaticMarkup(
      <ProjectModelMix project={project} activeModel="gpt-5" maxPills={2} />
    );
    expect(html).toContain("gpt-5");
    expect(html).toContain("+2");
    // gpt-5-mini should be dimmed (opacity-45), not highlighted as a match for gpt-5
    expect(html).toMatch(/opacity-45[^>]*>.*?gpt-5-mini/);
  });
});
