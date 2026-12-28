// Models.swift — Data shapes returned by the Tokmeter daemon HTTP REST API.
//
// These mirror the TypeScript types in @sriinnu/tokmeter-core. Keep them
// in sync whenever the daemon API changes.

import Foundation

// MARK: - View models (UI consumes these)

struct DailyUsage: Identifiable, Equatable {
    // Use the date string as the stable ID — a fresh fetch that returns the
    // same days should reuse the existing SwiftUI rows (prevents Chart + row
    // re-renders on every 30s poll).
    var id: String { date }
    let date: String
    let tokens: Int
    let cost: Double
}

struct ModelUsage: Identifiable, Equatable {
    // Provider-qualified ID: the same model can legitimately appear under two
    // providers in one day (codex + codex-desktop both running gpt-5.6-*).
    // Keying by model name alone collided those rows, so SwiftUI rendered the
    // first provider's cost twice.
    var id: String { "\(provider)::\(model)" }
    let model: String
    let provider: String
    let cost: Double
    let tokens: Int
    /// Per-tier token counts. Optional so legacy wire shapes (CLI offline
    /// fallback, very old daemon builds) don't fail to decode — the UI just
    /// hides the sliver when these are all zero.
    let inputTokens: Int
    let outputTokens: Int
    let cacheReadTokens: Int
    let cacheWriteTokens: Int
    let reasoningTokens: Int
}

// MARK: - Wire types (decoded from daemon JSON)

struct StatsData: Codable, Equatable {
    let totalCost: Double
    let totalTokens: Int
    let activeDays: Int
    let projects: Int
    let longestStreak: Int
}

struct DailyData: Codable {
    let date: String
    let totalTokens: Int
    let cost: Double
    /// Per-tier breakdown from the daemon's daily rows. Optional so older
    /// cached daemon responses that predate these fields still decode.
    let inputTokens: Int?
    let outputTokens: Int?
    let cacheReadTokens: Int?
    let cacheWriteTokens: Int?
    let reasoningTokens: Int?
}

struct ModelData: Codable {
    let model: String
    /// Missing on older/cached daemon responses that predate this field —
    /// falls back to "unknown" in the loader rather than failing to decode.
    let provider: String?
    let cost: Double
    let totalTokens: Int
    let percentageOfTotal: Double
    /// Per-tier breakdown emitted by the daemon's `ModelSummary`. Optional
    /// so older wire shapes still decode — we default to 0 in the loader
    /// when they're missing.
    let inputTokens: Int?
    let outputTokens: Int?
    let cacheReadTokens: Int?
    let cacheWriteTokens: Int?
    let reasoningTokens: Int?
}

/// /api/quick — fast cached response, may be unready (zeros) on cold start.
struct QuickResponse: Codable {
    let ready: Bool
    let stats: StatsData
    /// Worst live context-window fill % across sessions that report one.
    /// Absent when no live session exposes a context window.
    let liveContextFillPct: Double?
    /// Current Claude 5-hour billing-block elapsed %, 0...100. Absent when
    /// there's no active block or the core hasn't warmed up yet.
    let blockElapsedPct: Double?
}

/// /api/ready — health check.
struct ReadyResponse: Codable {
    let ready: Bool
    let warming: Bool
    let apiVersion: Int
}

/// /api/pricing-status — kosha registry mtime in epoch ms (0 if missing).
struct PricingStatus: Codable {
    let registryMtime: Double
}

/// /api/cron-status — daily-cron install + last-run state.
/// `lastRunOk == nil` means we couldn't tell from the log (e.g. first run
/// hasn't happened yet, or the log was rotated).
struct CronStatus: Codable, Equatable {
    let installed: Bool
    let lastRunMtime: Double
    let lastRunOk: Bool?
    let lastRunTail: String
}

/// /api/health — surfaces silent $0 pricing leaks. Any non-empty
/// `unpricedModels` means today-records billed at $0 because no pricing tier
/// resolved them — the bar should flip to an amber state so the user notices.
struct HealthStatus: Codable, Equatable {
    let unpricedModels: [String]
    let unpricedRecords: Int
    var unpricedModelsTotal: Int? = nil
    var unpricedModelsTruncated: Bool? = nil
}

