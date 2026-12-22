// AgentBoard.swift — Attested Agent & Subagent Mission Control.
//
// Consumes `AgentMissionPayload` from `/api/bar-snapshot` (or `/api/agents`).
// Every `TokenRecord` maps to at most one `AgentAttributionNode`, so node own
// costs/tokens sum strictly to `payload.totalCost` / `payload.totalTokens` with
// zero double counting. Subtree rollups (`subtreeCost`, `subtreeTokens`) are
// display-only parent cues and are never re-summed.

import SwiftUI

enum AgentSortMode: String, CaseIterable, Identifiable {
    case cost = "Cost"
    case tokens = "Tokens"
    case responses = "Responses"
    case cacheMiss = "Cache Miss %"

    var id: String { rawValue }
}

struct AgentTreeNode: Identifiable, Equatable {
    let node: AgentAttributionNode
    let children: [AgentTreeNode]
    let isOrphanSubagent: Bool

    var id: String { node.id }
    var hasChildren: Bool { !children.isEmpty }
}

struct AgentBoardSummary: Equatable {
    let totalCost: Double
    let totalTokens: Int
    let totalResponses: Int
    let subagentCost: Double
    let subagentShare: Double
    let activeAgentCount: Int
    let overallCacheEfficiency: Double
    let maxNodeCost: Double
    let maxNodeTokens: Int
}

