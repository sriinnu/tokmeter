// CompositionFill.swift — Shared "model token composition -> gradient" logic.
//
// Harmonized across all 8 flagship themes so every bar and legend pill feels
// native to its theme while maintaining >= 3.0:1 / >= 4.5:1 contrast.

import SwiftUI

/// Tier identity for the composition fill. Same five buckets every parser
/// emits — output, cacheRead, cacheWrite, input, reasoning.
enum TokenTier {
    case output, cacheRead, cacheWrite, input, reasoning
}

/// Solid + tint threshold. Bar goes solid when one tier >= 0.50 of total
/// tokens; the same threshold drives the $cost tint to avoid the "rainbow
/// bar, monochrome $" mismatch.
let TIER_DOMINANT_THRESHOLD: Double = 0.50

/// Sub-tier merge threshold — anything <0.15 absorbs into the next-largest.
let TIER_MERGE_THRESHOLD: Double = 0.15

/// Map a tier to its harmonized, high-contrast theme color across all 8 flagship themes.
func tierColor(_ tier: TokenTier, theme: AppTheme) -> Color {
    switch theme {
    case .terminal:
        // Phosphor emerald -> jade -> amber -> slate mint
        switch tier {
        case .cacheRead:  return Color(.sRGB, red: 0.000, green: 0.839, blue: 0.294) // #00D64B phosphor emerald
        case .output:     return Color(.sRGB, red: 0.361, green: 0.902, blue: 0.541) // #5CE68A jade
        case .cacheWrite: return Color(.sRGB, red: 1.000, green: 0.690, blue: 0.000) // #FFB000 amber
        case .input:      return Color(.sRGB, red: 0.498, green: 0.831, blue: 0.659) // #7FD4A8 slate mint
        case .reasoning:  return Color(.sRGB, red: 0.157, green: 0.659, blue: 0.420) // #28A86B deep jade
        }

    case .nocturne:
        // Carbon: cool platinum -> ice steel -> muted cobalt -> tungsten grey
        switch tier {
        case .cacheRead:  return Color(.sRGB, red: 0.384, green: 0.788, blue: 0.659) // #62C9A8 cool ice-jade
        case .output:     return Color(.sRGB, red: 0.886, green: 0.898, blue: 0.918) // #E2E5EA cool platinum
        case .cacheWrite: return Color(.sRGB, red: 0.424, green: 0.557, blue: 0.761) // #6C8EC2 muted cobalt
        case .input:      return Color(.sRGB, red: 0.639, green: 0.722, blue: 0.800) // #A3B8CC ice steel
        case .reasoning:  return Color(.sRGB, red: 0.573, green: 0.604, blue: 0.651) // #929AA6 tungsten grey
        }

    case .paper:
        // Broadsheet: charcoal ink -> vermilion editorial accent -> slate blue -> warm taupe
        switch tier {
        case .cacheRead:  return Color(.sRGB, red: 0.043, green: 0.431, blue: 0.471) // #0B6E78 broadsheet teal
        case .output:     return Color(.sRGB, red: 0.078, green: 0.078, blue: 0.078) // #141414 charcoal ink
        case .cacheWrite: return Color(.sRGB, red: 0.702, green: 0.224, blue: 0.169) // #B3392B vermilion accent
        case .input:      return Color(.sRGB, red: 0.231, green: 0.345, blue: 0.471) // #3B5878 slate blue
        case .reasoning:  return Color(.sRGB, red: 0.431, green: 0.357, blue: 0.275) // #6E5B46 warm taupe
        }

    case .index:
        // Archival: Swiss cobalt -> stark archival ink -> terracotta stamp -> signal cobalt -> slate
        switch tier {
        case .cacheRead:  return Color(.sRGB, red: 0.059, green: 0.212, blue: 0.800) // #0F36CC electric Swiss cobalt
        case .output:     return Color(.sRGB, red: 0.035, green: 0.055, blue: 0.110) // #090E1C stark archival ink
        case .cacheWrite: return Color(.sRGB, red: 0.722, green: 0.259, blue: 0.157) // #B84228 terracotta stamp
        case .input:      return Color(.sRGB, red: 0.141, green: 0.282, blue: 0.722) // #2448B8 signal cobalt
        case .reasoning:  return Color(.sRGB, red: 0.145, green: 0.369, blue: 0.478) // #255E7A archival slate
        }

    case .deck:
        // Hi-fi VFD: cyan -> warm VU amber -> brushed aluminum -> ferrite oxide
        switch tier {
        case .cacheRead:  return Color(.sRGB, red: 0.498, green: 0.941, blue: 0.902) // #7FF0E6 VFD cyan
        case .output:     return Color(.sRGB, red: 1.000, green: 0.710, blue: 0.278) // #FFB547 warm VU amber
        case .cacheWrite: return Color(.sRGB, red: 0.851, green: 0.408, blue: 0.275) // #D96846 ferrite oxide
        case .input:      return Color(.sRGB, red: 0.749, green: 0.776, blue: 0.800) // #BFC6CC brushed aluminum
        case .reasoning:  return Color(.sRGB, red: 0.345, green: 0.722, blue: 0.769) // #58B8C4 VFD teal
        }

    case .rams:
        // Braun: signal orange -> matte olive/graphite -> warm titanium -> charcoal
        switch tier {
        case .cacheRead:  return Color(.sRGB, red: 0.118, green: 0.420, blue: 0.196) // #1E6B32 Braun live green
        case .output:     return Color(.sRGB, red: 0.710, green: 0.208, blue: 0.039) // #B5350A Braun signal orange
        case .cacheWrite: return Color(.sRGB, red: 0.333, green: 0.325, blue: 0.306) // #55534E warm titanium
        case .input:      return Color(.sRGB, red: 0.137, green: 0.137, blue: 0.129) // #232321 charcoal
        case .reasoning:  return Color(.sRGB, red: 0.278, green: 0.329, blue: 0.220) // #475438 matte olive
        }

    case .surya:
        // Sunlit sanctuary: warm temple bronze -> deep sandalwood -> burnt terracotta -> sunlit ochre -> botanical sage
        switch tier {
        case .cacheRead:  return Color(.sRGB, red: 0.549, green: 0.294, blue: 0.086) // #8C4B16 warm temple bronze
        case .output:     return Color(.sRGB, red: 0.369, green: 0.220, blue: 0.094) // #5E3818 deep sandalwood
        case .cacheWrite: return Color(.sRGB, red: 0.651, green: 0.227, blue: 0.122) // #A63A1F burnt terracotta
        case .input:      return Color(.sRGB, red: 0.604, green: 0.388, blue: 0.078) // #9A6314 sunlit ochre
        case .reasoning:  return Color(.sRGB, red: 0.157, green: 0.400, blue: 0.231) // #28663B botanical sage
        }

    case .soma:
        // Moonlit indigo: silver moonlight -> celestial cyan -> twilight indigo -> pale lavender
        switch tier {
        case .cacheRead:  return Color(.sRGB, red: 0.420, green: 0.878, blue: 0.757) // #6BE0C1 moonlit aqua
        case .output:     return Color(.sRGB, red: 0.898, green: 0.925, blue: 0.973) // #E5ECF8 silver moonlight
        case .cacheWrite: return Color(.sRGB, red: 0.549, green: 0.706, blue: 0.910) // #8CB4E8 celestial cyan
        case .input:      return Color(.sRGB, red: 0.604, green: 0.659, blue: 0.875) // #9AA8DF twilight periwinkle
        case .reasoning:  return Color(.sRGB, red: 0.827, green: 0.761, blue: 0.949) // #D3C2F2 pale lavender
        }
    }
}

