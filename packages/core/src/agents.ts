/**
 * @sriinnu/tokmeter-core — Attested agent/subagent mission attribution aggregator.
 *
 * Pure aggregation over reconciled TokenRecords. Every record maps to at most
 * one AgentAttributionNode, ensuring zero double-counting across root and
 * subagent trees. Subtree rollups (`subtreeTokens`, `subtreeCost`,
 * `subtreeResponses`) are display-only helpers for parent rows and are never
 * re-summed into `payload.totalCost` or `payload.totalTokens`.
 */

import { isValidRecord } from "./aggregates.js";
import { type AliasMap, isProjectHidden, resolveProjectName } from "./alias-service.js";
import { isSameLocalDay } from "./date-utils.js";
import { sanitizeDataLabel } from "./display-safety.js";
import { isUnpricedRecordCandidate } from "./pricing-enrichment.js";
import { reconcileResponseRecords } from "./response-identity.js";
import { computeSubagentShare } from "./subagent-share.js";
import type { TokenRecord } from "./types.js";
import { deriveUsage } from "./usage.js";

export interface AgentAttributionNode {
  /** Unique node key: `${provider}:${agentId || sourceFile || "session"}`. */
  id: string;
  /** Attested ID or session identifier. */
  agentId: string;
  /** Matching node.id of attested parent when present. */
  parentId?: string;
  provider: string;
  project: string;
  /** Attested agentName (only if metadata gave one). */
  name?: string;
  /** Attested agentRole. */
  role?: string;
  /** Attested team/swarm (only if metadata gave one; omitted if none). */
  group?: string;
  isSubagent: boolean;
  /** Sorted distinct models used by this node's own records. */
  models: string[];
  /** Own tokens (disjoint). */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  /** Own cost (disjoint). */
  cost: number;
  /** Count of unique reconciled API response records. */
  responses: number;
  /** 0..1 canonical cacheRead / (input + cacheRead + cacheWrite), 0 if denom = 0. */
  cacheEfficiency: number;
  /** 0..1 canonical uncachedInput / (input + cacheRead + cacheWrite), 0 if denom = 0. */
  cacheMissRate: number;
  /** responses > 0 ? cost / responses : 0. */
  costPerResponse: number;
  firstSeen: number;
  lastSeen: number;
  /** Display-only rollup for parent nodes: own + descendants. */
  subtreeTokens?: number;
  /** Display-only rollup for parent nodes: own + descendants. */
  subtreeCost?: number;
  /** Display-only rollup for parent nodes: own + descendants. */
  subtreeResponses?: number;
}

export interface AgentMissionPayload {
  scope: "today" | "recent";
  computedAt: number;
  /** MUST equal sum of all nodes' OWN `cost` (zero double counting). */
  totalCost: number;
  /** MUST equal sum of all nodes' OWN `totalTokens`. */
  totalTokens: number;
  /** MUST equal sum of all nodes' OWN `responses`. */
  totalResponses: number;
  /** Sum of nodes with isSubagent === true. */
  subagentCost: number;
  /** Canonical subagent share in [0, 1] via computeSubagentShare (cost or token basis). */
  subagentShare: number;
  nodes: AgentAttributionNode[];
}

export interface ComputeAgentMissionOptions {
  now?: number;
  scope?: "today" | "recent";
  aliases?: AliasMap;
}

interface NodeAccumulator {
  id: string;
  agentId: string;
  parentId?: string;
  provider: string;
  project: string;
  name?: string;
  role?: string;
  group?: string;
  hasRoot: boolean;
  hasSubagent: boolean;
  models: Set<string>;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cost: number;
  responses: number;
  firstSeen: number;
  lastSeen: number;
}

function cleanLabel(value: unknown, maxLength = 256): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = sanitizeDataLabel(value, maxLength);
  return cleaned.length > 0 ? cleaned : undefined;
}

