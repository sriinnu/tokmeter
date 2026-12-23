/**
 * Ribhu coding harness parser tests.
 *
 * Covers zero-config auto-discovery of `~/.ribhu/usage`, deduplication across
 * `providerPaths.ribhu` and legacy `customSources`, `cost_basis` and
 * `input_reported`/`output_reported` provenance, role attribution, dotdir
 * skipping, mtime filtering, and cross-writer `upstreamReceiptKey` dedup with
 * Chitragupta.
 */

import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, saveConfig } from "../config-service.js";
import { PricingService } from "../pricing.js";
import { enrichCosts, resetCalculatedCosts } from "../pricing-enrichment.js";
import { scanRawRecords } from "../scan-pipeline.js";
import { CustomSourceParser } from "./custom-source.js";
import { RibhuParser } from "./ribhu.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "ribhu-parser-test-"));
});

afterEach(() => {
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

function seedLines(relDir: string, name: string, lines: unknown[]): string {
  const dir = join(tmpDir, relDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  return dir;
}

describe("RibhuParser", () => {
  it("auto-discovers ~/.ribhu/usage with zero config and parses direct reasoning provenance", async () => {
    seedLines(".ribhu/usage", "1795000000000-42.jsonl", [
      { role: "user", content: "ignored", ts: 1_795_000_000_000 },
      {
        ts: 1_795_000_000_000,
        id: "ribhu-1",
        model: "deepseek-v4-pro",
        provider: "deepseek",
        project: "/Users/me/Personal/ribhu",
        input_tokens: 1200,
        output_tokens: 80,
        reasoning_tokens: 12,
        cache_read_tokens: 4096,
        cache_write_tokens: 100,
      },
      {
        ts: "2026-10-18T14:22:33.806Z",
        id: "ribhu-2",
        model: "claude-opus-4-6",
        cwd: "/Users/me/Personal/tokmeter",
        usage: { inputTokens: 50, outputTokens: 10 },
      },
    ]);
    // Duplicate inside dot-directory must be ignored.
    seedLines(".ribhu/usage/.receipts/abc", "record.json", [
      {
        ts: 1_795_000_000_000,
        id: "ribhu-dup",
        model: "deepseek-v4-pro",
        input_tokens: 9999,
        output_tokens: 9999,
      },
    ]);

    const records = await new RibhuParser().scan(tmpDir);
    expect(records).toHaveLength(2);
    expect(records.every((r) => r.provider === "ribhu")).toBe(true);
    expect(records.find((r) => r.apiCallId === "ribhu-dup")).toBeUndefined();

    const r1 = records.find((r) => r.apiCallId === "ribhu-1");
    expect(r1).toMatchObject({
      provider: "ribhu",
      model: "deepseek-v4-pro",
      inputTokens: 1200,
      outputTokens: 80,
      reasoningTokens: 12,
      cacheReadTokens: 4096,
      cacheWriteTokens: 100,
    });
    expect(r1?.usage?.reasoningTokens).toBe("direct");
    expect(r1?.project).toContain("ribhu");

    const r2 = records.find((r) => r.apiCallId === "ribhu-2");
    expect(r2?.timestamp).toBe(Date.parse("2026-10-18T14:22:33.806Z"));
    expect(r2?.inputTokens).toBe(50);
  });

  it("deduplicates overlapping default, providerPaths.ribhu, and legacy customSources roots even without ids", async () => {
    const usageDir = seedLines(".ribhu/usage", "noid.jsonl", [
      {
        ts: 1_795_000_000_000,
        model: "claude-sonnet-4-6",
        input_tokens: 100,
        output_tokens: 20,
      },
    ]);
    saveConfig(
      {
        ...DEFAULT_CONFIG,
        modifiedBy: "user",
        providerPaths: { ribhu: [usageDir, "~/.ribhu/usage"] },
        customSources: [
          { path: "~/.ribhu/usage", format: "tokmeter-usage-jsonl", provider: "ribhu" },
        ],
      },
      tmpDir
    );

    const parser = new RibhuParser();
    expect(parser.sessionRoots(tmpDir)).toHaveLength(1);
    const viaParser = await parser.scan(tmpDir);
    expect(viaParser).toHaveLength(1);

    // CustomSourceParser skips legacy ribhu entries so full scans never double-count.
    const viaCustom = await new CustomSourceParser().scan(tmpDir);
    expect(viaCustom).toHaveLength(0);

    const viaPipeline = await scanRawRecords(
      { homeDir: tmpDir, pricing: new PricingService(), skipPricing: true },
      undefined,
      "history",
      []
    );
    expect(viaPipeline.filter((r) => r.provider === "ribhu")).toHaveLength(1);
  });

  it("honors cost_basis and input_reported/output_reported provenance across cost-only and catalog lines", async () => {
    seedLines(".ribhu/usage", "basis.jsonl", [
      {
        ts: 1_795_000_000_000,
        id: "local-no-charge",
        model: "custom-local-model",
        provider: "unlisted-local-backend",
        cost: null,
        cost_basis: "local_no_provider_charge",
        input_reported: false,
        output_reported: false,
      },
      {
        ts: 1_795_000_001_000,
        id: "provider-zero",
        model: "claude-sonnet-4-6",
        cost: 0,
        cost_basis: "provider_reported",
        input_reported: false,
        output_reported: false,
      },
      {
        ts: 1_795_000_002_000,
        id: "catalog-positive",
        model: "claude-opus-4-6",
        input_tokens: 100,
        output_tokens: 20,
        cost: 0.42,
        cost_basis: "catalog_estimate",
        input_reported: true,
        output_reported: true,
      },
      {
        ts: 1_795_000_003_000,
        id: "local-ollama",
        model: "llama3.2:3b",
        provider: "ollama",
        cost: null,
        input_tokens: 100,
        output_tokens: 10,
      },
      {
        ts: 1_795_000_004_000,
        id: "cloud-ollama",
        model: "gpt-oss:120b-cloud",
        provider: "ollama",
        cost: null,
        input_tokens: 100,
        output_tokens: 10,
      },
    ]);

    const records = await new RibhuParser().scan(tmpDir);
    const byId = new Map(records.map((r) => [r.apiCallId, r]));

    const localNoCharge = byId.get("local-no-charge");
    expect(localNoCharge).toBeDefined();
    expect(localNoCharge?.cost).toBe(0);
    expect(localNoCharge?.usage?.cost).toBe("direct");
    expect(localNoCharge?.usage?.inputTokens).toBe("not_exposed");
    expect(localNoCharge?.usage?.outputTokens).toBe("not_exposed");

    const providerZero = byId.get("provider-zero");
    expect(providerZero).toBeDefined();
    expect(providerZero?.cost).toBe(0);
    expect(providerZero?.usage?.cost).toBe("direct");
    expect(providerZero?.usage?.inputTokens).toBe("not_exposed");
    expect(providerZero?.usage?.outputTokens).toBe("not_exposed");

    const catalogPositive = byId.get("catalog-positive");
    expect(catalogPositive?.cost).toBe(0.42);
    expect(catalogPositive?.usage?.cost).toBe("direct");
    expect(catalogPositive?.usage?.inputTokens).toBe("direct");
    expect(catalogPositive?.usage?.outputTokens).toBe("direct");

    expect(byId.get("local-ollama")?.usage?.cost).toBe("direct");
    expect(byId.get("cloud-ollama")?.usage?.cost).not.toBe("direct");

    const pricing = new PricingService();
    pricing.seedPricing("claude-opus-4-6", { inputPerMillion: 99, outputPerMillion: 99 });
    pricing.seedPricing("claude-sonnet-4-6", { inputPerMillion: 99, outputPerMillion: 99 });
    resetCalculatedCosts(records);
    await enrichCosts(records, pricing, "today", []);
    expect(byId.get("provider-zero")?.cost).toBe(0);
    expect(byId.get("catalog-positive")?.cost).toBe(0.42);
  });

  it("extracts Ribhu agent roles without flagging non-subagent lanes and honors modifiedSinceMs", async () => {
    const tOld = Date.parse("2026-10-01T00:00:00.000Z");
    const tNew = Date.parse("2026-10-20T00:00:00.000Z");
    const dir = seedLines(".ribhu/usage", "old.jsonl", [
      { ts: tOld, id: "old-1", model: "m1", input_tokens: 1, output_tokens: 1 },
    ]);
    const oldFile = join(dir, "old.jsonl");
    utimesSync(oldFile, new Date(tOld), new Date(tOld));

    const roles = [
      "main",
      "subagent",
      "supervisor",
      "swarm-planner",
      "huddle",
      "todo",
      "improve",
      "plugin",
    ];
    const newFile = join(dir, "roles.jsonl");
    writeFileSync(
      newFile,
      `${roles
        .map((agent, i) =>
          JSON.stringify({
            ts: tNew + i * 1000,
            id: `role-${agent}`,
            model: "deepseek-v4-pro",
            input_tokens: 10 + i,
            output_tokens: 5,
            agent,
            session: "session-r1",
          })
        )
        .join("\n")}\n`
    );
    utimesSync(newFile, new Date(tNew), new Date(tNew));

    const recent = await new RibhuParser().scan(tmpDir, {
      modifiedSinceMs: Date.parse("2026-10-10T00:00:00.000Z"),
    });
    expect(recent).toHaveLength(roles.length);
    const byId = new Map(recent.map((r) => [r.apiCallId, r]));
    expect(byId.get("role-main")?.isSubagent).toBeUndefined();
    expect(byId.get("role-main")?.agentId).toBe("session-r1");
    expect(byId.get("role-huddle")?.isSubagent).toBeUndefined();
    expect(byId.get("role-huddle")?.agentRole).toBe("huddle");
    expect(byId.get("role-supervisor")?.isSubagent).toBeUndefined();
    expect(byId.get("role-supervisor")?.agentRole).toBe("supervisor");
    expect(byId.get("role-subagent")).toMatchObject({
      isSubagent: true,
      agentId: "session-r1:subagent",
      parentAgentId: "session-r1",
      agentRole: "subagent",
    });
    for (const lane of ["swarm-planner", "todo", "improve", "plugin"]) {
      expect(byId.get(`role-${lane}`)?.isSubagent).toBeUndefined();
      expect(byId.get(`role-${lane}`)?.agentRole).toBe(lane);
    }
  });

  it("deduplicates proven upstream receipts across RibhuParser and CustomSourceParser", async () => {
    seedLines(".ribhu/usage", "a.jsonl", [
      {
        ts: 1_795_000_000_000,
        id: "writer-a",
        model: "gpt-5.4",
        input_tokens: 40,
        upstream_issuer: "OpenAI",
        upstream_account: "private-account",
        upstream_response_id: "private-response",
      },
    ]);
    const chitraDir = seedLines(".chitragupta/usage", "b.jsonl", [
      {
        ts: 1_795_000_000_000,
        id: "writer-b",
        model: "gpt-5.4",
        input_tokens: 40,
        output_tokens: 7,
        upstream_issuer: "openai",
        upstream_account: "private-account",
        upstream_response_id: "private-response",
      },
      {
        ts: 1_795_000_000_001,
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
          { path: chitraDir, format: "tokmeter-usage-jsonl", provider: "chitragupta" },
        ],
      },
      tmpDir
    );

    const records = await scanRawRecords(
      { homeDir: tmpDir, pricing: new PricingService(), skipPricing: true },
      undefined,
      "history",
      []
    );
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ provider: "ribhu", inputTokens: 40, outputTokens: 7 });
    expect(records[0].upstreamReceiptKey).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(records)).not.toContain("private-account");
    expect(JSON.stringify(records)).not.toContain("private-response");
  });
});
