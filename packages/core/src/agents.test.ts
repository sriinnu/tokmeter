import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeAgentMission } from "./agents.js";
import { ClaudeCodeParser } from "./parsers/claude-code.js";
import { DeepSeekHarnessParser } from "./parsers/deepseek-harness.js";
import { KimiParser } from "./parsers/kimi.js";
import {
  CACHE_VERSION,
  flushRecordCacheWrites,
  saveRecordCacheAsync,
  setCachedRecords,
} from "./parsers/utils/record-cache.js";
import { mergeResponseMaxima, reconcileResponseRecords } from "./response-identity.js";
import { computeSubagentShare } from "./subagent-share.js";
import { TokmeterCore } from "./tokmeter-core.js";
import type { TokenRecord } from "./types.js";
import { deriveUsage } from "./usage.js";

function makeRecord(overrides: Partial<TokenRecord> = {}): TokenRecord {
  return {
    timestamp: Date.parse("2026-12-22T10:00:00"),
    project: "tokmeter",
    provider: "claude-code",
    model: "claude-sonnet-4-5",
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 300,
    cacheWriteTokens: 100,
    reasoningTokens: 0,
    cost: 0.25,
    ...overrides,
  };
}

describe("computeAgentMission", () => {
  const now = Date.parse("2026-12-22T14:00:00");

  it("attributes root + multi-level subagent tree with zero double-counting", () => {
    const records: TokenRecord[] = [
      makeRecord({
        apiCallId: "msg_root_1",
        agentId: "sess-root",
        model: "claude-opus-4-6",
        inputTokens: 200,
        outputTokens: 100,
        cacheReadTokens: 700,
        cacheWriteTokens: 100,
        cost: 1.5,
      }),
      makeRecord({
        apiCallId: "msg_child_1",
        agentId: "agent-c1",
        parentAgentId: "sess-root",
        agentName: "Scout",
        agentRole: "Explore",
        agentGroup: "alpha-team",
        isSubagent: true,
        model: "claude-sonnet-4-5",
        inputTokens: 100,
        outputTokens: 40,
        cacheReadTokens: 400,
        cacheWriteTokens: 0,
        cost: 0.4,
      }),
      makeRecord({
        apiCallId: "msg_grandchild_1",
        agentId: "agent-gc1",
        parentAgentId: "agent-c1",
        agentRole: "worker",
        isSubagent: true,
        model: "claude-haiku-4-5",
        inputTokens: 50,
        outputTokens: 10,
        cacheReadTokens: 50,
        cacheWriteTokens: 0,
        cost: 0.1,
      }),
    ];

    const mission = computeAgentMission(records, { now, scope: "today" });

    expect(mission.scope).toBe("today");
    expect(mission.computedAt).toBe(now);
    expect(mission.nodes).toHaveLength(3);

    const sumOwnCost = mission.nodes.reduce((s, n) => s + n.cost, 0);
    const sumOwnTokens = mission.nodes.reduce((s, n) => s + n.totalTokens, 0);
    const sumOwnResponses = mission.nodes.reduce((s, n) => s + n.responses, 0);

    expect(mission.totalCost).toBeCloseTo(2.0, 10);
    expect(mission.totalCost).toBeCloseTo(sumOwnCost, 10);
    expect(mission.totalTokens).toBe(1100 + 540 + 110);
    expect(mission.totalTokens).toBe(sumOwnTokens);
    expect(mission.totalResponses).toBe(3);
    expect(mission.totalResponses).toBe(sumOwnResponses);
    expect(mission.subagentCost).toBeCloseTo(0.5, 10);
    expect(mission.subagentShare).toBeCloseTo(0.25, 10);

    const root = mission.nodes.find((n) => n.id === "claude-code:sess-root")!;
    expect(root.isSubagent).toBe(false);
    expect(root.name).toBeUndefined();
    expect(root.group).toBeUndefined();
    expect(root.cost).toBeCloseTo(1.5, 10);
    expect(root.subtreeCost).toBeCloseTo(2.0, 10);
    expect(root.subtreeTokens).toBe(1750);
    expect(root.subtreeResponses).toBe(3);
    expect(root.cacheEfficiency).toBeCloseTo(700 / (200 + 700 + 100), 10);
    expect(root.cacheMissRate).toBeCloseTo(200 / (200 + 700 + 100), 10);
    expect(root.costPerResponse).toBeCloseTo(1.5, 10);

    const child = mission.nodes.find((n) => n.id === "claude-code:agent-c1")!;
    expect(child.parentId).toBe("claude-code:sess-root");
    expect(child.name).toBe("Scout");
    expect(child.role).toBe("Explore");
    expect(child.group).toBe("alpha-team");
    expect(child.subtreeCost).toBeCloseTo(0.5, 10);
    expect(child.subtreeTokens).toBe(650);
    expect(child.subtreeResponses).toBe(2);

    const grandchild = mission.nodes.find((n) => n.id === "claude-code:agent-gc1")!;
    expect(grandchild.parentId).toBe("claude-code:agent-c1");
    expect(grandchild.name).toBeUndefined();
    expect(grandchild.group).toBeUndefined();
    expect(grandchild.subtreeCost).toBeUndefined();
    expect(grandchild.subtreeTokens).toBeUndefined();
    expect(grandchild.subtreeResponses).toBeUndefined();
  });

  it("reconciles duplicate apiCallId with non-subagent root precedence regardless of order", () => {
    const subCopy = makeRecord({
      timestamp: now - 1000,
      apiCallId: "msg_shared",
      agentId: "agent-sub",
      parentAgentId: "sess-main",
      agentName: "ForkedAgent",
      agentRole: "Explore",
      agentGroup: "swarm-1",
      isSubagent: true,
      outputTokens: 50,
      cost: 0.25,
    });
    const rootCopy = makeRecord({
      timestamp: now,
      apiCallId: "msg_shared",
      agentId: "sess-main",
      isSubagent: undefined,
      outputTokens: 120,
      cost: 0.5,
    });

    const reconciled = reconcileResponseRecords([subCopy, rootCopy]);
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]?.isSubagent).toBeUndefined();
    expect(reconciled[0]?.agentId).toBe("sess-main");
    expect(reconciled[0]?.parentAgentId).toBeUndefined();
    expect(reconciled[0]?.agentName).toBeUndefined();
    expect(reconciled[0]?.agentRole).toBeUndefined();
    expect(reconciled[0]?.agentGroup).toBeUndefined();
    expect(reconciled[0]?.outputTokens).toBe(120);

    const mission = computeAgentMission([subCopy, rootCopy], { now });
    expect(mission.nodes).toHaveLength(1);
    expect(mission.nodes[0]?.id).toBe("claude-code:sess-main");
    expect(mission.nodes[0]?.isSubagent).toBe(false);
    expect(mission.subagentCost).toBe(0);
    expect(mission.totalCost).toBeCloseTo(0.5, 10);
  });

  it("handles orphan subagents when parent ran outside scope without fabricating parent cost", () => {
    const yesterday = Date.parse("2026-12-21T23:50:00");
    const today = Date.parse("2026-12-22T00:05:00");
    const records: TokenRecord[] = [
      makeRecord({
        timestamp: yesterday,
        apiCallId: "msg_yesterday",
        agentId: "sess-parent",
        cost: 2.0,
      }),
      makeRecord({
        timestamp: today,
        apiCallId: "msg_today_sub",
        agentId: "agent-orphan",
        parentAgentId: "sess-parent",
        agentRole: "code-reviewer",
        isSubagent: true,
        cost: 0.75,
      }),
    ];

    const todayMission = computeAgentMission(records, { now, scope: "today" });
    expect(todayMission.nodes).toHaveLength(1);
    expect(todayMission.nodes[0]?.id).toBe("claude-code:agent-orphan");
    expect(todayMission.nodes[0]?.parentId).toBe("claude-code:sess-parent");
    expect(todayMission.nodes[0]?.isSubagent).toBe(true);
    expect(todayMission.nodes[0]?.subtreeCost).toBeUndefined();
    expect(todayMission.totalCost).toBeCloseTo(0.75, 10);
    expect(todayMission.subagentCost).toBeCloseTo(0.75, 10);
    expect(todayMission.subagentShare).toBeCloseTo(1, 10);

    const recentMission = computeAgentMission(records, { now, scope: "recent" });
    expect(recentMission.nodes).toHaveLength(2);
    expect(recentMission.totalCost).toBeCloseTo(2.75, 10);
    expect(recentMission.subagentCost).toBeCloseTo(0.75, 10);
    const parent = recentMission.nodes.find((n) => n.id === "claude-code:sess-parent")!;
    expect(parent.subtreeCost).toBeCloseTo(2.75, 10);
  });

  it("handles zero-token denominator and parent cycles safely", () => {
    const records: TokenRecord[] = [
      makeRecord({
        apiCallId: "a",
        agentId: "agent-a",
        parentAgentId: "agent-b",
        isSubagent: true,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cost: 0,
      }),
      makeRecord({
        apiCallId: "b",
        agentId: "agent-b",
        parentAgentId: "agent-a",
        isSubagent: true,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cost: 0.1,
      }),
    ];
    const mission = computeAgentMission(records, { now });
    expect(mission.totalCost).toBeCloseTo(0.1, 10);
    const nodeA = mission.nodes.find((n) => n.agentId === "agent-a")!;
    expect(nodeA.cacheEfficiency).toBe(0);
    expect(nodeA.cacheMissRate).toBe(0);
    expect(nodeA.subtreeCost).toBeCloseTo(0.1, 10);
  });

  it("strips self-loop parentId and handles lollipop cycles without duplicating nodes", () => {
    const records: TokenRecord[] = [
      makeRecord({
        apiCallId: "self",
        agentId: "agent-self",
        parentAgentId: "agent-self",
        isSubagent: true,
        cost: 1.0,
      }),
      makeRecord({ apiCallId: "x", agentId: "x", parentAgentId: "b", isSubagent: true, cost: 5.0 }),
      makeRecord({ apiCallId: "b", agentId: "b", parentAgentId: "c", isSubagent: true, cost: 2.0 }),
      makeRecord({ apiCallId: "c", agentId: "c", parentAgentId: "b", isSubagent: true, cost: 1.0 }),
    ];
    const mission = computeAgentMission(records, { now });
    expect(mission.nodes).toHaveLength(4);
    expect(new Set(mission.nodes.map((n) => n.id)).size).toBe(4);
    expect(mission.totalCost).toBeCloseTo(9.0, 10);
    expect(mission.nodes.find((n) => n.agentId === "agent-self")?.parentId).toBeUndefined();
    expect(mission.nodes.find((n) => n.agentId === "b")?.subtreeCost).toBeCloseTo(8.0, 10);
  });

  it("matches computeSubagentShare for unpriced and mixed priced+unpriced records", () => {
    const unpricedRecords: TokenRecord[] = [
      makeRecord({
        apiCallId: "u-root",
        agentId: "sess-root",
        inputTokens: 100,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cost: 0,
      }),
      makeRecord({
        apiCallId: "u-sub",
        agentId: "agent-sub",
        parentAgentId: "sess-root",
        isSubagent: true,
        inputTokens: 300,
        outputTokens: 300,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cost: 0,
      }),
    ];
    const unpriced = computeAgentMission(unpricedRecords, { now });
    expect(unpriced.subagentShare).toBeCloseTo(
      computeSubagentShare({
        totalCost: 0,
        totalTokens: 800,
        subagentCost: 0,
        subagentTokens: 600,
        subagentRecords: 1,
        hasUnpricedBillable: true,
      })!.share,
      10
    );

    const mixedRecords: TokenRecord[] = [
      makeRecord({
        apiCallId: "m-root",
        agentId: "sess-root",
        inputTokens: 100,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cost: 2.0,
      }),
      makeRecord({
        apiCallId: "m-sub",
        agentId: "agent-sub",
        parentAgentId: "sess-root",
        isSubagent: true,
        inputTokens: 400,
        outputTokens: 400,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cost: 0,
      }),
    ];
    const mixed = computeAgentMission(mixedRecords, { now });
    expect(mixed.subagentShare).toBeCloseTo(
      computeSubagentShare({
        totalCost: 2.0,
        totalTokens: 1000,
        subagentCost: 0,
        subagentTokens: 800,
        subagentRecords: 1,
        hasUnpricedBillable: true,
      })!.share,
      10
    );
  });

  it("matches deriveUsage().cacheMissRate when cacheWriteTokens > 0", () => {
    const rec = makeRecord({
      apiCallId: "cw-1",
      agentId: "sess-cw",
      inputTokens: 150,
      outputTokens: 50,
      cacheReadTokens: 500,
      cacheWriteTokens: 350,
      reasoningTokens: 0,
      cost: 1.0,
    });
    const mission = computeAgentMission([rec], { now });
    const derived = deriveUsage(rec);
    expect(mission.nodes[0]?.cacheEfficiency).toBeCloseTo(derived.cacheHitRate, 10);
    expect(mission.nodes[0]?.cacheMissRate).toBeCloseTo(derived.cacheMissRate, 10);
    expect(mission.nodes[0]?.cacheMissRate).toBeCloseTo(0.15, 10);
  });

  it("excludes invalid records and hidden project aliases cleanly", () => {
    const records: TokenRecord[] = [
      makeRecord({ apiCallId: "ok", agentId: "sess-ok", project: "visible", cost: 1.0 }),
      makeRecord({ apiCallId: "hidden", agentId: "sess-hidden", project: "secret", cost: 5.0 }),
      makeRecord({ apiCallId: "nan", agentId: "sess-nan", inputTokens: Number.NaN, cost: 2.0 }),
      makeRecord({ apiCallId: "neg", agentId: "sess-neg", cost: -1 }),
      makeRecord({ apiCallId: "nomodel", agentId: "sess-nomodel", model: "", cost: 1.0 }),
    ];
    const mission = computeAgentMission(records, {
      now,
      aliases: {
        secret: {
          display: "Secret",
          hidden: true,
          modifiedBy: "user",
          modifiedAt: "2026-12-22T00:00:00.000Z",
        },
      },
    });
    expect(mission.nodes).toHaveLength(1);
    expect(mission.nodes[0]?.id).toBe("claude-code:sess-ok");
    expect(mission.totalCost).toBeCloseTo(1.0, 10);
  });
});

