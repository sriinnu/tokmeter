// ResourceBundle.swift — Safe SPM resource bundle lookup across swift run,
// swift test, and packaged TokmeterBar.app bundles.

import AppKit
import Foundation

extension Bundle {
    /// Resolves the compiled TokmeterBar resource bundle whether running from
    /// an `.app` bundle (`Contents/Resources/TokmeterBar_TokmeterBar.bundle`),
    /// SwiftPM (`Bundle.module`), or tests.
    static let tokmeterResources: Bundle = {
        let bundleName = "TokmeterBar_TokmeterBar.bundle"
        if let appBundleURL = Bundle.main.resourceURL?.appendingPathComponent(bundleName),
           let appBundle = Bundle(url: appBundleURL) {
            return appBundle
        }
        return Bundle.module
    }()

    /// Loads an image resource from the compiled resource bundle if present.
    func tokmeterImage(named name: String, extensions: [String] = ["jpg", "jpeg", "heic", "png"]) -> NSImage? {
        for ext in extensions {
            if let url = url(forResource: name, withExtension: ext),
               let image = NSImage(contentsOf: url) {
                return image
            }
        }
        return nil
    }

    static var suryaGhatImage: NSImage? {
        tokmeterResources.tokmeterImage(named: "SuryaGhat")
    }

    static var somaLakeImage: NSImage? {
        tokmeterResources.tokmeterImage(named: "SomaLake")
    }
}
