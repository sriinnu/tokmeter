/**
 * Custom source parser tests.
 *
 * Pins the canonical usage-line contract: a config-registered directory of
 * `.jsonl` files, one JSON object per API response, snake_case or camelCase,
 * tagged with the source's custom-eligible provider id.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CustomSource, DEFAULT_CONFIG, saveConfig } from "../config-service.js";
import { PricingService } from "../pricing.js";
import { enrichCosts, resetCalculatedCosts } from "../pricing-enrichment.js";
import { CustomSourceParser } from "./custom-source.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "custom-source-test-"));
});

afterEach(() => {
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

function registerSource(source: CustomSource): void {
  saveConfig({ ...DEFAULT_CONFIG, customSources: [source], modifiedBy: "user" }, tmpDir);
}

function seedLines(relDir: string, name: string, lines: unknown[]): string {
  const dir = join(tmpDir, relDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), lines.map((l) => JSON.stringify(l)).join("\n"));
  return dir;
}

describe("CustomSourceParser", () => {
  it("deduplicates a proven upstream receipt across routed writers and preserves retries", async () => {
    const first = seedLines(".grok/usage", "a.jsonl", [
      {
        ts: 1_790_000_000_000,
        id: "writer-a",
        model: "gpt-5.4",
        input_tokens: 40,
        upstream_issuer: "OpenAI",
        upstream_account: "private-account",
        upstream_response_id: "private-response",
      },
    ]);
    const second = seedLines(".chitragupta/usage", "b.jsonl", [
      {
        ts: 1_790_000_000_000,
        id: "writer-b",
        model: "gpt-5.4",
        input_tokens: 40,
        output_tokens: 7,
        upstream_issuer: "openai",
        upstream_account: "private-account",
        upstream_response_id: "private-response",
      },
      {
        ts: 1_790_000_000_001,
        id: "writer-retry",
        model: "gpt-5.4",
        input_tokens: 10,
        upstream_issuer: "openai",
        upstream_account: "private-account",
        upstream_response_id: "private-response",
        upstream_attempt_id: "retry-2",
      },
    ]);
    saveConfig(
      {
        ...DEFAULT_CONFIG,
        modifiedBy: "user",
        customSources: [
          { path: first, format: "tokmeter-usage-jsonl", provider: "grok" },
          { path: second, format: "tokmeter-usage-jsonl", provider: "chitragupta" },
        ],
      },
      tmpDir
    );

    const records = await new CustomSourceParser().scan(tmpDir);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ provider: "grok", inputTokens: 40, outputTokens: 7 });
    expect(records[0].upstreamReceiptKey).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(records)).not.toContain("private-account");
    expect(JSON.stringify(records)).not.toContain("private-response");
  });
  it("keeps local responses distinct when upstream account scope is missing or malformed", async () => {
    const path = seedLines(
      ".routed/usage",
      "usage.jsonl",
      [undefined, "", "   ", 99].map((upstream_account, i) => ({
        ts: 1_790_000_000_000,
        id: "local-" + i,
        model: "test",
        input_tokens: 40,
        upstream_issuer: "openai",
        upstream_response_id: "shared",
        upstream_account,
      }))
    );
    registerSource({ path, format: "tokmeter-usage-jsonl", provider: "chitragupta" });
    const records = await new CustomSourceParser().scan(tmpDir);
    expect(records).toHaveLength(4);
    expect(records.every((r) => !r.upstreamReceiptKey)).toBe(true);
  });
  it("reads canonical lines, honours both key styles, dedups on id, and tags the provider", async () => {
    seedLines(".grok/sessions", "s1.jsonl", [
      { role: "user", content: "hi" }, // not a usage line — ignored
      {
        ts: 1_790_000_000_000,
        id: "resp-1",
        model: "grok-code",
        project: "/Users/me/Personal/grok-app",
        input_tokens: 1000,
        output_tokens: 200,
        cache_read_tokens: 300,
      },
      {
        ts: "2026-09-25T16:45:00.000Z",
        id: "resp-2",
        model: "grok-code",
        cwd: "/Users/me/Personal/grok-app",
        inputTokens: 50,
        outputTokens: 10,
      },
      {
        ts: 1_790_000_000_000,
        id: "resp-1", // duplicate response — must collapse
        model: "grok-code",
        input_tokens: 1000,
        output_tokens: 200,
      },
    ]);

    registerSource({
      path: join(tmpDir, ".grok", "sessions"),
      format: "tokmeter-usage-jsonl",
      provider: "grok",
      label: "Grok",
    });

    const records = await new CustomSourceParser().scan(tmpDir);
    expect(records).toHaveLength(2);
    expect(records.every((r) => r.provider === "grok")).toBe(true);

    const r1 = records.find((r) => r.apiCallId === "resp-1")!;
    expect(r1.inputTokens).toBe(1000);
    expect(r1.cacheReadTokens).toBe(300);
    expect(r1.project).toContain("grok-app");

    const r2 = records.find((r) => r.apiCallId === "resp-2")!;
    expect(r2.inputTokens).toBe(50);
    expect(r2.timestamp).toBe(Date.parse("2026-09-25T16:45:00.000Z"));
  });

  it("reads nested usage objects and keeps per-response (router-varied) models under one provider", async () => {
    seedLines(".chitragupta/sessions", "routed.jsonl", [
      { role: "user", content: "hi", ts: 1_790_000_000_000 }, // content line — ignored
      {
        ts: 1_790_000_001_000,
        id: "r-1",
        model: "claude-sonnet-4.6",
        cwd: "/w/app",
        usage: { input_tokens: 1000, output_tokens: 100, cache_read_tokens: 10 },
      },
      {
        ts: 1_790_000_002_000,
        id: "r-2",
        model: "gpt-5.4", // router picked a different model next turn
        cwd: "/w/app",
        usage: { inputTokens: 2000, outputTokens: 200 },
      },
    ]);

    registerSource({
      path: join(tmpDir, ".chitragupta", "sessions"),
      format: "tokmeter-usage-jsonl",
      provider: "chitragupta",
    });

    const records = await new CustomSourceParser().scan(tmpDir);
    expect(records).toHaveLength(2);
    expect(records.every((r) => r.provider === "chitragupta")).toBe(true);
    expect(new Set(records.map((r) => r.model))).toEqual(new Set(["claude-sonnet-4.6", "gpt-5.4"]));
    const r1 = records.find((r) => r.apiCallId === "r-1")!;
    expect(r1.inputTokens).toBe(1000);
    expect(r1.cacheReadTokens).toBe(10);
    const r2 = records.find((r) => r.apiCallId === "r-2")!;
    expect(r2.inputTokens).toBe(2000);
  });

  it("falls back to the 'custom' provider for an unknown provider id and skips disabled sources", async () => {
    seedLines(".grok/logs", "g.jsonl", [
      { ts: 1_790_000_000_000, id: "g1", model: "grok-code", input_tokens: 5, output_tokens: 5 },
    ]);
    seedLines(".other/logs", "o.jsonl", [
      { ts: 1_790_000_000_000, id: "o1", model: "mystery", input_tokens: 9, output_tokens: 9 },
    ]);

    saveConfig(
      {
        ...DEFAULT_CONFIG,
        modifiedBy: "user",
        customSources: [
          {
            path: join(tmpDir, ".grok", "logs"),
            format: "tokmeter-usage-jsonl",
            provider: "not-a-real-id",
          },
          {
            path: join(tmpDir, ".other", "logs"),
            format: "tokmeter-usage-jsonl",
            provider: "custom",
            enabled: false,
          },
        ],
      },
      tmpDir
    );

    const records = await new CustomSourceParser().scan(tmpDir);
    expect(records).toHaveLength(1);
    expect(records[0].provider).toBe("custom"); // unknown id → custom
    expect(records[0].model).toBe("grok-code");
  });

  it("reports a locally served response as $0, but not an Ollama cloud model or a hosted vendor", async () => {
    const line = (id: string, model: string, provider: string) => ({
      ts: 1_790_000_000_000,
      id,
      model,
      provider,
      cost: null,
      input_tokens: 100,
      output_tokens: 10,
    });
    const dir = seedLines(".custom/usage", "u.jsonl", [
      line("local", "llama3.2:3b", "ollama"),
      line("cloud", "gpt-oss:120b-cloud", "ollama"),
      line("hosted", "deepseek-v4-pro", "deepseek"),
    ]);
    registerSource({ path: dir, format: "tokmeter-usage-jsonl", provider: "custom" });

    const records = await new CustomSourceParser().scan(tmpDir);
    const costOf = (id: string) => records.find((r) => r.apiCallId === id)?.usage?.cost;

    expect(records.every((r) => r.provider === "custom")).toBe(true); // vendor never replaces the agent
    expect(costOf("local")).toBe("direct");
    expect(costOf("cloud")).not.toBe("direct");
    expect(costOf("hosted")).not.toBe("direct");
  });

  it("reads Chitragupta's usage lines under their own provider label", async () => {
    // The two lines Chitragupta wrote on 2026-10-18, verbatim: ISO timestamps,
    // routed vendor in `provider`, cost null when the provider reported none.
    const dir = seedLines(".chitragupta/usage", "2026-10-18.jsonl", [
      {
        id: "b921e947-b08a-49ac-aa8a-64224b36e842",
        ts: "2026-10-18T14:22:33.806Z",
        model: "llama3.2:3b",
        provider: "ollama",
        project: "/Users/x/AUriva/chitragupta",
        input_tokens: 32,
        output_tokens: 2,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        reasoning_tokens: 0,
        cost: null,
      },
      {
        id: "1630d994-41f3-4f7e-9321-05e2e9f7090c",
        ts: "2026-10-18T14:22:34.683Z",
        model: "deepseek-v4-flash",
        provider: "deepseek",
        project: "/Users/x/AUriva/chitragupta",
        input_tokens: 37,
        output_tokens: 11,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        reasoning_tokens: 0,
        cost: null,
      },
    ]);
    registerSource({ path: dir, format: "tokmeter-usage-jsonl", provider: "chitragupta" });
    const records = await new CustomSourceParser().scan(tmpDir);
    expect(records.map((r) => [r.provider, r.model, r.inputTokens, r.outputTokens])).toEqual([
      ["chitragupta", "llama3.2:3b", 32, 2],
      ["chitragupta", "deepseek-v4-flash", 37, 11],
    ]);
    expect(records[0].timestamp).toBe(Date.parse("2026-10-18T14:22:33.806Z"));
    // Local Ollama is a known $0; DeepSeek's null cost is left for pricing.
    expect(records[0].usage?.cost).toBe("direct");
    expect(records[1].usage?.cost).not.toBe("direct");
  });

  it("marks positive line.cost as direct and preserves it across re-enrichment", async () => {
    const dir = seedLines(".custom-cost/usage", "direct.jsonl", [
      {
        ts: 1_790_000_000_000,
        id: "direct-1",
        model: "claude-opus-4-6",
        input_tokens: 100,
        output_tokens: 50,
        cost: 0.42,
      },
    ]);
    registerSource({ path: dir, format: "tokmeter-usage-jsonl", provider: "custom" });
    const records = await new CustomSourceParser().scan(tmpDir);
    expect(records).toHaveLength(1);
    expect(records[0].cost).toBe(0.42);
    expect(records[0].usage?.cost).toBe("direct");

    const pricing = new PricingService();
    pricing.seedPricing("claude-opus-4-6", { inputPerMillion: 99, outputPerMillion: 99 });
    resetCalculatedCosts(records);
    await enrichCosts(records, pricing, "today", []);
    expect(records[0].cost).toBe(0.42);
    expect(records[0].usage?.cost).toBe("direct");
  });

  it("skips dot-directories like .receipts and extracts Sabha/sub-sub-agent/Ribhu attribution without fabricating main as subagent", async () => {
    const dir = seedLines(".chitragupta/usage", "2026-12-21.jsonl", [
      {
        ts: 1_790_000_000_000,
        id: "sabha-1",
        model: "claude-sonnet-4-6",
        input_tokens: 100,
        output_tokens: 20,
        agent_id: "chair",
        agent_role: "chair",
        sabha_id: "sabha-42",
      },
      {
        ts: 1_790_000_001_000,
        id: "sabha-2",
        model: "claude-sonnet-4-6",
        input_tokens: 50,
        output_tokens: 10,
        agent_id: "critic",
        parent_agent_id: "chair",
        agent_role: "critic",
        agent_group: "sabha-42",
      },
      {
        ts: 1_790_000_002_000,
        id: "sabha-3",
        model: "claude-sonnet-4-6",
        input_tokens: 25,
        output_tokens: 5,
        agent_id: "sub-critic",
        parent_agent_id: "critic",
        sabhaId: "sabha-42",
      },
    ]);
    // Duplicate receipt inside dot-directory must be skipped.
    seedLines(".chitragupta/usage/.receipts/abc", "record.json", [
      {
        ts: 1_790_000_000_000,
        id: "sabha-1-dup",
        model: "claude-sonnet-4-6",
        input_tokens: 999,
        output_tokens: 999,
      },
    ]);
    const laneDir = seedLines(".custom/usage", "s1.jsonl", [
      {
        ts: 1_790_000_003_000,
        id: "lane-main",
        model: "gpt-5",
        input_tokens: 10,
        output_tokens: 5,
        agent: "main",
        session: "session-r1",
      },
      {
        ts: 1_790_000_004_000,
        id: "lane-huddle",
        model: "gpt-5",
        input_tokens: 12,
        output_tokens: 6,
        agent: "huddle",
        session: "session-r1",
      },
      {
        ts: 1_790_000_005_000,
        id: "lane-sub",
        model: "gpt-5",
        input_tokens: 14,
        output_tokens: 7,
        agent: "subagent",
        session: "session-r1",
      },
    ]);
    const legacyRibhuDir = seedLines(".ribhu/legacy", "skip.jsonl", [
      {
        ts: 1_790_000_006_000,
        id: "should-skip",
        model: "gpt-5",
        input_tokens: 99,
        output_tokens: 9,
      },
    ]);
    saveConfig(
      {
        ...DEFAULT_CONFIG,
        modifiedBy: "user",
        customSources: [
          { path: dir, format: "tokmeter-usage-jsonl", provider: "chitragupta" },
          { path: laneDir, format: "tokmeter-usage-jsonl", provider: "custom" },
          { path: legacyRibhuDir, format: "tokmeter-usage-jsonl", provider: "ribhu" },
        ],
      },
      tmpDir
    );

    const records = await new CustomSourceParser().scan(tmpDir);
    const byId = new Map(records.map((r) => [r.apiCallId, r]));
    expect(byId.has("sabha-1-dup")).toBe(false);
    expect(byId.has("should-skip")).toBe(false);
    expect(byId.get("sabha-1")).toMatchObject({
      agentId: "chair",
      agentRole: "chair",
      agentGroup: "sabha-42",
    });
    expect(byId.get("sabha-1")?.isSubagent).toBeUndefined();
    expect(byId.get("sabha-2")).toMatchObject({
      isSubagent: true,
      agentId: "critic",
      parentAgentId: "chair",
      agentRole: "critic",
      agentGroup: "sabha-42",
    });
    expect(byId.get("sabha-3")).toMatchObject({
      isSubagent: true,
      agentId: "sub-critic",
      parentAgentId: "critic",
      agentGroup: "sabha-42",
    });
    expect(byId.get("lane-main")?.isSubagent).toBeUndefined();
    expect(byId.get("lane-main")?.agentId).toBe("session-r1");
    expect(byId.get("lane-huddle")?.isSubagent).toBeUndefined();
    expect(byId.get("lane-huddle")?.agentRole).toBe("huddle");
    expect(byId.get("lane-sub")).toMatchObject({
      isSubagent: true,
      agentId: "session-r1:subagent",
      parentAgentId: "session-r1",
      agentRole: "subagent",
    });
  });
});