/// /api/anomalies — kosha-detected pricing rate movements >25% in the last
/// 24h. Surfaces "rate moved unexpectedly" — the failure mode the unpriced
/// detector can't catch (kosha returned a wrong number, not null).
struct PricingAnomaly: Codable, Equatable, Identifiable {
    let ts: Double
    let key: String
    let field: String
    let side: String
    let previous: Double
    let current: Double
    let deltaPct: Double

    var id: String { "\(key)|\(field)|\(side)|\(ts)" }
}

struct AnomaliesResponse: Codable, Equatable {
    let anomalies: [PricingAnomaly]
    let total: Int
    let cappedAt: Int
}

// ─── Antigravity live status ────────────────────────────────────────────
// Mirrors AntigravitySnapshot / AntigravityCreditsUsedToday in
// packages/core/src/antigravity-live.ts. Account-level live state
// (current model list + remaining credits), not a historical per-session
// ledger — see that file's header comment for the full rationale.

struct AntigravityModelQuota: Codable, Equatable, Identifiable {
    let label: String
    let resetTime: String?
    let remainingFraction: Double?
    var id: String { label }
}

struct AntigravitySnapshotWire: Codable, Equatable {
    let timestamp: Double
    let availablePromptCredits: Int
    let availableFlowCredits: Int
    let models: [AntigravityModelQuota]
}

struct AntigravityCreditsUsedTodayWire: Codable, Equatable {
    let promptCreditsUsed: Int
    let flowCreditsUsed: Int
    let sinceSnapshotAt: Double
}

/// GET /api/antigravity-live — cache-only read, never triggers a fetch.
struct AntigravityLiveResponse: Codable, Equatable {
    let latestSnapshot: AntigravitySnapshotWire?
    let creditsUsedToday: AntigravityCreditsUsedTodayWire?
}

/// POST /api/antigravity-live/fetch — the one-shot manual fetch.
struct AntigravityLiveFetchResponse: Codable {
    let ok: Bool
    let snapshot: AntigravitySnapshotWire?
    let error: String?
}

/// /api/sessions — per-project session aggregate.
/// Mirrors the TS ProjectSummary type from @sriinnu/tokmeter-core.
struct ProjectData: Codable, Equatable, Identifiable {
    let project: String
    let totalCost: Double
    let totalTokens: Int
    let activeDays: Int
    let lastUsed: Double?
    /// Subset of project totals driven by subagent turns (`isSubagent: true`).
    var subagentTokens: Int? = nil
    var subagentCost: Double? = nil
    var subagentRecords: Int? = nil
    /// Who worked on it, and on what. Absent from older daemons.
    var providers: [ProjectAgent]? = nil
    var models: [ProjectAgentModel]? = nil

    var id: String { project }

    /// Share of project spend (or tokens when unpriced/mixed) attributed to subagents, 0…1.
    var subagentShare: Double? {
        guard (subagentRecords ?? 0) > 0 || (subagentTokens ?? 0) > 0 else { return nil }
        let hasUnpricedModel = (models ?? []).contains {
            $0.cost <= 0 && $0.totalTokens > 0 && !Fmt.isFreeModel($0.model)
        }
        if !hasUnpricedModel, totalCost > 0.0001, let subCost = subagentCost, subCost > 0 {
            return min(1, max(0, subCost / totalCost))
        }
        if totalTokens > 0, let subTok = subagentTokens, subTok > 0 {
            return min(1, max(0, Double(subTok) / Double(totalTokens)))
        }
        if totalCost > 0.0001, let subCost = subagentCost, subCost > 0 {
            return min(1, max(0, subCost / totalCost))
        }
        return nil
    }

    /// Compact inline subagent badge when subagents contributed >= 1% (e.g. "94% subagents").
    var subagentSummaryLabel: String? {
        guard let share = subagentShare else { return nil }
        let pct = Int((share * 100).rounded())
        guard pct >= 1 else { return nil }
        return "\(pct)% subagents"
    }

    /// Hover tooltip detailing subagent share, cost (when priced), tokens, and turn count.
    var subagentTooltip: String? {
        guard let share = subagentShare else { return nil }
        let pct = Int((share * 100).rounded())
        var parts: [String] = []
        if let cost = subagentCost, cost > 0 {
            parts.append(Fmt.money(cost))
        }
        if let tok = subagentTokens, tok > 0 {
            parts.append("\(Fmt.number(tok)) tokens")
        }
        if let recs = subagentRecords, recs > 0 {
            parts.append(Fmt.count(recs, "turn"))
        }
        if parts.isEmpty { return "Subagents: \(pct)%" }
        return "Subagents: \(pct)% (\(parts.joined(separator: " · ")))"
    }