enum AgentBoardModel {
    static func trimmedNonEmpty(_ value: String?) -> String? {
        guard let raw = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return nil }
        return raw
    }

    static func shortAgentId(_ agentId: String) -> String {
        let clean = agentId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard clean.count > 14 else { return clean.isEmpty ? "session" : clean }
        return "\(clean.prefix(8))…\(clean.suffix(4))"
    }

    /// Display label strictly from attested metadata (`name` -> `role` -> short `agentId`).
    static func displayName(for node: AgentAttributionNode) -> String {
        if let name = trimmedNonEmpty(node.name) { return name }
        if let role = trimmedNonEmpty(node.role) { return role }
        return shortAgentId(node.agentId)
    }

    /// Attested role chip text, omitting duplicates of the title or a redundant
    /// `"subagent"` role when the dedicated `Subagent` chip is already shown.
    static func displayRoleBadge(for node: AgentAttributionNode) -> String? {
        guard let role = trimmedNonEmpty(node.role) else { return nil }
        let title = displayName(for: node)
        if role.caseInsensitiveCompare(title) == .orderedSame { return nil }
        if node.isSubagent && role.caseInsensitiveCompare("subagent") == .orderedSame { return nil }
        return role
    }

    /// Attested team/swarm label ONLY when `node.group` is present; never fabricated.
    static func attestedGroup(for node: AgentAttributionNode) -> String? {
        trimmedNonEmpty(node.group)
    }

    static func ownTotals(for nodes: [AgentAttributionNode]) -> (cost: Double, tokens: Int, responses: Int, subagentCost: Double) {
        var cost = 0.0
        var tokens = 0
        var responses = 0
        var subagentCost = 0.0
        for node in nodes {
            cost += node.cost
            tokens += node.totalTokens
            responses += node.responses
            if node.isSubagent {
                subagentCost += node.cost
            }
        }
        return (cost, tokens, responses, subagentCost)
    }

    static func summarize(_ payload: AgentMissionPayload) -> AgentBoardSummary {
        var cacheRead = 0
        var cacheDenom = 0
        var maxCost = 0.0
        var maxTokens = 0

        for node in payload.nodes {
            cacheRead += node.cacheReadTokens
            cacheDenom += node.inputTokens + node.cacheReadTokens + node.cacheWriteTokens
            if node.cost > maxCost { maxCost = node.cost }
            if node.totalTokens > maxTokens { maxTokens = node.totalTokens }
        }

        let efficiency = cacheDenom > 0 ? Double(cacheRead) / Double(cacheDenom) : 0.0
        return AgentBoardSummary(
            totalCost: payload.totalCost,
            totalTokens: payload.totalTokens,
            totalResponses: payload.totalResponses,
            subagentCost: payload.subagentCost,
            subagentShare: payload.subagentShare,
            activeAgentCount: payload.nodes.count,
            overallCacheEfficiency: efficiency,
            maxNodeCost: maxCost,
            maxNodeTokens: maxTokens
        )
    }

    static func compare(_ lhs: AgentAttributionNode, _ rhs: AgentAttributionNode, by sort: AgentSortMode) -> Bool {
        switch sort {
        case .cost:
            if lhs.cost != rhs.cost { return lhs.cost > rhs.cost }
        case .tokens:
            if lhs.totalTokens != rhs.totalTokens { return lhs.totalTokens > rhs.totalTokens }
        case .responses:
            if lhs.responses != rhs.responses { return lhs.responses > rhs.responses }
        case .cacheMiss:
            if lhs.cacheMissRate != rhs.cacheMissRate { return lhs.cacheMissRate > rhs.cacheMissRate }
        }
        if lhs.cost != rhs.cost { return lhs.cost > rhs.cost }
        if lhs.totalTokens != rhs.totalTokens { return lhs.totalTokens > rhs.totalTokens }
        if lhs.responses != rhs.responses { return lhs.responses > rhs.responses }
        return lhs.id < rhs.id
    }

    /// Build a cycle-safe parent -> child tree from attested `parentId` links.
    /// Subagents whose `parentId` is outside the selected window render at top level
    /// with `isOrphanSubagent == true`.
    static func buildTree(from nodes: [AgentAttributionNode], sortBy sort: AgentSortMode = .cost) -> [AgentTreeNode] {
        var uniqueNodes: [AgentAttributionNode] = []
        var byId: [String: AgentAttributionNode] = [:]
        for node in nodes where byId[node.id] == nil {
            byId[node.id] = node
            uniqueNodes.append(node)
        }

        var childrenByParent: [String: [AgentAttributionNode]] = [:]
        var roots: [AgentAttributionNode] = []

        for node in uniqueNodes {
            if let parentId = node.parentId, parentId != node.id, byId[parentId] != nil {
                childrenByParent[parentId, default: []].append(node)
            } else {
                roots.append(node)
            }
        }

        var builtIds = Set<String>()

        func makeSubtree(_ node: AgentAttributionNode, ancestors: Set<String>) -> AgentTreeNode {
            builtIds.insert(node.id)
            let nextAncestors = ancestors.union([node.id])
            let rawChildren = (childrenByParent[node.id] ?? [])
                .filter { !builtIds.contains($0.id) && !nextAncestors.contains($0.id) }
                .sorted { compare($0, $1, by: sort) }
            var childTrees: [AgentTreeNode] = []
            for child in rawChildren where !builtIds.contains(child.id) && !nextAncestors.contains(child.id) {
                childTrees.append(makeSubtree(child, ancestors: nextAncestors))
            }
            let isOrphan = node.isSubagent && node.parentId != nil && byId[node.parentId!] == nil
            return AgentTreeNode(node: node, children: childTrees, isOrphanSubagent: isOrphan)
        }

        var result: [AgentTreeNode] = []
        for root in roots.sorted(by: { compare($0, $1, by: sort) }) where !builtIds.contains(root.id) {
            result.append(makeSubtree(root, ancestors: []))
        }

        // Safety net: promote any unvisited cycle members to top level.
        let remaining = uniqueNodes
            .filter { !builtIds.contains($0.id) }
            .sorted { compare($0, $1, by: sort) }
        for node in remaining where !builtIds.contains(node.id) {
            result.append(makeSubtree(node, ancestors: []))
        }

        return result
    }

    static func allParentIDs(in tree: [AgentTreeNode]) -> Set<String> {
        var ids = Set<String>()
        func walk(_ items: [AgentTreeNode]) {
            for item in items where !item.children.isEmpty {
                ids.insert(item.id)
                walk(item.children)
            }
        }
        walk(tree)
        return ids
    }

    static func shareFraction(for node: AgentAttributionNode, summary: AgentBoardSummary) -> Double {
        if summary.maxNodeCost > 0 {
            return min(1.0, max(0.0, node.cost / summary.maxNodeCost))
        }
        if summary.maxNodeTokens > 0 {
            return min(1.0, max(0.0, Double(node.totalTokens) / Double(summary.maxNodeTokens)))
        }
        return 0
    }
}

struct AgentBoard: View {
    @ObservedObject var loader: TokmeterLoader
    let theme: AppTheme
    var isVisible: Bool = false

    @State private var sortMode: AgentSortMode = .cost
    @State private var scope: String = "today"
    @State private var recentPayload: AgentMissionPayload?
    @State private var collapsedIDs: Set<String> = []

