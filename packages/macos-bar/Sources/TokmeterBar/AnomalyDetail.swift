// AnomalyDetail.swift — Tappable pricing-anomaly pill + drill-in sheet.
//
// The pill in the footer is the glance: "⚠︎ 6 models repriced." Click opens
// a sheet with every per-field movement, sortable and copyable, without
// stuffing it all into a tooltip.

import AppKit
import SwiftUI

/// A compact native button opens the pricing breakdown on click or keyboard activation.
struct AnomalyPill: View {
    let text: String
    let detailCount: Int
    let modelCount: Int
    let theme: AppTheme
    let onTap: () -> Void

    @State private var hovered = false

    var body: some View {
        Button(action: onTap) {
            Text(text + " ›")
                .font(.system(size: 10, weight: .medium, design: theme.fonts.bodyDesign))
                .foregroundColor(theme.statusDanger)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(
                    RoundedRectangle(cornerRadius: 5)
                        .fill(theme.statusDanger.opacity(hovered ? 0.12 : 0.06))
                )
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .animation(.easeInOut(duration: 0.15), value: hovered)
        .onHover { hovered = $0 }
        .help(
            "Click for the per-field breakdown — \(Fmt.count(detailCount, "field movement")) "
            + "across \(Fmt.count(modelCount, "model"))."
        )
    }
}

/// Drill-in sheet showing every anomaly row from kosha's last-24h log.
/// Anticipation: rows stagger in 40ms apart on first appear. After settle,
/// no continuous animation — just hover affordances.
struct AnomalyDetailSheet: View {
    let response: AnomaliesResponse
    let theme: AppTheme
    @Binding var isPresented: Bool

    private var c: ThemeColors { theme.colors }
    private var bg: BackgroundMode { theme.backgroundMode }

    /// Group per-field rows back into model groups (the same collapse the
    /// footer pill does) — but here we KEEP the per-field detail visible
    /// inside each group instead of hiding it in a tooltip.
    private var groups: [AnomalyGroup] {
        collapseAnomalies(response.anomalies)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Divider().opacity(0.4)
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(groups.enumerated()), id: \.element.key) { idx, group in
                        AnomalyGroupCard(
                            group: group,
                            allAnomalies: response.anomalies,
                            rank: idx,
                            theme: theme
                        )
                    }
                }
                .padding(20)
            }
        }
        // Solid surface — a `.sheet` already presents as a modal with its
        // own backdrop, so ultraThinMaterial here would let the Hub bleed
        // through and read as "I haven't committed to being a modal."
        .background(
            (bg.isLight
                ? Color(red: 0.99, green: 0.98, blue: 0.96)
                : Color(red: 0.12, green: 0.12, blue: 0.14))
        )
        // Rendered as an in-popover overlay (not a sheet window), so it fills
        // the popover width and caps its height rather than sizing to a 560pt
        // sheet. Clicks work directly — no cross-window activation needed.
        .frame(maxWidth: .infinity, maxHeight: 560)
    }

    private var header: some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 14, weight: .semibold))
                .foregroundColor(theme.statusDanger)
            VStack(alignment: .leading, spacing: 2) {
                Text("Pricing anomalies")
                    .font(.system(size: 14, weight: .semibold, design: theme.fonts.labelDesign))
                    .foregroundColor(bg.primaryTextColor)
                Text("\(Fmt.count(response.total, "field movement")) >25% across \(Fmt.count(groups.count, "model")) in the last 24h")
                    .font(.system(size: 11, design: theme.fonts.bodyDesign))
                    .foregroundColor(bg.secondaryTextColor)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer()
            Button {
                copyToClipboard()
            } label: {
                Image(systemName: "doc.on.doc")
                    .font(.system(size: 12))
            }
            .buttonStyle(.borderless)
            .help("Copy all anomaly rows to clipboard")
            Button {
                isPresented = false
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 16))
                    .foregroundColor(bg.secondaryTextColor)
                    // Bigger, explicit hit area — the bare 16pt glyph was an
                    // easy miss next to the copy button.
                    .padding(6)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .keyboardShortcut(.escape, modifiers: [])
            .help("Close (Esc)")
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 14)
    }

    private func copyToClipboard() {
        let lines: [String] = response.anomalies.map { a in
            let dir = a.deltaPct > 0 ? "↑" : "↓"
            let pct = abs(a.deltaPct * 100)
            return String(
                format: "%@ · %@ %@ %.1f%% (%.6f → %.6f)",
                a.key, a.field, dir, pct, a.previous, a.current
            )
        }
        let text = lines.joined(separator: "\n")
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }
}