    /// Agents that did something in this project, costliest first.
    var agents: [ProjectAgent] {
        (providers ?? [])
            .filter { $0.cost > 0 || $0.totalTokens > 0 }
            .sorted { ($0.cost, $0.totalTokens) > ($1.cost, $1.totalTokens) }
    }

    /// Models per agent, costliest first. The same model under two agents stays
    /// two rows, because the two can bill differently.
    var agentModels: [ProjectAgentModel] {
        (models ?? [])
            .filter { !Fmt.isEmptySynthetic(model: $0.model, tokens: $0.totalTokens, cost: $0.cost) }
            .filter { $0.cost > 0 || $0.totalTokens > 0 }
            .sorted { ($0.cost, $0.totalTokens) > ($1.cost, $1.totalTokens) }
    }

    /// Deduplicated models across all agents inside this project, ordered by cost
    /// then tokens. Lets a single multi-model harness (e.g. Antigravity running
    /// Claude, GPT, and Gemini on the same codebase) show its model mix inline.
    var uniqueModels: [ProjectModelSummary] {
        var order: [String] = []
        var byName: [String: (raw: String, tokens: Int, cost: Double, providers: [String])] = [:]
        for row in agentModels {
            let short = Fmt.rowModelName(row.model)
            if var cur = byName[short] {
                cur.tokens += row.totalTokens
                cur.cost += row.cost
                if !cur.providers.contains(row.provider) {
                    cur.providers.append(row.provider)
                }
                byName[short] = cur
            } else {
                order.append(short)
                byName[short] = (row.model, row.totalTokens, row.cost, [row.provider])
            }
        }
        return order.compactMap { short in
            guard let cur = byName[short] else { return nil }
            return ProjectModelSummary(
                model: short,
                rawModel: cur.raw,
                totalTokens: cur.tokens,
                cost: cur.cost,
                providers: cur.providers
            )
        }
        .sorted { ($0.cost, $0.totalTokens, $1.model) > ($1.cost, $1.totalTokens, $0.model) }
    }

    /// Compact inline model summary ("gpt-astra, gpt-oss, gemini-carbon +1").
    var topModelsInlineSummary: String? {
        let items = uniqueModels
        guard !items.isEmpty else { return nil }
        let shown = items.prefix(3).map(\.model)
        let overflow = items.count - shown.count
        return overflow > 0 ? "\(shown.joined(separator: ", ")) +\(overflow)" : shown.joined(separator: ", ")
    }
}

struct ProjectAgent: Codable, Equatable, Identifiable {
    let provider: String
    let totalTokens: Int
    let cost: Double
    var id: String { provider }

    /// Short enough for three agents on one line. An agent with no dollars
    /// still did work, so it shows its tokens rather than $0.00.
    var legendAmount: String {
        cost > 0 ? Fmt.cost(cost) : "\(Fmt.number(totalTokens)) tokens"
    }
}

struct ProjectAgentModel: Codable, Equatable, Identifiable {
    let provider: String
    let model: String
    let totalTokens: Int
    let cost: Double
    var id: String { "\(provider)::\(model)" }
}

struct ProjectModelSummary: Equatable, Identifiable {
    let model: String
    let rawModel: String
    let totalTokens: Int
    let cost: Double
    let providers: [String]
    var id: String { model }

    var legendAmount: String {
        cost > 0 ? Fmt.cost(cost) : "\(Fmt.number(totalTokens)) tok"
    }
}

extension Array where Element == ProjectAgent {
    /// Each agent's share of the bar: by cost, or by tokens when nothing cost anything.
    var shares: [Double] {
        let cost = reduce(0) { $0 + $1.cost }
        if cost > 0 { return map { $0.cost / cost } }
        let tokens = reduce(0) { $0 + $1.totalTokens }
        return tokens > 0 ? map { Double($0.totalTokens) / Double(tokens) } : map { _ in 0 }
    }
}

extension Array where Element == ProjectModelSummary {
    /// Each model's share of the bar: by cost, or by tokens when nothing cost anything.
    var shares: [Double] {
        let cost = reduce(0) { $0 + $1.cost }
        if cost > 0 { return map { $0.cost / cost } }
        let tokens = reduce(0) { $0 + $1.totalTokens }
        return tokens > 0 ? map { Double($0.totalTokens) / Double(tokens) } : map { _ in 0 }
    }
}

