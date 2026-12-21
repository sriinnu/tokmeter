import SwiftUI

extension AppTheme {
    var hasCustomReadout: Bool {
        switch self {
        case .terminal, .nebula, .aurora, .nocturne, .orbit, .bloom, .index: true
        default: false
        }
    }
}

// All readouts use the same live values, service states and cost disclosure.
extension HeroHeader {
    private var dataInk: Color {
        switch theme {
        case .index, .bloom: theme.colors.primary
        case .nebula: .white
        default: theme.colors.secondary
        }
    }

    var themeReadout: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 7) {
                readoutMark
                Spacer(minLength: 4)
                cacheWalletToggle
                statusIndicator
            }
            .frame(minHeight: 22)
            switch loader.daemonPhase {
            case .warming: HStack { skeletonHero }
            case .offline, .needsNode: offlineHero
            case .live:
                figures
                tokenBreakdownRow
            }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 10)
        .background(HeroBackground(theme: theme, breathToggle: breathToggle, isVisible: isVisible))
    }

    private var readoutMark: some View {
        HStack(spacing: 7) {
            switch theme {
            case .terminal:
                Text(">_ tokmeter").font(.system(size: 15, weight: .bold, design: .monospaced))
            case .nocturne:
                HStack(spacing: 2) {
                    ForEach(0..<4) { _ in Rectangle().frame(width: 3, height: 13) }
                }.transformEffect(CGAffineTransform(a: 1, b: 0, c: -0.3, d: 1, tx: 3, ty: 0)).foregroundStyle(theme.costInk)
                Text("TOKMETER").font(.system(size: 12, weight: .black)).tracking(2.2)
            case .index:
                IndexMark().frame(width: 19, height: 19).foregroundStyle(theme.colors.accent)
                Text("Tokmeter").font(.system(size: 21, weight: .black)).tracking(-1)
            case .bloom:
                Text("Tokmeter").font(.system(size: 22, weight: .semibold, design: .serif)).italic()
            case .aurora:
                Image(systemName: "water.waves")
                Text("tokmeter").font(.system(size: 18, weight: .bold, design: .rounded))
            default:
                Image(systemName: theme.icon).foregroundStyle(theme.colors.accent)
                Text("TOKMETER").font(theme.fonts.label(size: 12, weight: .bold)).tracking(2.5)
            }
        }
        .foregroundStyle(dataInk)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Tokmeter")
    }

    @ViewBuilder private var figures: some View {
        switch theme {
        case .terminal:
            VStack(spacing: 2) {
                commandLine(false)
                commandLine(true)
            }
        case .orbit, .bloom:
            HStack(spacing: 15) {
                if theme == .orbit { OrbitalArt().frame(width: 88, height: 82) }
                VStack(alignment: .leading, spacing: 2) {
                    inlineFigure(false)
                    inlineFigure(true)
                }
                if theme == .bloom { BloomArt().frame(width: 86, height: 82) }
            }
        case .nocturne:
            HStack(spacing: 12) {
                Rectangle().fill(theme.costInk).frame(width: 3)
                column(false, size: 37)
                column(true, size: 26)
            }.fixedSize(horizontal: false, vertical: true)
        case .index:
            VStack(spacing: 7) {
                Rectangle().frame(height: 2)
                HStack(spacing: 12) {
                    column(false, size: 36)
                    Rectangle().frame(width: 1)
                    column(true, size: 36)
                }.fixedSize(horizontal: false, vertical: true)
            }.foregroundStyle(dataInk)
        case .aurora:
            HStack(alignment: .top, spacing: 12) {
                column(false, size: 36)
                column(true, size: 28, trailing: true).padding(.top, 14)
            }.padding(.bottom, 6)
        default:
            HStack(spacing: 22) {
                column(false, size: 34)
                column(true, size: 34, trailing: true)
            }
        }
    }

    private func figure(_ cost: Bool, size: CGFloat) -> some View {
        let value = cost ? estimatedCostText : Fmt.number(loader.todayTokens)
        let label = cost ? "Estimated API cost today" : "Tokens today"
        return ViewThatFits(in: .horizontal) {
            Text(value).font(theme.fonts.hero(size: size)).fixedSize()
            Text(value).font(theme.fonts.hero(size: size * 0.75)).fixedSize()
            Text(value).font(theme.fonts.hero(size: size * 0.62)).lineLimit(1).minimumScaleFactor(0.8)
        }
            .foregroundStyle(cost ? theme.costInk : dataInk)
            .accessibilityLabel(label).accessibilityValue(value == "—" ? "Unavailable" : value)
            .help(cost ? "Usage valued at model API rates. Tool-reported costs are listed separately below." : label)
    }

    private func commandLine(_ cost: Bool) -> some View {
        HStack(spacing: 10) {
            Text(cost ? "api.est.today" : "tokens.today")
                .font(.system(size: 13, weight: .medium, design: .monospaced))
                .foregroundStyle(dataInk).accessibilityHidden(true)
            Rectangle().fill(dataInk.opacity(0.5))
                .frame(minWidth: 8, maxWidth: .infinity).frame(height: 2)
                .mask { DashedRule() }
            figure(cost, size: 23).fixedSize()
        }
    }

    private func inlineFigure(_ cost: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            if theme == .bloom { caption(cost) }
            figure(cost, size: 27)
                .frame(maxWidth: .infinity, alignment: theme == .bloom ? .trailing : .leading)
            if theme == .orbit { caption(cost) }
        }
    }

    private func caption(_ cost: Bool) -> some View {
        let label = cost ? "Est. API cost today" : "Tokens today"
        return Text(theme == .nocturne || theme == .index ? label.uppercased() : label)
            .font(theme.fonts.label(size: 11, weight: .semibold))
            .foregroundStyle(theme.backgroundMode.primaryTextColor.opacity(0.82))
            .fixedSize().accessibilityHidden(true)
    }

    private func column(_ cost: Bool, size: CGFloat, trailing: Bool = false) -> some View {
        VStack(alignment: trailing ? .trailing : .leading, spacing: 2) {
            if theme == .index || theme == .nocturne { caption(cost) }
            figure(cost, size: size)
            if theme != .index && theme != .nocturne { caption(cost) }
        }.frame(maxWidth: .infinity, alignment: trailing ? .trailing : .leading)
    }
}

private struct DashedRule: View {
    var body: some View {
        Canvas { context, size in
            var path = Path()
            path.move(to: CGPoint(x: 0, y: 1))
            path.addLine(to: CGPoint(x: size.width, y: 1))
            context.stroke(path, with: .color(.white), style: StrokeStyle(lineWidth: 2, dash: [2, 5]))
        }
    }
}