/// One model's anomalies as a card. Each per-field movement appears as its
/// own row inside the card — readable at a glance, no tooltip-chasing.
private struct AnomalyGroupCard: View {
    let group: AnomalyGroup
    let allAnomalies: [PricingAnomaly]
    let rank: Int
    let theme: AppTheme

    @State private var appeared = false

    private var c: ThemeColors { theme.colors }
    private var bg: BackgroundMode { theme.backgroundMode }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "circle.hexagongrid.fill")
                    .font(.system(size: 12))
                    .foregroundColor(c.accent)
                Text(group.key)
                    .font(.system(size: 12, weight: .semibold, design: theme.fonts.labelDesign))
                    .foregroundColor(bg.primaryTextColor)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .textSelection(.enabled)
                Spacer(minLength: 6)
                Text(Fmt.count(group.fieldCount, "field"))
                    .font(.system(size: 10, design: theme.fonts.bodyDesign))
                    .foregroundColor(bg.secondaryTextColor)
                    .lineLimit(1)
                    .fixedSize()
            }
            VStack(spacing: 4) {
                ForEach(rowsForGroup, id: \.id) { row in
                    AnomalyFieldRow(row: row, theme: theme)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: 10)
                .fill(Color.primary.opacity(bg.isLight ? 0.04 : 0.06))
                .overlay(
                    RoundedRectangle(cornerRadius: 10)
                        .stroke(c.accent.opacity(0.12), lineWidth: 1)
                )
        )
        .opacity(appeared ? 1 : 0)
        .offset(y: appeared ? 0 : 6)
        .animation(
            .spring(response: 0.45, dampingFraction: 0.85)
                .delay(Double(rank) * 0.04),
            value: appeared
        )
        .onAppear { appeared = true }
    }

    /// All per-field rows for this group, sorted by |deltaPct| descending so
    /// the most dramatic movement reads first.
    private var rowsForGroup: [AnomalyFieldRowData] {
        allAnomalies
            .filter { $0.key == group.key }
            .sorted { abs($0.deltaPct) > abs($1.deltaPct) }
            .map { a in
                AnomalyFieldRowData(
                    id: "\(a.field)|\(a.side)|\(a.ts)",
                    field: a.field,
                    side: a.side,
                    previous: a.previous,
                    current: a.current,
                    deltaPct: a.deltaPct
                )
            }
    }
}

struct AnomalyFieldRow: View {
    let row: AnomalyFieldRowData
    let theme: AppTheme

    private var bg: BackgroundMode { theme.backgroundMode }
    private var sign: String { row.deltaPct > 0 ? "↑" : "↓" }
    private var deltaColor: Color {
        row.deltaPct > 0 ? theme.statusDanger : theme.statusSuccess
    }

    var body: some View {
        // Two-line layout keeps sub-cent rates ($0.000125 → $0.000250) and
        // long field names cleanly inside the 312pt card width with zero clipping.
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text(row.field)
                    .font(.system(size: 11, weight: .medium, design: theme.fonts.labelDesign))
                    .foregroundColor(bg.primaryTextColor)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Text(row.side)
                    .font(.system(size: 9, weight: .semibold, design: theme.fonts.labelDesign))
                    .foregroundColor(bg.secondaryTextColor)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(bg.secondaryTextColor.opacity(0.14)))
                    .lineLimit(1)
                    .fixedSize()
                Spacer(minLength: 4)
                Text("\(sign) \(String(format: "%.1f", abs(row.deltaPct * 100)))%")
                    .font(.system(size: 11, weight: .semibold, design: theme.fonts.valueDesign))
                    .foregroundColor(deltaColor)
                    .lineLimit(1)
                    .fixedSize()
            }
            HStack(spacing: 5) {
                Text(formatRate(row.previous))
                    .font(.system(size: 10.5, design: theme.fonts.valueDesign))
                    .foregroundColor(bg.secondaryTextColor)
                    .lineLimit(1)
                    .fixedSize()
                Image(systemName: "arrow.right")
                    .font(.system(size: 8.5))
                    .foregroundColor(bg.secondaryTextColor.opacity(0.6))
                Text(formatRate(row.current))
                    .font(.system(size: 10.5, weight: .medium, design: theme.fonts.valueDesign))
                    .foregroundColor(bg.primaryTextColor)
                    .lineLimit(1)
                    .fixedSize()
                Spacer(minLength: 0)
            }
        }
        .padding(.vertical, 2)
    }

    private func formatRate(_ rate: Double) -> String {
        if rate >= 1 { return String(format: "$%.2f", rate) }
        if rate >= 0.01 { return String(format: "$%.4f", rate) }
        return String(format: "$%.6f", rate)
    }
}

struct AnomalyFieldRowData: Identifiable {
    let id: String
    let field: String
    let side: String
    let previous: Double
    let current: Double
    let deltaPct: Double
}