/// Full CLI output from `tokmeter --json`.
/// Legacy decode shape — no longer used as a fetch path. The bar reads data
/// only from the daemon over HTTP; when the daemon is offline it auto-starts
/// the singleton instead of spawning a CLI scan. Retained for the wire shape.
struct TokmeterFullJSON: Codable {
    let stats: StatsData
    let daily: [DailyData]
    let models: [ModelData]
    let projects: [ProjectData]
}

// MARK: - Project drilldown (/api/projects/:name)

struct ModelDetail: Codable, Identifiable {
    let model: String
    let provider: String
    let inputTokens: Int
    let outputTokens: Int
    let cacheReadTokens: Int
    let cacheWriteTokens: Int
    let reasoningTokens: Int
    let totalTokens: Int
    let cost: Double
    let percentageOfTotal: Double

    var id: String { "\(provider)/\(model)" }
}

struct ProviderDetail: Codable, Identifiable {
    let provider: String
    let totalTokens: Int
    let cost: Double
    let models: [String]
    let percentageOfTotal: Double

    var id: String { provider }
}

struct DailyDetail: Codable, Identifiable {
    let date: String
    let totalTokens: Int
    let cost: Double
    let records: Int?

    var id: String { date }
}

// MARK: - Statbar signals (/api/statbar-signals)

/// Live "how am I doing right now" signals. Mirror of the TS StatbarSignals
/// type in @sriinnu/tokmeter-core. Every field is recomputed against the
/// current wall clock on each fetch, so the bar can watch numbers move
/// instead of just showing totals.
struct BurnRate: Codable, Equatable {
    let costPerHour: Double
    let tokensPerHour: Double
    let windowMinutes: Int
    let recordsInWindow: Int
}

struct CacheHitToday: Codable, Equatable {
    var hasCacheTelemetry: Bool? = nil
    var measured: Bool {
        let activity = cacheReadTokens + (cacheWriteTokens ?? 0)
        return (hasCacheTelemetry ?? (activity > 0)) && (activity + inputTokens > 0)
    }
    /// 0…1 — legacy read share: cacheRead / (input + cacheRead).
    let rate: Double
    /// 0…1 — cache reads divided by canonical total input today.
    let canonicalRate: Double?
    /// Older denominator: cacheRead / (input + cacheRead). Optional for older daemons.
    let readShare: Double?
    /// 0…1 — fresh input divided by canonical total input.
    let missRate: Double?
    /// 0…1 — uncached input + cache writes divided by canonical total input.
    let freshInputShare: Double?
    /// 0…1 — cache writes divided by canonical total input.
    let cacheWriteShare: Double?
    let cacheReadTokens: Int
    let cacheWriteTokens: Int?
    let inputTokens: Int
    let freshInputTokens: Int?
    let totalInputTokens: Int?
}

struct ContextPressure: Codable, Equatable {
    let status: String
    let dragShare: Double
    let dragTokens: Int
    let currentInputTokens: Int
    let baselineInputTokens: Int
    let turnCount: Int
    let sessionAgeMinutes: Int
    let source: String
    let provider: String?
    let model: String?
    let project: String?
    let provenance: String
    let reason: String
}

struct ProjectContextToday: Codable, Equatable, Identifiable {
    let project: String
    let cacheHitRate: Double
    let missRate: Double
    let freshInputShare: Double
    let cacheWriteShare: Double
    let cacheReadTokens: Int
    let cacheWriteTokens: Int
    let inputTokens: Int
    let freshInputTokens: Int
    let totalInputTokens: Int
    let contextStatus: String
    let dragShare: Double
    let dragTokens: Int
    let turnCount: Int
    let lastUsed: Double

    var id: String { project }
}

struct PaceSignal: Codable, Equatable {
    /// today.cost / typicalCostAtThisHour. nil when we have no baseline.
    let multiple: Double?
    let typicalCostByNow: Double
    let actualCostByNow: Double
    let daysOfHistory: Int
}

struct CompactionToday: Codable, Equatable {
    let cost: Double
    let tokens: Int
    /// Compaction cost / total today cost, 0…1.
    let share: Double
    let events: Int
}

