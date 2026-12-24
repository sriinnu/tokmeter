// SealedLedgerMark.swift — Tokmeter's official Sealed Ledger brand mark (`logo.svg`).
//
// Eight sealed day cells (immutable history) plus a live ninth cell for today.
// Renders identically in SwiftUI (popover header, Hub sidebar) and as a crisp
// dual-@1x/@2x Core Graphics NSImage for the macOS menu bar tray. Static only:
// zero timers, zero continuous animations, and bounded image caching.

import AppKit
import SwiftUI

struct SealedLedgerMark: View {
    let theme: AppTheme
    var size: CGFloat = 22
    var isLive: Bool = true

    private static let cellOrigins: [CGFloat] = [7, 25, 43]
    private static let cellTierIndices: [Int] = [0, 1, 2, 1, 3, 0, 2, 1]

    private struct Style {
        let tileFill: Color
        let tileStroke: Color
        let tiers: [Color]
        let liveColor: Color
    }

    private var style: Style {
        let c = theme.colors
        switch theme {
        case .terminal:
            return Style(
                tileFill: srgb(0x020E05),
                tileStroke: c.secondary.opacity(0.36),
                tiers: [
                    c.secondary.opacity(0.28),
                    c.secondary.opacity(0.55),
                    c.secondary.opacity(0.84),
                    c.secondary.opacity(1.0),
                ],
                liveColor: theme.costInk
            )
        case .nocturne:
            return Style(
                tileFill: srgb(0x13151A),
                tileStroke: Color.white.opacity(0.16),
                tiers: [
                    c.accent.opacity(0.32),
                    c.accent.opacity(0.58),
                    c.accent.opacity(0.84),
                    c.accent.opacity(1.0),
                ],
                liveColor: theme.costInk
            )
        case .index:
            return Style(
                tileFill: srgb(0xF2F5FB),
                tileStroke: c.accent.opacity(0.28),
                tiers: [
                    c.accent.opacity(0.30),
                    c.accent.opacity(0.58),
                    c.accent.opacity(0.84),
                    c.accent.opacity(1.0),
                ],
                liveColor: c.warm
            )
        case .surya:
            return Style(
                tileFill: srgb(0xEFE2C9),
                tileStroke: c.accent.opacity(0.42),
                tiers: [
                    c.secondary.opacity(0.32),
                    c.secondary.opacity(0.58),
                    c.secondary.opacity(0.84),
                    c.secondary.opacity(1.0),
                ],
                liveColor: srgb(0xB84A0C) // Burnt saffron-terracotta (>4:1 on #EFE2C9)
            )
        case .soma:
            return Style(
                tileFill: srgb(0x0D172E),
                tileStroke: c.accent.opacity(0.34),
                tiers: [
                    c.accent.opacity(0.30),
                    c.accent.opacity(0.56),
                    c.accent.opacity(0.84),
                    c.accent.opacity(1.0),
                ],
                liveColor: theme.costInk
            )
        default:
            return Style(
                tileFill: srgb(0x171B25),
                tileStroke: srgb(0x2A3142),
                tiers: [
                    srgb(0x3B2F7A),
                    srgb(0x5B45C9),
                    srgb(0x8B7CFF),
                    srgb(0xB4A8FF),
                ],
                liveColor: srgb(0xF5B841)
            )
        }
    }

