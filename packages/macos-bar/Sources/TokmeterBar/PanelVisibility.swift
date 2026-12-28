// PanelVisibility.swift — tracks whether the popover's NSWindow is actually
// on screen right now.
//
// MenuBarExtra(.window) does NOT unmount its SwiftUI content when the
// popover closes — the window is merely ordered out, but the view hierarchy
// inside it (and every TimelineView/repeatForever animation driving it)
// stays alive and keeps ticking. Confirmed with `sample`: a freshly launched
// app that was never once clicked open still showed sustained 20-55% CPU
// from Auto Layout/Core Animation commit cycles, driven by the always-on ECG
// trace, footer heartbeat dot, and the hero's one-shot `repeatForever`
// breathing animations (which, once triggered, loop via Core Animation
// forever regardless of screen visibility — SwiftUI never auto-pauses them).
//
// This tracks real on-screen visibility via NSWindow.occlusionState so those
// views can stop animating when nobody can see them.

import AppKit
import SwiftUI

@MainActor
final class PanelVisibility: ObservableObject {
    @Published var isVisible: Bool = false
    @Published var screenHeight: CGFloat = NSScreen.main?.visibleFrame.height ?? 812

    /// Whether `fitWindow()` should resize the window height to match `contentHeight`.
    /// True for the MenuBarExtra popover; false for titled Hub windows.
    private let managesWindowFrame: Bool
    private var contentHeight: CGFloat = 0
    /// Where the window's top edge belongs: under the menu bar, as placed
    /// when the panel opens. Kept fixed whoever resizes the window.
    private var topEdge: CGFloat?
    /// Tests host the panel in an offscreen window, which never reports
    /// `.visible`; this lets them exercise the open path.
    static var treatOffscreenAsVisibleForTests = false

    private var observers: [NSObjectProtocol] = []
    private var resignRecheckTask: Task<Void, Never>?
    private weak var window: NSWindow?

    init(managesWindowFrame: Bool = true) {
        self.managesWindowFrame = managesWindowFrame
    }

    private static func computeIsVisible(for window: NSWindow) -> Bool {
        if treatOffscreenAsVisibleForTests { return true }
        return window.isVisible && (window.occlusionState.contains(.visible) || window.isKeyWindow)
    }

    func attach(to window: NSWindow) {
        guard self.window !== window else { return }
        detach()
        self.window = window
        let visible = Self.computeIsVisible(for: window)
        isVisible = visible
        topEdge = window.frame.maxY
        screenHeight = window.screen?.visibleFrame.height ?? screenHeight
        fitWindow()

        let refreshVisibility: @Sendable (Notification) -> Void = { [weak self, weak window] note in
            let name = note.name
            Task { @MainActor in
                guard let self, let window, self.window === window else { return }
                let nowVisible = Self.computeIsVisible(for: window)
                if self.isVisible != nowVisible {
                    self.isVisible = nowVisible
                }
                self.screenHeight = window.screen?.visibleFrame.height ?? self.screenHeight
                if nowVisible && self.managesWindowFrame {
                    self.topEdge = window.frame.maxY
                    self.fitWindow()
                }
                // NSWindow.isVisible is not KVO-compliant, and MenuBarExtra(.window)
                // can order out its window just after resigning key/active. Schedule a
                // short deferred recheck when it still reports visible at resign time.
                if name == NSWindow.didResignKeyNotification || name == NSApplication.didResignActiveNotification {
                    self.resignRecheckTask?.cancel()
                    self.resignRecheckTask = nil
                    if nowVisible {
                        self.resignRecheckTask = Task { @MainActor [weak self, weak window] in
                            try? await Task.sleep(nanoseconds: 50_000_000)
                            guard !Task.isCancelled,
                                  let self,
                                  let window,
                                  self.window === window else { return }
                            let rechecked = Self.computeIsVisible(for: window)
                            if self.isVisible != rechecked {
                                self.isVisible = rechecked
                            }
                            self.resignRecheckTask = nil
                        }
                    }
                } else if !nowVisible || name == NSWindow.didBecomeKeyNotification {
                    self.resignRecheckTask?.cancel()
                    self.resignRecheckTask = nil
                }
            }
        }

        for name in [
            NSWindow.didChangeOcclusionStateNotification,
            NSWindow.didBecomeKeyNotification,
            NSWindow.didResignKeyNotification,
        ] {
            observers.append(NotificationCenter.default.addObserver(
                forName: name,
                object: window,
                queue: .main,
                using: refreshVisibility
            ))
        }

        observers.append(NotificationCenter.default.addObserver(
            forName: NSApplication.didResignActiveNotification,
            object: nil,
            queue: .main,
            using: refreshVisibility
        ))

        observers.append(NotificationCenter.default.addObserver(
            forName: NSWindow.willCloseNotification,
            object: window,
            queue: .main
        ) { [weak self, weak window] _ in
            Task { @MainActor in
                guard let self, let window, self.window === window else { return }
                self.resignRecheckTask?.cancel()
                self.resignRecheckTask = nil
                self.isVisible = false
            }
        })

        guard managesWindowFrame else { return }

        // NSHostingView also resizes the window to its content, keeping the
        // bottom edge, which drops the top away from the menu bar. Whichever
        // resize lands last, put the top edge and the height back.
        observers.append(NotificationCenter.default.addObserver(
            forName: NSWindow.didResizeNotification, object: window, queue: .main
        ) { [weak self, weak window] _ in
            Task { @MainActor in
                guard let self, let window, self.window === window else { return }
                self.fitWindow()
            }
        })
        for name in [NSWindow.didChangeScreenNotification, NSApplication.didChangeScreenParametersNotification] {
            observers.append(NotificationCenter.default.addObserver(
                forName: name, object: name == NSWindow.didChangeScreenNotification ? window : nil, queue: .main
            ) { [weak self, weak window] _ in
                Task { @MainActor in
                    guard let self, let window, self.window === window else { return }
                    self.screenHeight = window.screen?.visibleFrame.height ?? self.screenHeight
                    let screenMaxY = window.screen?.visibleFrame.maxY ?? window.frame.maxY
                    if self.isVisible {
                        self.topEdge = screenMaxY
                    } else if let current = self.topEdge {
                        self.topEdge = min(current, screenMaxY)
                    } else {
                        self.topEdge = screenMaxY
                    }
                    self.fitWindow()
                }
            })
        }
    }

