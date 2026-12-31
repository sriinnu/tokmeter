import AppKit
import Foundation

/// Pumps the main run loop until `host.fittingSize` stabilizes (or `maxPasses`
/// is reached), avoiding unconditional blind sleeps in SwiftUI layout tests.
@MainActor
@discardableResult
func settleLayout(
    _ host: NSView,
    window: NSWindow? = nil,
    resizeWindow: Bool = false,
    maxPasses: Int = 20,
    step: TimeInterval = 0.005,
    minPasses: Int = 2
) -> CGSize {
    var previous = CGSize(width: -1, height: -1)
    for pass in 1...max(1, maxPasses) {
        host.layoutSubtreeIfNeeded()
        let current = host.fittingSize
        if resizeWindow, let window, current.width > 0, current.height > 0 {
            window.setContentSize(current)
        }
        if pass >= minPasses,
           current.width > 0,
           current.height > 0,
           abs(current.width - previous.width) <= 0.5,
           abs(current.height - previous.height) <= 0.5 {
            if !resizeWindow || window == nil || abs((window?.frame.height ?? current.height) - current.height) <= 0.5 {
                return current
            }
        }
        previous = current
        RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(step))
    }
    host.layoutSubtreeIfNeeded()
    let finalSize = host.fittingSize
    if resizeWindow, let window, finalSize.width > 0, finalSize.height > 0 {
        window.setContentSize(finalSize)
    }
    return finalSize
}

/// Pumps the main run loop until `window.frame` matches `host.fittingSize`
/// anchored at `expectedTopEdge` across two consecutive passes.
@MainActor
@discardableResult
func settleWindowFrame(
    _ host: NSView,
    window: NSWindow,
    expectedTopEdge: CGFloat,
    maxPasses: Int = 25,
    step: TimeInterval = 0.005,
    minPasses: Int = 2
) -> CGFloat {
    var previousHeight: CGFloat = -1
    var stableCount = 0
    for pass in 1...max(1, maxPasses) {
        host.layoutSubtreeIfNeeded()
        let fitting = host.fittingSize
        let frame = window.frame
        let matches = fitting.height > 0
            && abs(frame.height - fitting.height) <= 1
            && abs(frame.maxY - expectedTopEdge) <= 1
        if matches, abs(frame.height - previousHeight) <= 0.5 {
            stableCount += 1
        } else {
            stableCount = 0
        }
        if pass >= minPasses, stableCount >= 1 {
            return frame.height
        }
        previousHeight = frame.height
        RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(step))
    }
    host.layoutSubtreeIfNeeded()
    return window.frame.height
}
