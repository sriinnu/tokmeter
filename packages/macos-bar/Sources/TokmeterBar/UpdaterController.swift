// UpdaterController.swift — Sparkle integration.
//
// Wraps Sparkle's SPUStandardUpdaterController so the SwiftUI app can:
//   - Check for updates automatically on launch + every 24h
//   - Surface a "Check for Updates…" menu item that the user can trigger
//   - Display a "new version available" dialog with release notes
//
// Sparkle reads its config from Info.plist:
//   SUFeedURL    — URL to the appcast.xml on your release server
//   SUPublicEDKey — public half of the EdDSA keypair (private half signs releases)
//
// The bundle.sh script writes those keys for you. See RELEASE.md.

import Combine
import Foundation
import Sparkle
import SwiftUI

@MainActor
final class UpdaterController: ObservableObject {
    /// The actual Sparkle controller. Held strong so its lifecycle matches the app.
    let updater: SPUStandardUpdaterController

    /// Published so the SwiftUI button can disable while a check is in flight.
    /// Initialised true (the natural state) and updated from Sparkle's KVO
    /// publisher — without a true initial value the button flickers disabled
    /// for a frame when the popover first opens.
    @Published var canCheckForUpdates: Bool = true
    private let feedConfigured: Bool

    static func hasConfiguredFeed(in bundle: Bundle = .main) -> Bool {
        guard let raw = bundle.object(forInfoDictionaryKey: "SUFeedURL") as? String else {
            return false
        }
        return !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    init(startingUpdater: Bool = true, bundle: Bundle = .main) {
        let hasFeed = Self.hasConfiguredFeed(in: bundle)
        self.feedConfigured = hasFeed
        // Only start Sparkle when SUFeedURL is present in Info.plist; local dev
        // builds omit it so Sparkle doesn't surface a missing-SUFeedURL alert.
        // updaterDelegate: nil — we accept all of Sparkle's defaults.
        // userDriverDelegate: nil — we use the default UI for prompts.
        self.updater = SPUStandardUpdaterController(
            startingUpdater: startingUpdater && hasFeed,
            updaterDelegate: nil,
            userDriverDelegate: nil
        )
        if hasFeed {
            // Seed the published property from Sparkle's actual current state,
            // then keep it in sync via the KVO publisher.
            self.canCheckForUpdates = self.updater.updater.canCheckForUpdates
            self.updater.updater.publisher(for: \.canCheckForUpdates)
                .receive(on: DispatchQueue.main)
                .assign(to: &$canCheckForUpdates)
        } else {
            self.canCheckForUpdates = false
        }
    }

    /// Trigger a manual update check from a SwiftUI button.
    func checkForUpdates() {
        guard feedConfigured else { return }
        updater.checkForUpdates(nil)
    }
}