function sanitizeNumber(value: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

export function computeAgentMission(
  records: readonly TokenRecord[],
  opts: ComputeAgentMissionOptions = {}
): AgentMissionPayload {
  const now = opts.now ?? Date.now();
  const scope: "today" | "recent" = opts.scope ?? "today";
  const aliases = opts.aliases ?? {};

  // Reconcile valid response duplicates before day/node folding so a response never
  // counts twice across parent and subagent files (root precedence applies) and
  // corrupt records cannot poison maxima or totals.
  const valid = records.filter((r) => isValidRecord(r));
  const reconciled = reconcileResponseRecords(valid);
  const scoped = reconciled.filter(
    (r) =>
      (scope === "today" ? isSameLocalDay(r.timestamp, now) : true) &&
      !isProjectHidden(r.project, aliases)
  );

  const byId = new Map<string, NodeAccumulator>();

  for (const record of scoped) {
    const agentId = cleanLabel(record.agentId) ?? cleanLabel(record.sourceFile, 512) ?? "session";
    const id = `${record.provider}:${agentId}`;
    const rawParent = cleanLabel(record.parentAgentId);
    const parentId =
      rawParent && rawParent !== agentId ? `${record.provider}:${rawParent}` : undefined;
    const resolvedProject = resolveProjectName(record.project, aliases);

    let acc = byId.get(id);
    if (!acc) {
      acc = {
        id,
        agentId,
        ...(parentId ? { parentId } : {}),
        provider: record.provider,
        project: resolvedProject,
        ...(cleanLabel(record.agentName) ? { name: cleanLabel(record.agentName) } : {}),
        ...(cleanLabel(record.agentRole) ? { role: cleanLabel(record.agentRole) } : {}),
        ...(cleanLabel(record.agentGroup) ? { group: cleanLabel(record.agentGroup) } : {}),
        hasRoot: record.isSubagent !== true,
        hasSubagent: record.isSubagent === true,
        models: new Set(),
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        cost: 0,
        responses: 0,
        firstSeen: record.timestamp,
        lastSeen: record.timestamp,
      };
      byId.set(id, acc);
    } else {
      if (record.isSubagent === true) acc.hasSubagent = true;
      else acc.hasRoot = true;
      if (!acc.parentId && parentId) acc.parentId = parentId;
      if (!acc.name) {
        const name = cleanLabel(record.agentName);
        if (name) acc.name = name;
      }
      if (!acc.role) {
        const role = cleanLabel(record.agentRole);
        if (role) acc.role = role;
      }
      if (!acc.group) {
        const group = cleanLabel(record.agentGroup);
        if (group) acc.group = group;
      }
      if (acc.project === record.provider && resolvedProject !== record.provider) {
        acc.project = resolvedProject;
      }
    }

    const inputTokens = sanitizeNumber(record.inputTokens);
    const outputTokens = sanitizeNumber(record.outputTokens);
    const cacheReadTokens = sanitizeNumber(record.cacheReadTokens);
    const cacheWriteTokens = sanitizeNumber(record.cacheWriteTokens);
    const reasoningTokens = sanitizeNumber(record.reasoningTokens);
    const cost = sanitizeNumber(record.cost);
    const derived = deriveUsage({
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
    });

    acc.models.add(record.model);
    acc.inputTokens += inputTokens;
    acc.outputTokens += outputTokens;
    acc.cacheReadTokens += cacheReadTokens;
    acc.cacheWriteTokens += cacheWriteTokens;
    acc.reasoningTokens += reasoningTokens;
    acc.totalTokens += derived.ledgerTotalTokens;
    acc.cost += cost;
    acc.responses += 1;
    if (record.timestamp < acc.firstSeen) acc.firstSeen = record.timestamp;
    if (record.timestamp > acc.lastSeen) acc.lastSeen = record.timestamp;
  }

  const nodes: AgentAttributionNode[] = [];
  const nodeById = new Map<string, AgentAttributionNode>();

  for (const acc of byId.values()) {
    const derived = deriveUsage({
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      cacheReadTokens: acc.cacheReadTokens,
      cacheWriteTokens: acc.cacheWriteTokens,
      reasoningTokens: acc.reasoningTokens,
    });
    const cacheEfficiency = derived.cacheHitRate;
    const cacheMissRate = derived.cacheMissRate;
    const costPerResponse = acc.responses > 0 ? acc.cost / acc.responses : 0;
    const node: AgentAttributionNode = {
      id: acc.id,
      agentId: acc.agentId,
      ...(acc.parentId ? { parentId: acc.parentId } : {}),
      provider: acc.provider,
      project: acc.project,
      ...(acc.name !== undefined ? { name: acc.name } : {}),
      ...(acc.role !== undefined ? { role: acc.role } : {}),
      ...(acc.group !== undefined ? { group: acc.group } : {}),
      isSubagent: acc.hasRoot ? false : acc.hasSubagent,
      models: [...acc.models].sort(),
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      cacheReadTokens: acc.cacheReadTokens,
      cacheWriteTokens: acc.cacheWriteTokens,
      reasoningTokens: acc.reasoningTokens,
      totalTokens: acc.totalTokens,
      cost: acc.cost,
      responses: acc.responses,
      cacheEfficiency,
      cacheMissRate,
      costPerResponse,
      firstSeen: acc.firstSeen,
      lastSeen: acc.lastSeen,
    };
    nodes.push(node);
    nodeById.set(node.id, node);
  }

  // Build parent -> children map only for parents present in this scope so
  // subtree rollups reflect observed descendants, while orphan subagents keep
  // their attested `parentId` intact for top-level "parent outside window" display.
  const childrenByParent = new Map<string, AgentAttributionNode[]>();
  for (const node of nodes) {
    if (!node.parentId || !nodeById.has(node.parentId)) continue;
    const list = childrenByParent.get(node.parentId);
    if (list) list.push(node);
    else childrenByParent.set(node.parentId, [node]);
  }

  for (const node of nodes) {
    const children = childrenByParent.get(node.id);
    if (!children || children.length === 0) continue;
    let subtreeTokens = 0;
    let subtreeCost = 0;
    let subtreeResponses = 0;
    const visited = new Set<string>();
    const stack: AgentAttributionNode[] = [node];
    while (stack.length > 0) {
      const curr = stack.pop()!;
      if (visited.has(curr.id)) continue;
      visited.add(curr.id);
      subtreeTokens += curr.totalTokens;
      subtreeCost += curr.cost;
      subtreeResponses += curr.responses;
      const kids = childrenByParent.get(curr.id);
      if (kids) {
        for (const kid of kids) {
          if (!visited.has(kid.id)) stack.push(kid);
        }
      }
    }
    node.subtreeTokens = subtreeTokens;
    node.subtreeCost = subtreeCost;
    node.subtreeResponses = subtreeResponses;
  }

  nodes.sort((a, b) => {
    if (b.cost !== a.cost) return b.cost - a.cost;
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    if (b.lastSeen !== a.lastSeen) return b.lastSeen - a.lastSeen;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  let totalCost = 0;
  let totalTokens = 0;
  let totalResponses = 0;
  let subagentCost = 0;
  let subagentTokens = 0;
  let subagentRecords = 0;
  let hasUnpricedBillable = false;
  for (const r of scoped) {
    if (!hasUnpricedBillable && isUnpricedRecordCandidate(r) && r.usage?.cost !== "calculated") {
      hasUnpricedBillable = true;
    }
  }
  for (const node of nodes) {
    totalCost += node.cost;
    totalTokens += node.totalTokens;
    totalResponses += node.responses;
    if (node.isSubagent) {
      subagentCost += node.cost;
      subagentTokens += node.totalTokens;
      subagentRecords += node.responses;
    }
  }
  const subagentShare =
    computeSubagentShare({
      totalCost,
      totalTokens,
      subagentCost,
      subagentTokens,
      subagentRecords,
      hasUnpricedBillable,
    })?.share ?? 0;

  return {
    scope,
    computedAt: now,
    totalCost,
    totalTokens,
    totalResponses,
    subagentCost,
    subagentShare,
    nodes,
  };
}