/// Today's subagent share — Claude Code's Task tool spawns subagents that
/// write to a separate JSONL. Surfacing this share tells the user how much
/// of their cost is going to nested agent work vs. main-session turns.
struct SubagentToday: Codable, Equatable {
    let cost: Double
    var tokens: Int? = nil
    let records: Int
    let share: Double
    var shareBasis: String? = nil

    /// Consistent tooltip text across popover line, ribbon chip, and skin meters —
    /// omits "$0.00" when unpriced and skips "0 tokens".
    var tooltipText: String {
        var parts: [String] = []
        if cost > 0 {
            parts.append(Fmt.money(cost))
        } else if (tokens ?? 0) > 0 {
            parts.append("unpriced")
        }
        if let tokens, tokens > 0 {
            parts.append("\(Fmt.number(tokens)) tokens")
        }
        let metric = parts.isEmpty ? "activity" : parts.joined(separator: " · ")
        return "Subagent turns today: \(metric) across \(Fmt.count(records, "turn"))."
    }
}

struct ReasoningToday: Codable, Equatable {
    /// Reasoning output tokens today (subset of outputTokens for OpenAI-style
    /// providers — Codex, GPT-5.x-codex, etc.). 0 for providers that don't
    /// report reasoning separately.
    let tokens: Int
    /// Total output tokens today — denominator for share.
    let outputTokens: Int
    /// reasoningTokens / outputTokens, 0…1.
    let share: Double
    /// Records with reasoningTokens > 0 today — UI hides the chip when zero.
    let records: Int
}

struct LiveSession: Codable, Equatable {
    let provider: String
    let model: String
    let project: String
    let ageSeconds: Int
    let lastRecordCost: Double
}

/// Today's tool-call cost breakdown. Only Claude Code populates the upstream
/// `toolCalls` field today, so this card is currently a Claude-only signal —
/// the daemon still emits it (empty) for other-provider-only days so the
/// schema stays stable.
struct ToolCallEntry: Codable, Equatable, Identifiable {
    /// Tool name as Claude Code wrote it ("Bash", "Read", "Edit", …).
    let tool: String
    /// USD attributed to this tool today.
    let cost: Double
    /// cost / totalCost — UI uses this for bar widths. 0…1.
    let share: Double
    /// Times this tool was invoked today.
    let calls: Int

    var id: String { tool }
}

struct ToolCallsToday: Codable, Equatable {
    let byTool: [ToolCallEntry]
    let totalCost: Double
    let callCount: Int
    let turnsWithTools: Int
}

/// Claude Pro/Max 5-hour billing window. Anthropic bills Pro/Max subscriptions
/// in 5h buckets — hitting the cap inside a window forces a wait, which is a
/// real failure mode. Surfaces the current block's cost + time remaining so
/// the user can pace before getting kicked out. Other providers don't have
/// this billing model so the daemon emits null for them.
struct BillingWindow: Codable, Equatable {
    let blockNumber: Int
    /// epoch ms — when the current block started.
    let blockStart: Double
    /// epoch ms — when the current block ends.
    let blockEnd: Double
    /// Seconds until blockEnd. Always > 0 when this struct is non-null.
    let remainingSec: Int
    /// (now - blockStart) / 5h × 100, clamped to 0..100.
    let elapsedPct: Double
    /// USD spent in the current block.
    let cost: Double
    /// Total tokens (all kinds) in the current block.
    let tokens: Int
    /// Records in the current block — UI uses this to count turns/messages.
    let records: Int
}

/// /api/cross-tool — projects today's token shape against the user's top
/// lifetime models. "If all of today's tokens had run on model X instead,
/// you'd have spent $Y."
struct CrossToolProjection: Codable, Equatable, Identifiable {
    let model: String
    let provider: String
    let projectedCost: Double
    var id: String { "\(provider)::\(model)" }
}

struct CrossToolTokens: Codable, Equatable {
    let input: Int
    let output: Int
    let cacheRead: Int
    let cacheWrite: Int
    let reasoning: Int
}

struct CrossToolComparison: Codable, Equatable {
    let todayActualCost: Double
    let todayTokens: CrossToolTokens
    let projections: [CrossToolProjection]
}

struct CostBasis: Codable, Equatable {
    let estimatedCost: Double
    let reportedCost: Double
    let unclassifiedCost: Double
    let estimatedRecords: Int
    let reportedRecords: Int
    let unavailableRecords: Int
}