    var body: some View {
        Canvas { context, canvasSize in
            let side = min(canvasSize.width, canvasSize.height)
            guard side > 0 else { return }
            let scale = side / 64.0
            let palette = style

            context.scaleBy(x: scale, y: scale)

            // Tile background + hairline inner border matching logo.svg.
            let tilePath = Path(
                roundedRect: CGRect(x: 0, y: 0, width: 64, height: 64),
                cornerRadius: 14,
                style: .continuous
            )
            context.fill(tilePath, with: .color(palette.tileFill))

            let borderPath = Path(
                roundedRect: CGRect(x: 0.5, y: 0.5, width: 63, height: 63),
                cornerRadius: 13.5,
                style: .continuous
            )
            context.stroke(borderPath, with: .color(palette.tileStroke), lineWidth: 1.0)

            // Eight sealed day cells in row-major order.
            var idx = 0
            for y in Self.cellOrigins {
                for x in Self.cellOrigins {
                    guard idx < Self.cellTierIndices.count else { break }
                    let cellPath = Path(
                        roundedRect: CGRect(x: x, y: y, width: 14, height: 14),
                        cornerRadius: 3.5,
                        style: .continuous
                    )
                    context.fill(cellPath, with: .color(palette.tiers[Self.cellTierIndices[idx]]))
                    idx += 1
                }
            }

            // Ninth live cell: inset by halfStroke so the outer edge stays
            // flush with the sealed-cell grid even when thickened at small sizes.
            let strokeWidth = max(1.2 / scale, 2.5)
            let halfStroke = strokeWidth / 2.0
            let liveFrame = Path(
                roundedRect: CGRect(
                    x: 43.0 + halfStroke,
                    y: 43.0 + halfStroke,
                    width: 14.0 - strokeWidth,
                    height: 14.0 - strokeWidth
                ),
                cornerRadius: max(1.6, 3.75 - halfStroke),
                style: .continuous
            )
            context.stroke(
                liveFrame,
                with: .color(palette.liveColor.opacity(isLive ? 1.0 : 0.45)),
                lineWidth: strokeWidth
            )

            if isLive {
                let dot = Path(ellipseIn: CGRect(x: 50 - 2.6, y: 50 - 2.6, width: 5.2, height: 5.2))
                context.fill(dot, with: .color(palette.liveColor))
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private func srgb(_ hex: UInt32) -> Color {
        Color(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255.0,
            green: Double((hex >> 8) & 0xFF) / 255.0,
            blue: Double(hex & 0xFF) / 255.0
        )
    }
}

/// Cached, pixel-snapped `@1x` (`16×16`) + `@2x` (`32×32`) menu bar icon.
/// Uses `isTemplate = true` when un-tinted (`band == nil`) so AppKit handles
/// dark/light vibrancy and active highlight, and explicit sRGB band tints otherwise.
enum StatusBarLedgerIcon {
    struct CacheKey: Hashable {
        let isLive: Bool
        let band: HealthBand?
        let isDarkAppearance: Bool
    }

    private static let pointSize = NSSize(width: 16, height: 16)
    private static let alphaRamp: [CGFloat] = [0.38, 0.64, 0.84, 0.64, 1.00, 0.38, 0.84, 0.64]

    @MainActor private static var cache: [CacheKey: NSImage] = [:]

    @MainActor
    static func image(
        isLive: Bool,
        band: HealthBand? = nil,
        isDarkAppearance: Bool? = nil
    ) -> NSImage {
        let dark = isDarkAppearance ?? currentIsDarkAppearance()
        let key = CacheKey(isLive: isLive, band: band, isDarkAppearance: dark)
        if let cached = cache[key] {
            return cached
        }

        let baseColor: CGColor = {
            if let band {
                return cgColor(for: band, isDarkAppearance: dark)
            }
            return CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 1)
        }()

        let image = NSImage(size: pointSize)
        if let rep1x = renderRep(pixelSize: 16, scaleFactor: 1, baseColor: baseColor, isLive: isLive) {
            rep1x.size = pointSize
            image.addRepresentation(rep1x)
        }
        if let rep2x = renderRep(pixelSize: 32, scaleFactor: 2, baseColor: baseColor, isLive: isLive) {
            rep2x.size = pointSize
            image.addRepresentation(rep2x)
        }
        image.isTemplate = (band == nil)
        cache[key] = image
        return image
    }

    @MainActor
    static func currentIsDarkAppearance() -> Bool {
        let appearance = NSApp?.effectiveAppearance ?? NSAppearance.currentDrawing()
        return appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    }

    static func nsColor(for band: HealthBand, isDarkAppearance: Bool = false) -> NSColor {
        let appearance = NSAppearance(named: isDarkAppearance ? .darkAqua : .aqua)
        var resolved: NSColor = .labelColor
        let resolve = {
            let source: NSColor
            switch band {
            case .ok: source = .systemGreen
            case .warn: source = .systemYellow
            case .high: source = .systemOrange
            case .critical: source = .systemRed
            }
            resolved = source.usingColorSpace(.sRGB) ?? source
        }
        if let appearance {
            appearance.performAsCurrentDrawingAppearance(resolve)
        } else {
            resolve()
        }
        return resolved
    }

    static func cgColor(for band: HealthBand, isDarkAppearance: Bool = false) -> CGColor {
        nsColor(for: band, isDarkAppearance: isDarkAppearance).cgColor
    }

    private static func renderRep(
        pixelSize: Int,
        scaleFactor: Int,
        baseColor: CGColor,
        isLive: Bool
    ) -> NSBitmapImageRep? {
        guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(
                data: nil,
                width: pixelSize,
                height: pixelSize,
                bitsPerComponent: 8,
                bytesPerRow: 0,
                space: colorSpace,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
              )
        else {
            return nil
        }

        ctx.setAllowsAntialiasing(true)
        ctx.setShouldAntialias(true)
        ctx.clear(CGRect(x: 0, y: 0, width: pixelSize, height: pixelSize))

        // Flip to top-left origin so cell order matches logo.svg and NSBitmapImageRep.colorAt.
        ctx.translateBy(x: 0, y: CGFloat(pixelSize))
        ctx.scaleBy(x: 1, y: -1)

        let origins: [CGFloat]
        let cellSize: CGFloat
        let cellRadius: CGFloat
        let liveRect: CGRect
        let liveRadius: CGFloat
        let liveStrokeWidth: CGFloat
        let dotCenter: CGPoint
        let dotRadius: CGFloat

        if scaleFactor == 1 {
            origins = [1, 6, 11]
            cellSize = 4
            cellRadius = 0.9
            liveRect = CGRect(x: 11.5, y: 11.5, width: 3.0, height: 3.0)
            liveRadius = 0.7
            liveStrokeWidth = 1.0
            dotCenter = CGPoint(x: 13, y: 13)
            dotRadius = 0.75
        } else {
            origins = [2, 12, 22]
            cellSize = 8
            cellRadius = 1.8
            liveRect = CGRect(x: 22.75, y: 22.75, width: 6.5, height: 6.5)
            liveRadius = 1.4
            liveStrokeWidth = 1.5
            dotCenter = CGPoint(x: 26, y: 26)
            dotRadius = 1.4
        }

        // Eight sealed day cells.
        var idx = 0
        for y in origins {
            for x in origins {
                guard idx < alphaRamp.count else { break }
                let rect = CGRect(x: x, y: y, width: cellSize, height: cellSize)
                let path = CGPath(roundedRect: rect, cornerWidth: cellRadius, cornerHeight: cellRadius, transform: nil)
                ctx.setFillColor(colorWithAlpha(baseColor, alphaRamp[idx]))
                ctx.addPath(path)
                ctx.fillPath()
                idx += 1
            }
        }

        // Ninth cell: solid dot + full opacity when live; hollow frame at 0.45 when offline.
        let livePath = CGPath(roundedRect: liveRect, cornerWidth: liveRadius, cornerHeight: liveRadius, transform: nil)
        ctx.setStrokeColor(colorWithAlpha(baseColor, isLive ? 1.0 : 0.45))
        ctx.setLineWidth(liveStrokeWidth)
        ctx.addPath(livePath)
        ctx.strokePath()

        if isLive {
            let dotRect = CGRect(
                x: dotCenter.x - dotRadius,
                y: dotCenter.y - dotRadius,
                width: dotRadius * 2,
                height: dotRadius * 2
            )
            ctx.setFillColor(colorWithAlpha(baseColor, 1.0))
            ctx.fillEllipse(in: dotRect)
        }

        guard let cgImage = ctx.makeImage() else { return nil }
        return NSBitmapImageRep(cgImage: cgImage)
    }

    private static func colorWithAlpha(_ color: CGColor, _ alpha: CGFloat) -> CGColor {
        color.copy(alpha: alpha) ?? color
    }
}