/// Build a composition fill from per-tier token counts.
func compositionFill(
    output: Int,
    cacheRead: Int,
    cacheWrite: Int,
    input: Int,
    reasoning: Int,
    theme: AppTheme,
    fallback: LinearGradient
) -> LinearGradient {
    let raw: [(TokenTier, Int)] = [
        (.output, output),
        (.cacheRead, cacheRead),
        (.cacheWrite, cacheWrite),
        (.input, input),
        (.reasoning, reasoning),
    ]
    let total = raw.reduce(0) { $0 + $1.1 }
    guard total > 0 else { return fallback }
    let sorted = raw.filter { $0.1 > 0 }.sorted { $0.1 > $1.1 }
    let dominantShare = Double(sorted[0].1) / Double(total)
    if dominantShare >= TIER_DOMINANT_THRESHOLD {
        let color = tierColor(sorted[0].0, theme: theme)
        return LinearGradient(colors: [color, color], startPoint: .leading, endPoint: .trailing)
    }
    var working = sorted
    var i = 1
    while i < working.count {
        let share = Double(working[i].1) / Double(total)
        if share < TIER_MERGE_THRESHOLD {
            let absorbed = working.remove(at: i)
            working[i - 1] = (working[i - 1].0, working[i - 1].1 + absorbed.1)
        } else {
            i += 1
        }
    }
    let top = Array(working.prefix(2))
    var stops: [Gradient.Stop] = []
    var cursor = 0.0
    let topTotal = Double(top.reduce(0) { $0 + $1.1 })
    for entry in top {
        let frac = Double(entry.1) / topTotal
        let color = tierColor(entry.0, theme: theme)
        stops.append(.init(color: color, location: cursor))
        cursor += frac
        stops.append(.init(color: color, location: min(1.0, cursor)))
    }
    return LinearGradient(stops: stops, startPoint: .leading, endPoint: .trailing)
}

/// Per-tier composition tooltip string. "output 47% · cache-read 38% · …"
func compositionTooltip(
    output: Int,
    cacheRead: Int,
    cacheWrite: Int,
    input: Int,
    reasoning: Int
) -> String {
    let total = output + cacheRead + cacheWrite + input + reasoning
    guard total > 0 else { return "No token tier data" }
    let pct: (Int) -> Int = { Int(round(Double($0) / Double(total) * 100)) }
    var parts: [String] = []
    if output > 0     { parts.append("output \(pct(output))%") }
    if cacheRead > 0  { parts.append("cache-read \(pct(cacheRead))%") }
    if cacheWrite > 0 { parts.append("cache-write \(pct(cacheWrite))%") }
    if input > 0      { parts.append("input \(pct(input))%") }
    if reasoning > 0  { parts.append("reasoning \(pct(reasoning))%") }
    return parts.joined(separator: " · ")
}