struct StatbarSignals: Codable, Equatable {
    var costBasisToday: CostBasis? = nil
    var modelCostBasisToday: [String: CostBasis]? = nil
    let burnRate: BurnRate
    let cacheHitToday: CacheHitToday
    let contextPressure: ContextPressure?
    let projectContextToday: [ProjectContextToday]?
    let pace: PaceSignal
    let compactionToday: CompactionToday
    let subagentToday: SubagentToday
    let reasoningToday: ReasoningToday
    let toolCallsToday: ToolCallsToday
    let billingWindow: BillingWindow?
    let liveSession: LiveSession?
    /// Busiest 3-hour block over the last 30 sealed days (share of cost).
    /// Optional: older daemons don't send it, and the line hides.
    var timeOfDay: TimeOfDayProfile? = nil
}

struct ProjectDetailData: Codable {
    let project: String
    let totalTokens: Int
    let totalCost: Double
    let inputTokens: Int
    let outputTokens: Int
    let cacheReadTokens: Int
    let cacheWriteTokens: Int
    let reasoningTokens: Int
    var subagentTokens: Int? = nil
    var subagentCost: Double? = nil
    var subagentRecords: Int? = nil
    let models: [ModelDetail]
    let providers: [ProviderDetail]
    let dailyBreakdown: [DailyDetail]
    let activeDays: Int
    let firstUsed: Double
    let lastUsed: Double

    var subagentShare: Double? {
        guard (subagentRecords ?? 0) > 0 || (subagentTokens ?? 0) > 0 else { return nil }
        if totalCost > 0.0001, let subCost = subagentCost, subCost > 0 {
            return min(1, max(0, subCost / totalCost))
        }
        if totalTokens > 0, let subTok = subagentTokens, subTok > 0 {
            return min(1, max(0, Double(subTok) / Double(totalTokens)))
        }
        return nil
    }
}

/// /api/daily response paired with daemon freshness headers.
struct DailyFetchResult {
    let days: [DailyData]
    let computedAt: Double?
    let refreshing: Bool
    let refreshFailed: Bool
}

/// Attested agent / subagent attribution node from `/api/agents` or `BarSnapshotResponse.agents`.
/// Every record maps to at most one node (zero double-counting); `subtree*` fields are display-only rollups.
struct AgentAttributionNode: Codable, Equatable, Identifiable {
    let id: String
    let agentId: String
    let parentId: String?
    let provider: String
    let project: String
    let name: String?
    let role: String?
    let group: String?
    let isSubagent: Bool
    let models: [String]
    let inputTokens: Int
    let outputTokens: Int
    let cacheReadTokens: Int
    let cacheWriteTokens: Int
    let reasoningTokens: Int
    let totalTokens: Int
    let cost: Double
    let responses: Int
    let cacheEfficiency: Double
    let cacheMissRate: Double
    let costPerResponse: Double
    let firstSeen: Double
    let lastSeen: Double
    let subtreeTokens: Int?
    let subtreeCost: Double?
    let subtreeResponses: Int?
}

/// Attested agent attribution mission payload (`GET /api/agents`).
struct AgentMissionPayload: Codable, Equatable {
    let scope: String
    let computedAt: Double
    let totalCost: Double
    let totalTokens: Int
    let totalResponses: Int
    let subagentCost: Double
    let subagentShare: Double
    let nodes: [AgentAttributionNode]
}

struct CatchupProgress: Decodable, Equatable {
    let active: Bool
    let sealed: Int
    let total: Int
    let gapStart: String
    let through: String
}

/// Consolidated Phase-2 payload from GET /api/bar-snapshot (1 round-trip).
struct BarSnapshotResponse: Decodable {
    let daily: [DailyData]?
    let models: [ModelData]?
    let todayModels: [ModelData]?
    let sessions: [ProjectData]?
    let todayProjects: [ProjectData]?
    let pricingStatus: PricingStatus?
    let cronStatus: CronStatus?
    let health: HealthStatus?
    let anomalies: AnomaliesResponse?
    let statbarSignals: StatbarSignals?
    let crossTool: CrossToolComparison?
    let quota: QuotaResponse?
    let antigravityLive: AntigravityLiveResponse?
    let agents: AgentMissionPayload?
    let partialErrors: [String]?
    let refreshing: Bool?
    let computedAt: Double?
    let catchup: CatchupProgress?
}