    /// Records the panel's measured height and sizes the window to it.
    func contentHeightChanged(_ height: CGFloat) {
        contentHeight = height
        fitWindow()
    }

    /// MenuBarExtra(.window) grows its window when the content grows but
    /// never shrinks it, and SwiftUI centres the smaller panel in the leftover
    /// space: empty bands above and below. So the window is sized here, to the
    /// panel's own height, keeping the top edge under the menu bar fixed.
    func fitWindow() {
        guard managesWindowFrame,
              isVisible,
              let window,
              !window.styleMask.contains(.titled),
              contentHeight > 0 else { return }
        let content = window.contentRect(forFrameRect: window.frame)
        let target = window.frameRect(forContentRect: NSRect(x: content.minX, y: content.minY,
                                                             width: content.width, height: contentHeight))
        let top = topEdge ?? window.frame.maxY
        var frame = window.frame
        guard abs(frame.height - target.height) > 0.5 || abs(frame.maxY - top) > 0.5 else { return }
        frame.size.height = target.height
        frame.origin.y = top - target.height
        window.setFrame(frame, display: true, animate: false)
    }

    func detach() {
        resignRecheckTask?.cancel()
        resignRecheckTask = nil
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        window = nil
    }

    deinit {
        resignRecheckTask?.cancel()
        observers.forEach(NotificationCenter.default.removeObserver)
    }
}

/// Zero-size, non-drawing hook into AppKit's window graph — finds the
/// NSWindow hosting the SwiftUI view it's attached to and hands it to
/// `PanelVisibility`. `updateNSView` re-attaches on every SwiftUI update
/// too, since the very first `makeNSView` call can race the view actually
/// being inserted into a window.
private final class VisibilityHookView: NSView {
    weak var visibility: PanelVisibility?

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard let visibility else { return }
        Task { @MainActor in
            if let window = self.window {
                visibility.attach(to: window)
            } else {
                visibility.detach()
            }
        }
    }
}

private struct WindowAccessor: NSViewRepresentable {
    let visibility: PanelVisibility

    func makeNSView(context: Context) -> VisibilityHookView {
        let view = VisibilityHookView(frame: .zero)
        view.visibility = visibility
        DispatchQueue.main.async { [weak view, weak visibility] in
            if let window = view?.window {
                visibility?.attach(to: window)
            }
        }
        return view
    }

    func updateNSView(_ nsView: VisibilityHookView, context: Context) {
        nsView.visibility = visibility
        if let window = nsView.window {
            visibility.attach(to: window)
        }
    }
}

extension View {
    /// Reports this view's hosting window's on-screen visibility into
    /// `visibility`. Attach once near the root of a scene's content.
    func trackPanelVisibility(_ visibility: PanelVisibility) -> some View {
        background(WindowAccessor(visibility: visibility))
    }
}