    private var c: ThemeColors { theme.colors }
    private var bg: BackgroundMode { theme.backgroundMode }

    private var currentPayload: AgentMissionPayload {
        if scope == "recent", let recent = loader.recentAgentMission ?? recentPayload {
            return recent
        }
        if let existing = loader.agentMission, scope == "today" || existing.scope == scope {
            return existing
        }
        return AgentMissionPayload(
            scope: scope,
            computedAt: loader.dailyComputedAt ?? Date().timeIntervalSince1970 * 1000,
            totalCost: 0,
            totalTokens: 0,
            totalResponses: 0,
            subagentCost: 0,
            subagentShare: 0,
            nodes: []
        )
    }

    var body: some View {
        let payload = currentPayload
        let summary = AgentBoardModel.summarize(payload)
        let tree = AgentBoardModel.buildTree(from: payload.nodes, sortBy: sortMode)
        let parentIDs = AgentBoardModel.allParentIDs(in: tree)
        let rows = flattenedRows(from: tree)

        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 20) {
                header
                    .cascadeIn(delay: 0.04)

                statusBanner(isEmpty: payload.nodes.isEmpty)
                    .cascadeIn(delay: 0.08)

                kpiRow(summary: summary)
                    .cascadeIn(delay: 0.12)

                missionCard(
                    nodeCount: payload.nodes.count,
                    summary: summary,
                    treeIsEmpty: tree.isEmpty,
                    parentIDs: parentIDs,
                    rows: rows
                )
                    .cascadeIn(delay: 0.18)
            }
            .padding(28)
        }
        .scrollIndicators(.never)
        .onChange(of: scope) { _, newScope in
            if newScope == "recent" {
                Task {
                    if let fetched = await loader.fetchAgentsPayload(scope: "recent") {
                        recentPayload = fetched
                    }
                }
            }
        }
    }

    // MARK: - Per-Theme Page Header

    @ViewBuilder
    private var header: some View {
        let subtitle = "Strictly attested agent & subagent runs. Each API response counts once."
        let dateline = BroadsheetDateline.date() + " · "
            + BroadsheetDateline.edition(daysRecorded: loader.stats?.activeDays ?? 0)

        if theme == .deck || theme == .rams {
            MachineHeader(
                theme: theme,
                title: "Agents",
                subtitle: subtitle,
                dateline: dateline,
                isVisible: isVisible,
                liveSession: loader.liveSession,
                burnRate: loader.statbarSignals?.burnRate,
                billingWindow: loader.statbarSignals?.billingWindow
            )
        } else if theme.skin != nil {
            HubSkinPageHeader(
                theme: theme,
                title: "Agents",
                subtitle: subtitle,
                dateline: dateline
            )
        } else if theme == .paper {
            HubPaperPageHeader(
                title: "Agents",
                subtitle: subtitle,
                dateline: dateline
            )
        } else if theme.celestial {
            AgentCelestialHeader(theme: theme, subtitle: subtitle)
        } else {
            switch theme {
            case .terminal: terminalHeader(subtitle: subtitle)
            case .nocturne: carbonHeader(subtitle: subtitle)
            case .index:    indexHeader(subtitle: subtitle)
            default:        carbonHeader(subtitle: subtitle)
            }
        }
    }

    private func terminalHeader(subtitle: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(">_ AGENTS")
                        .font(.system(size: 22, weight: .bold, design: .monospaced))
                        .foregroundColor(c.secondary)
                    Text(subtitle)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundColor(bg.secondaryTextColor)
                }
                Spacer()
                scopePicker
            }
            Rectangle()
                .fill(c.secondary.opacity(0.35))
                .frame(height: 1)
        }
    }

    private func carbonHeader(subtitle: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Rectangle().fill(theme.costInk).frame(width: 14, height: 2)
                        Text("CARBON // AGENTS")
                            .font(.system(size: 10, weight: .bold, design: .monospaced))
                            .tracking(1.6)
                            .foregroundColor(theme.costInk)
                    }
                    Text("Agents")
                        .font(.system(size: 24, weight: .bold, design: theme.fonts.heroDesign))
                        .foregroundColor(bg.primaryTextColor)
                    Text(subtitle)
                        .font(.system(size: 12, design: theme.fonts.bodyDesign))
                        .foregroundColor(bg.secondaryTextColor)
                }
                Spacer()
                scopePicker
            }
            Rectangle()
                .fill(Color.white.opacity(0.14))
                .frame(height: 1)
        }
    }

    private func indexHeader(subtitle: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 8) {
                        Text("INDEX // AGENTS")
                            .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                            .tracking(1.3)
                            .foregroundColor(c.accent)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .overlay(Rectangle().strokeBorder(c.accent.opacity(0.7), lineWidth: 0.8))
                        Text(BroadsheetDateline.date().uppercased())
                            .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                            .foregroundColor(bg.secondaryTextColor)
                    }
                    Text("Agents")
                        .font(.system(size: 26, weight: .black, design: theme.fonts.heroDesign))
                        .foregroundColor(bg.primaryTextColor)
                    Text(subtitle)
                        .font(.system(size: 12, design: theme.fonts.bodyDesign))
                        .foregroundColor(bg.secondaryTextColor)
                }
                Spacer()
                scopePicker
            }
            Rectangle()
                .fill(c.primary.opacity(0.85))
                .frame(height: 1.5)
        }
    }

    // MARK: - Status Banner & Scope

    private func statusBanner(isEmpty: Bool) -> some View {
        let statusLabel: String = {
            if isEmpty {
                return scope == "today"
                    ? "Empty — no attributed agent calls yet today"
                    : "Empty — no attributed agent calls in recent window"
            }
            return scope == "today" ? "Live today" : "Recent tail"
        }()

        return HStack(spacing: 10) {
            HStack(spacing: 6) {
                Circle()
                    .fill(isEmpty ? bg.secondaryTextColor.opacity(0.6) : theme.statusSuccess)
                    .frame(width: 7, height: 7)
                Text(statusLabel)
                    .font(theme.fonts.label(size: 11, weight: .semibold))
                    .foregroundColor(bg.primaryTextColor)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: theme == .paper || theme == .index ? 0 : 6)
                    .fill(bg.primaryTextColor.opacity(bg.isLight ? 0.05 : 0.08))
            )

            if loader.dailyRefreshFailed {
                Label("Refresh failed — cached totals", systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 10.5, weight: .medium, design: theme.fonts.bodyDesign))
                    .foregroundStyle(theme.statusWarning)
            } else if loader.isRefreshingHistory {
                Text("Syncing history…")
                    .font(.system(size: 10.5, weight: .medium, design: theme.fonts.bodyDesign))
                    .foregroundStyle(bg.secondaryTextColor)
            }

            Spacer(minLength: 8)

            if theme == .paper || theme.skin != nil || theme.celestial {
                scopePicker
            }
        }
    }

    @ViewBuilder
    private var scopePicker: some View {
        if theme == .paper {
            paperTabStrip(
                options: [("today", "Today"), ("recent", "Recent")],
                selection: $scope,
                accessibilityLabel: "Agent window scope"
            )
            .help("Switch between today's local calendar window and the daemon's recent multi-day tail.")
        } else {
            Picker("Scope", selection: $scope) {
                Text("Today").tag("today")
                Text("Recent").tag("recent")
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .controlSize(.small)
            .fixedSize()
            .accessibilityLabel("Agent window scope")
            .help("Switch between today's local calendar window and the daemon's recent multi-day tail.")
        }
    }

    private func paperTabStrip<ID: Hashable>(
        options: [(ID, String)],
        selection: Binding<ID>,
        accessibilityLabel: String
    ) -> some View {
        HStack(spacing: 12) {
            ForEach(options, id: \.0) { value, title in
                let isSelected = selection.wrappedValue == value
                Button {
                    selection.wrappedValue = value
                } label: {
                    Text(title)
                        .font(.system(size: 11, weight: isSelected ? .bold : .regular, design: .serif))
                        .foregroundColor(isSelected ? Broadsheet.ink : Broadsheet.muted)
                        .padding(.bottom, 2)
                        .overlay(alignment: .bottom) {
                            if isSelected { InkRule(weight: 1.5) }
                        }
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isSelected ? .isSelected : [])
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(accessibilityLabel)
    }

    // MARK: - Summary KPIs

    private func kpiRow(summary: AgentBoardSummary) -> some View {
        let subPct = Int((min(1, max(0, summary.subagentShare)) * 100).rounded())
        let cachePct = Int((min(1, max(0, summary.overallCacheEfficiency)) * 100).rounded())

        return BalancedGrid(columnCounts: [4, 2, 1], minimumColumnWidth: 145) {
            HubKpiTile(
                label: "Agent total cost",
                value: Fmt.cost(summary.totalCost),
                icon: "dollarsign.circle.fill",
                accent: c.highlight,
                theme: theme
            )
            HubKpiTile(
                label: "Subagent share",
                value: summary.totalCost > 0 ? "\(subPct)% · \(Fmt.cost(summary.subagentCost))" : "0%",
                icon: "arrow.triangle.branch",
                accent: c.accent,
                theme: theme
            )
            HubKpiTile(
                label: "Active agents",
                value: "\(summary.activeAgentCount)",
                icon: "person.3.fill",
                accent: c.secondary,
                theme: theme
            )
            HubKpiTile(
                label: "Cache efficiency",
                value: "\(cachePct)%",
                icon: "bolt.horizontal.fill",
                accent: c.tertiary,
                theme: theme
            )
        }
    }

    // MARK: - Tree & Controls Card

    private func missionCard(
        nodeCount: Int,
        summary: AgentBoardSummary,
        treeIsEmpty: Bool,
        parentIDs: Set<String>,
        rows: [FlattenedRow]
    ) -> some View {
        HubCard(theme: theme) {
            VStack(alignment: .leading, spacing: 14) {
                controlsHeader(nodeCount: nodeCount, parentIDs: parentIDs)

                if treeIsEmpty {
                    HubEmptyState(
                        icon: "person.3",
                        message: "Empty — no attributed agent calls yet today.\nParent and subagent runs appear automatically as tools emit metadata.",
                        theme: theme
                    )
                } else {
                    columnLegend
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(rows.enumerated()), id: \.element.id) { index, entry in
                            agentRow(entry.treeNode, depth: entry.depth, summary: summary)
                            if index < rows.count - 1 {
                                rowDivider
                            }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func controlsHeader(nodeCount: Int, parentIDs: Set<String>) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) {
                sectionTitle(nodeCount: nodeCount)
                Spacer(minLength: 8)
                sortPicker
                expandCollapseButton(parentIDs: parentIDs)
            }
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    sectionTitle(nodeCount: nodeCount)
                    Spacer(minLength: 8)
                    expandCollapseButton(parentIDs: parentIDs)
                }
                sortPicker
            }
        }
    }

    @ViewBuilder
    private func sectionTitle(nodeCount: Int) -> some View {
        let countText = "\(nodeCount)"
        if theme.skin != nil {
            HubSkinTitle(text: "Attribution tree", count: countText, theme: theme)
        } else if theme == .paper {
            HubPaperTitle(text: "Attribution tree", count: countText)
        } else {
            HStack(spacing: 6) {
                Text("Attribution tree")
                    .font(.system(size: 13, weight: .semibold, design: theme.fonts.labelDesign))
                    .foregroundColor(bg.primaryTextColor)
                Text(countText)
                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                    .foregroundColor(bg.secondaryTextColor)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(bg.primaryTextColor.opacity(0.08)))
            }
        }
    }

    @ViewBuilder
    private var sortPicker: some View {
        if theme == .paper {
            paperTabStrip(
                options: AgentSortMode.allCases.map { ($0, $0.rawValue) },
                selection: $sortMode,
                accessibilityLabel: "Sort agents"
            )
        } else {
            Picker("Sort", selection: $sortMode) {
                ForEach(AgentSortMode.allCases) { mode in
                    Text(mode.rawValue).tag(mode)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .controlSize(.small)
            .fixedSize()
            .accessibilityLabel("Sort agents")
        }
    }

    @ViewBuilder
    private func expandCollapseButton(parentIDs: Set<String>) -> some View {
        let allExpanded = parentIDs.isEmpty || collapsedIDs.isDisjoint(with: parentIDs)
        if !parentIDs.isEmpty {
            Button {
                if allExpanded {
                    collapsedIDs = parentIDs
                } else {
                    collapsedIDs.removeAll()
                }
            } label: {
                Label(
                    allExpanded ? "Collapse all" : "Expand all",
                    systemImage: allExpanded ? "rectangle.compress.vertical" : "rectangle.expand.vertical"
                )
                .font(.system(size: 10.5, weight: .semibold, design: theme.fonts.labelDesign))
                .foregroundColor(theme == .paper ? Broadsheet.ink : c.accent)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(
                    RoundedRectangle(cornerRadius: theme == .paper || theme == .index ? 0 : 6)
                        .fill((theme == .paper ? Broadsheet.ink : c.accent).opacity(0.10))
                )
            }
            .buttonStyle(.plain)
            .help(allExpanded ? "Collapse all parent agent subtrees" : "Expand all parent agent subtrees")
        }
    }

    private var columnLegend: some View {
        HStack(spacing: 12) {
            Text("AGENT / SHARE")
            Spacer(minLength: 8)
            Text("CACHE")
                .frame(width: 68, alignment: .trailing)
            Text("TOKENS")
                .frame(width: 72, alignment: .trailing)
            Text("RESPONSES")
                .frame(width: 94, alignment: .trailing)
            Text("COST")
                .frame(width: 88, alignment: .trailing)
        }
        .font(.system(size: 9.5, weight: .bold, design: theme.fonts.labelDesign))
        .tracking(0.8)
        .foregroundColor(bg.secondaryTextColor)
        .padding(.horizontal, 8)
        .padding(.bottom, 2)
    }

    // MARK: - Flattened Tree Traversal

    private struct FlattenedRow: Identifiable {
        let treeNode: AgentTreeNode
        let depth: Int
        var id: String { treeNode.id }
    }

    private func flattenedRows(from tree: [AgentTreeNode]) -> [FlattenedRow] {
        var rows: [FlattenedRow] = []
        func append(_ items: [AgentTreeNode], depth: Int) {
            for item in items {
                rows.append(FlattenedRow(treeNode: item, depth: depth))
                if item.hasChildren && !collapsedIDs.contains(item.id) {
                    append(item.children, depth: depth + 1)
                }
            }
        }
        append(tree, depth: 0)
        return rows
    }

    // MARK: - Tree Row

    private func agentRow(_ item: AgentTreeNode, depth: Int, summary: AgentBoardSummary) -> some View {
        let node = item.node
        let title = AgentBoardModel.displayName(for: node)
        let attestedGroup = AgentBoardModel.attestedGroup(for: node)
        let share = AgentBoardModel.shareFraction(for: node, summary: summary)
        let isExpanded = !collapsedIDs.contains(node.id)
        let cacheEffPct = Int((min(1, max(0, node.cacheEfficiency)) * 100).rounded())
        let cacheMissPct = Int((min(1, max(0, node.cacheMissRate)) * 100).rounded())
        let barColor: Color = theme == .paper
            ? Broadsheet.ink
            : (node.isSubagent ? c.accent : theme.barGradientColors.first ?? c.secondary)
        let providerLabel = ProviderLogos.displayName(node.provider)
        let modelsLabel: String? = {
            guard !node.models.isEmpty else { return nil }
            let shortModels = node.models.prefix(2).map(Fmt.shortModel)
            let suffix = node.models.count > 2 ? " +\(node.models.count - 2)" : ""
            return shortModels.joined(separator: ", ") + suffix
        }()
        let spokenSummary: String = {
            var parts = [
                title,
                node.isSubagent ? "subagent" : "main agent",
                providerLabel,
                node.project,
            ]
            if let modelsLabel { parts.append(modelsLabel) }
            if item.isOrphanSubagent { parts.append("parent outside window") }
            if let attestedGroup { parts.append("group \(attestedGroup)") }
            parts.append("cache \(cacheEffPct)% hit, \(cacheMissPct)% miss")
            parts.append("\(Fmt.number(node.totalTokens)) tokens")
            parts.append(Fmt.count(node.responses, "response"))
            parts.append("own cost \(Fmt.moneyExact(node.cost))")
            if item.hasChildren, let subtreeCost = node.subtreeCost {
                parts.append("subtree \(Fmt.moneyExact(subtreeCost))")
            }
            return parts.joined(separator: ", ")
        }()

        return HStack(alignment: .center, spacing: 12) {
            // Left: tree indentation, disclosure chevron, provider badge, identity, share bar
            HStack(spacing: 8) {
                if depth > 0 {
                    HStack(spacing: 0) {
                        Color.clear.frame(width: CGFloat(max(0, depth - 1)) * 18)
                        TreeConnector()
                            .frame(width: 14, height: 24)
                            .foregroundColor(bg.secondaryTextColor.opacity(0.45))
                    }
                }

                if item.hasChildren {
                    Button {
                        if !collapsedIDs.insert(node.id).inserted {
                            collapsedIDs.remove(node.id)
                        }
                    } label: {
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundColor(bg.secondaryTextColor)
                            .frame(width: 16, height: 16)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(isExpanded ? "Collapse \(title)" : "Expand \(title)")
                } else {
                    Color.clear.frame(width: 16, height: 16)
                }

                ProviderMark(
                    provider: node.provider,
                    size: 16,
                    color: node.isSubagent ? c.accent : bg.primaryTextColor
                )

                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(title)
                            .font(.system(size: 12.5, weight: .semibold, design: theme.fonts.bodyDesign))
                            .foregroundColor(bg.primaryTextColor)
                            .lineLimit(1)
                            .truncationMode(.middle)

                        if let role = AgentBoardModel.displayRoleBadge(for: node) {
                            pill(text: role, tint: bg.secondaryTextColor)
                        }

                        if node.isSubagent {
                            pill(text: "Subagent", tint: c.accent)
                        }

                        if item.isOrphanSubagent {
                            pill(text: "parent outside window", tint: theme.statusWarning)
                        }

                        if let group = attestedGroup {
                            pill(text: group, tint: c.tertiary)
                        }
                    }

                    HStack(spacing: 8) {
                        HStack(spacing: 4) {
                            Text(providerLabel)
                                .fixedSize()
                            Text("·")
                                .fixedSize()
                                .accessibilityHidden(true)
                            Text(node.project)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            if let modelsLabel {
                                Text("·")
                                    .fixedSize()
                                    .accessibilityHidden(true)
                                Text(modelsLabel)
                                    .fixedSize()
                            }
                        }
                        .font(.system(size: 10.5, design: theme.fonts.bodyDesign))
                        .foregroundColor(bg.secondaryTextColor)

                        GeometryReader { geo in
                            ZStack(alignment: .leading) {
                                Capsule()
                                    .fill(bg.primaryTextColor.opacity(0.08))
                                Capsule()
                                    .fill(barColor.opacity(node.isSubagent ? 0.78 : 0.92))
                                    .frame(width: max(share > 0 ? 4 : 0, geo.size.width * share))
                            }
                        }
                        .frame(width: 84, height: 4)
                        .accessibilityHidden(true)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            // Right: Cache efficiency, Tokens, Responses + $/resp, Own cost + subtree tag
            VStack(alignment: .trailing, spacing: 1) {
                Text("\(cacheEffPct)%")
                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                    .foregroundColor(node.cacheEfficiency >= 0.75 ? theme.statusSuccess : bg.primaryTextColor)
                if sortMode == .cacheMiss || node.cacheMissRate > 0 {
                    Text("\(cacheMissPct)% miss")
                        .font(.system(size: 9.5, design: .monospaced))
                        .foregroundColor(node.cacheMissRate >= 0.5 ? theme.statusWarning : bg.secondaryTextColor)
                }
            }
            .frame(width: 68, alignment: .trailing)

            Text(Fmt.number(node.totalTokens))
                .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                .foregroundColor(bg.primaryTextColor)
                .lineLimit(1)
                .frame(width: 72, alignment: .trailing)

            VStack(alignment: .trailing, spacing: 1) {
                Text("\(node.responses)")
                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                    .foregroundColor(bg.primaryTextColor)
                Text("\(Fmt.money(node.costPerResponse))/resp")
                    .font(.system(size: 9.5, design: .monospaced))
                    .foregroundColor(bg.secondaryTextColor)
            }
            .frame(width: 94, alignment: .trailing)

            VStack(alignment: .trailing, spacing: 1) {
                Text(Fmt.money(node.cost))
                    .font(.system(size: 12.5, weight: .bold, design: .monospaced))
                    .foregroundColor(theme.costInk)
                if item.hasChildren, let subtreeCost = node.subtreeCost {
                    Text("tree \(Fmt.money(subtreeCost))")
                        .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                        .foregroundColor(bg.secondaryTextColor)
                        .help("Own cost: \(Fmt.moneyExact(node.cost)) · Subtree total (own + children): \(Fmt.moneyExact(subtreeCost))")
                }
            }
            .frame(width: 88, alignment: .trailing)
        }
        .monospacedDigit()
        .padding(.horizontal, 8)
        .padding(.vertical, 9)
        .help(rowTooltip(for: node, isOrphan: item.isOrphanSubagent))
        .accessibilityElement(children: .contain)
        .accessibilityHint(spokenSummary)
    }

    private func pill(text: String, tint: Color) -> some View {
        let fg: Color = bg.isLight ? bg.primaryTextColor : tint
        return Text(text)
            .font(.system(size: 9.5, weight: .semibold, design: theme.fonts.labelDesign))
            .foregroundColor(fg)
            .padding(.horizontal, 6)
            .padding(.vertical, 1.5)
            .background(
                RoundedRectangle(cornerRadius: theme == .paper || theme == .index ? 0 : 4)
                    .fill(tint.opacity(bg.isLight ? 0.14 : 0.16))
            )
            .lineLimit(1)
    }

    private var rowDivider: some View {
        Group {
            if theme == .paper {
                InkRule(weight: 0.5, color: Broadsheet.ink.opacity(0.22))
            } else {
                Rectangle()
                    .fill(bg.primaryTextColor.opacity(0.08))
                    .frame(height: 1)
            }
        }
    }

    private func rowTooltip(for node: AgentAttributionNode, isOrphan: Bool) -> String {
        var lines = [
            "\(AgentBoardModel.displayName(for: node)) (\(node.agentId))",
            "\(ProviderLogos.displayName(node.provider)) · \(node.project)",
            "Own: \(Fmt.moneyExact(node.cost)) · \(node.totalTokens.formatted()) tokens · \(Fmt.count(node.responses, "response"))",
            "Per response: \(Fmt.moneyExact(node.costPerResponse)) · Cache efficiency: \(Int((node.cacheEfficiency * 100).rounded()))%",
        ]
        if let group = AgentBoardModel.attestedGroup(for: node) {
            lines.append("Group: \(group)")
        }
        if isOrphan {
            lines.append("Parent run outside the selected time window")
        }
        if let subtreeCost = node.subtreeCost {
            lines.append("Subtree total (display rollup): \(Fmt.moneyExact(subtreeCost))")
        }
        return lines.joined(separator: "\n")
    }
}

private struct AgentCelestialHeader: View {
    let theme: AppTheme
    let subtitle: String
    @ObservedObject private var dayClock: DayClock = .shared

    var body: some View {
        let solar = theme == .surya
        let frame = RoundedRectangle(cornerRadius: solar ? 7 : 13, style: .continuous)
        let kickerColor: Color = solar ? Metal.saffronDeep : MoonInk.turquoise
        let headlineColor: Color = solar ? Metal.espresso : MoonInk.ice
        let subColor: Color = solar ? Metal.umber : MoonInk.silver

        ZStack(alignment: .leading) {
            DaySky(solar: solar, compact: false, clock: dayClock)
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 7) {
                    AlmanacSeal(solar: solar, lunarPhase: dayClock.moon)
                        .frame(width: 18, height: 18)
                    Text("MISSION CONTROL")
                        .tracking(1.1)
                    Text(dayClock.time).monospacedDigit()
                }
                .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                .foregroundStyle(kickerColor)
                .lineLimit(1)
                .minimumScaleFactor(0.85)

                Text("Agents")
                    .font(.system(size: 32, weight: .semibold, design: .serif))
                    .foregroundStyle(headlineColor)

                Text(subtitle)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(subColor)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: solar ? 178 : 215, alignment: .leading)
            .padding(.leading, 22)
        }
        .frame(height: 140)
        .clipShape(frame)
        .overlay(frame.strokeBorder(theme.colors.accent.opacity(0.45), lineWidth: 0.9))
    }
}

private struct TreeConnector: View {
    var body: some View {
        Canvas { ctx, size in
            var path = Path()
            let midX = size.width * 0.35
            let midY = size.height * 0.5
            path.move(to: CGPoint(x: midX, y: 0))
            path.addLine(to: CGPoint(x: midX, y: midY))
            path.addLine(to: CGPoint(x: size.width, y: midY))
            ctx.stroke(path, with: .foreground, style: StrokeStyle(lineWidth: 1.1, lineCap: .round, lineJoin: .round))
        }
        .accessibilityHidden(true)
    }
}

#Preview("Agents Mission Control — Terminal") {
    AgentBoard(loader: DemoFixture.makeLoader(activeBurn: true), theme: .terminal, isVisible: true)
        .frame(width: 820, height: 640)
        .background(AppTheme.terminal.backgroundMode.surfaceColor)
}