describe("mergeResponseMaxima root precedence & metadata merging", () => {
  it("backfills missing metadata when two records are on the same hierarchy side", () => {
    const a = makeRecord({ apiCallId: "x", agentId: "s1", isSubagent: true, parentAgentId: "p1" });
    const b = makeRecord({
      apiCallId: "x",
      agentId: "s1",
      isSubagent: true,
      agentName: "Scout",
      agentRole: "Explore",
      agentGroup: "team-x",
      outputTokens: 80,
    });
    const merged = mergeResponseMaxima(a, b);
    expect(merged.agentName).toBe("Scout");
    expect(merged.agentRole).toBe("Explore");
    expect(merged.agentGroup).toBe("team-x");
    expect(merged.parentAgentId).toBe("p1");
    expect(merged.outputTokens).toBe(80);
  });
});

describe("TokmeterCore.getAgentMission & cache/worker lifecycle", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tokmeter-agents-core-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("reconciles recentRecords, keeps legacy sealed aggregates valid, and matches raw JSONL", async () => {
    const now = new Date();
    const todayIso = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      10,
      0,
      0
    ).toISOString();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12, 0, 0);
    const yDate = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;

    // Legacy sealed aggregate file without any agent fields
    const aggDir = join(home, ".cache", "tokmeter", "aggregates");
    mkdirSync(aggDir, { recursive: true });
    writeFileSync(
      join(aggDir, `${yDate}.json`),
      JSON.stringify({
        date: yDate,
        cost: 1.25,
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 150,
        recordCount: 1,
        firstUsed: yesterday.getTime(),
        lastUsed: yesterday.getTime(),
        models: {
          "claude-sonnet-4-5": {
            model: "claude-sonnet-4-5",
            providers: ["claude-code"],
            cost: 1.25,
            inputTokens: 100,
            outputTokens: 50,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 150,
            recordCount: 1,
          },
        },
        projects: {
          demo: {
            project: "demo",
            cost: 1.25,
            inputTokens: 100,
            outputTokens: 50,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 150,
            recordCount: 1,
            firstUsed: yesterday.getTime(),
            lastUsed: yesterday.getTime(),
            models: ["claude-sonnet-4-5"],
            modelBuckets: {
              "claude-code claude-sonnet-4-5": {
                model: "claude-sonnet-4-5",
                provider: "claude-code",
                cost: 1.25,
                inputTokens: 100,
                outputTokens: 50,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                reasoningTokens: 0,
                totalTokens: 150,
                recordCount: 1,
              },
            },
          },
        },
        providers: {
          "claude-code": {
            provider: "claude-code",
            cost: 1.25,
            inputTokens: 100,
            outputTokens: 50,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 150,
            recordCount: 1,
            firstUsed: yesterday.getTime(),
            lastUsed: yesterday.getTime(),
          },
        },
      })
    );

    // Claude Code main session + subagent with .meta.json
    const claudeProj = join(home, ".claude", "projects", "-tmp-demo");
    const subDir = join(claudeProj, "sess-main", "subagents");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(
      join(claudeProj, "sess-main.jsonl"),
      `${JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        costUSD: 0.6,
        message: {
          id: "msg_main_1",
          model: "claude-sonnet-4-5",
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            cache_read_input_tokens: 200,
            cache_creation_input_tokens: 0,
          },
          content: [{ type: "text" }],
        },
      })}\n`
    );
    writeFileSync(
      join(subDir, "agent-sub1.meta.json"),
      JSON.stringify({ agentName: "Auditor", agentType: "verifier", teamName: "core-team" })
    );
    writeFileSync(
      join(subDir, "agent-sub1.jsonl"),
      `${[
        // Duplicate of parent msg_main_1 that must fold into root without double counting
        JSON.stringify({
          type: "assistant",
          timestamp: todayIso,
          costUSD: 0.6,
          message: {
            id: "msg_main_1",
            model: "claude-sonnet-4-5",
            usage: {
              input_tokens: 100,
              output_tokens: 20,
              cache_read_input_tokens: 200,
              cache_creation_input_tokens: 0,
            },
            content: [{ type: "text" }],
          },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: todayIso,
          costUSD: 0.4,
          message: {
            id: "msg_sub_1",
            model: "claude-sonnet-4-5",
            usage: {
              input_tokens: 50,
              output_tokens: 10,
              cache_read_input_tokens: 100,
              cache_creation_input_tokens: 0,
            },
            content: [{ type: "text" }],
          },
        }),
      ].join("\n")}\n`
    );

    const core = new TokmeterCore({ homeDir: home, skipPricing: true });
    await core.scan();

    expect(core.getDailyAggregates().some((d) => d.date === yDate)).toBe(true);
    const mission = core.getAgentMission({ now: now.getTime() });
    expect(mission.totalTokens).toBe(320 + 160);
    expect(mission.totalCost).toBeCloseTo(1.0, 10);
    expect(mission.subagentCost).toBeCloseTo(0.4, 10);
    expect(mission.totalResponses).toBe(2);
    expect(mission.nodes).toHaveLength(2);

    const root = mission.nodes.find((n) => n.id === "claude-code:sess-main")!;
    const sub = mission.nodes.find((n) => n.id === "claude-code:agent-sub1")!;
    expect(root.isSubagent).toBe(false);
    expect(root.subtreeCost).toBeCloseTo(1.0, 10);
    expect(sub.parentId).toBe("claude-code:sess-main");
    expect(sub.name).toBe("Auditor");
    expect(sub.role).toBe("verifier");
    expect(sub.group).toBe("core-team");
  });

  it("bumps CACHE_VERSION to 41 and flushes in-flight saveRecordCacheAsync writes", async () => {
    expect(CACHE_VERSION).toBe(41);
    const file = join(home, "sample.jsonl");
    writeFileSync(file, "{}");
    await setCachedRecords(
      file,
      [
        makeRecord({
          agentId: "a1",
          parentAgentId: "p1",
          agentName: "N",
          agentRole: "R",
          agentGroup: "G",
        }),
      ],
      undefined,
      home
    );
    const savePromise = saveRecordCacheAsync(home, { force: true });
    await flushRecordCacheWrites();
    await savePromise;
  });

  it("handles subagent-first Claude ordering, corrupt/array .meta.json, Kimi scanCodeFile, and DeepSeek subagent origin", async () => {
    const claudeProj = join(home, ".claude", "projects", "-tmp-edge");
    const subDir = join(claudeProj, "sess-z", "subagents");
    mkdirSync(subDir, { recursive: true });
    const mainFile = join(claudeProj, "sess-z.jsonl");
    const subFile = join(subDir, "agent-000.jsonl");
    const arraySubFile = join(subDir, "agent-arr.jsonl");

    writeFileSync(join(subDir, "agent-000.meta.json"), '{"agentName":"Broken');
    writeFileSync(join(subDir, "agent-arr.meta.json"), '["not-an-object"]');

    const mkClaudeLine = (id: string, ts: string, out: number) =>
      JSON.stringify({
        type: "assistant",
        timestamp: ts,
        costUSD: 0.25,
        message: {
          id,
          model: "claude-sonnet-4-5",
          usage: {
            input_tokens: 10,
            output_tokens: out,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          content: [{ type: "text" }],
        },
      });
    writeFileSync(
      subFile,
      `${mkClaudeLine("msg_shared", "2026-12-22T09:00:00.000Z", 50)}\n${mkClaudeLine("msg_sub", "2026-12-22T09:01:00.000Z", 20)}\n`
    );
    writeFileSync(arraySubFile, `${mkClaudeLine("msg_arr", "2026-12-22T09:02:00.000Z", 10)}\n`);
    writeFileSync(mainFile, `${mkClaudeLine("msg_shared", "2026-12-22T09:00:05.000Z", 30)}\n`);
    utimesSync(
      mainFile,
      new Date("2026-12-22T09:00:05.000Z"),
      new Date("2026-12-22T09:00:05.000Z")
    );
    utimesSync(subFile, new Date("2026-12-22T09:02:05.000Z"), new Date("2026-12-22T09:02:05.000Z"));
    utimesSync(
      arraySubFile,
      new Date("2026-12-22T09:02:05.000Z"),
      new Date("2026-12-22T09:02:05.000Z")
    );

    const claudeParser = new ClaudeCodeParser();
    const claudeRecords = await claudeParser.scan(home);
    expect(claudeRecords).toHaveLength(3);
    const shared = claudeRecords.find((r) => r.apiCallId === "msg_shared");
    expect(shared?.isSubagent).toBeUndefined();
    expect(shared?.agentId).toBe("sess-z");
    expect(shared?.outputTokens).toBe(50);

    const sub = claudeRecords.find((r) => r.apiCallId === "msg_sub");
    expect(sub?.isSubagent).toBe(true);
    expect(sub?.agentId).toBe("agent-000");
    expect(sub?.parentAgentId).toBe("sess-z");
    expect(sub?.agentName).toBeUndefined();
    expect(sub?.agentGroup).toBeUndefined();

    const inc = await claudeParser.scan(home, {
      modifiedSinceMs: Date.parse("2026-12-22T09:01:30.000Z"),
    });
    expect(inc.find((r) => r.apiCallId === "msg_shared")).toBeUndefined();
    expect(inc).toHaveLength(2);

    // Kimi scanCodeFile vs scanCliFile
    const kimiMain = join(home, ".kimi-code", "sessions", "ws", "k1", "agents", "main");
    const kimiSub = join(home, ".kimi-code", "sessions", "ws", "k1", "agents", "worker");
    const kimiCli = join(home, ".kimi", "sessions", "g1", "c1");
    mkdirSync(kimiMain, { recursive: true });
    mkdirSync(kimiSub, { recursive: true });
    mkdirSync(kimiCli, { recursive: true });
    writeFileSync(
      join(home, ".kimi-code", "sessions", "ws", "k1", "state.json"),
      JSON.stringify({ id: "k1", cwd: "/tmp/kimi" })
    );
    writeFileSync(
      join(kimiMain, "wire.jsonl"),
      `${JSON.stringify({ type: "usage.record", agentId: "main", model: "kimi-code/k3", usageScope: "turn", time: 1766390000000, usage: { inputOther: 100, output: 20 } })}\n`
    );
    writeFileSync(
      join(kimiSub, "wire.jsonl"),
      `${JSON.stringify({ type: "usage.record", agentId: "worker", model: "kimi-code/k3", usageScope: "turn", time: 1766390001000, usage: { inputOther: 50, output: 10 } })}\n`
    );
    writeFileSync(
      join(kimiCli, "wire.jsonl"),
      `${JSON.stringify({ timestamp: 1766390002, message: { type: "StatusUpdate", payload: { token_usage: { input_other: 25, output: 5 } } } })}\n`
    );
    const kimiRecords = await new KimiParser().scan(home);
    const kimiMainRecord = kimiRecords.find((r) => r.agentId === "k1:main");
    const kimiWorkerRecord = kimiRecords.find((r) => r.agentId === "k1:worker");
    expect(kimiMainRecord?.isSubagent).toBe(false);
    expect(kimiMainRecord?.agentRole).toBeUndefined();
    expect(kimiWorkerRecord).toMatchObject({
      isSubagent: true,
      parentAgentId: "k1:main",
    });
    expect(kimiWorkerRecord?.agentRole).toBeUndefined();
    expect(kimiRecords.find((r) => r.project === "kimi")?.agentId).toBeUndefined();

    // DeepSeekHarnessParser
    const dshDir = join(home, ".dsh", "sessions", "--tmp-dsh--", "dsh-1");
    mkdirSync(dshDir, { recursive: true });
    writeFileSync(
      join(dshDir, "session.v1.jsonl"),
      `${[
        JSON.stringify({
          type: "session",
          id: "dsh-1",
          cwd: "/tmp/dsh",
          origin: "subagent",
          time: 1766390000000,
        }),
        JSON.stringify({
          type: "assistant/message",
          seq: 1,
          time: 1766390001000,
          data: {
            usage: { inputTokens: 10, outputTokens: 5 },
            message: { id: "dsh_m1", source: { model: "deepseek-chat" } },
          },
        }),
      ].join("\n")}\n`
    );
    const dshRecords = await new DeepSeekHarnessParser().scan(home);
    expect(dshRecords).toHaveLength(1);
    expect(dshRecords[0]).toMatchObject({
      isSubagent: true,
      agentId: "dsh-1",
    });
    expect(dshRecords[0]?.agentRole).toBeUndefined();
  });
});
