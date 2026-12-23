// swift-tools-version:5.9
//
// TokmeterBar — macOS menubar companion for the Tokmeter daemon.
//
// Quick start:
//   swift build -c release        # build only
//   ./bundle.sh                   # build + ad-hoc bundle (dev)
//   ./bundle.sh --signed          # Developer ID signed (needs DEV_ID env)
//   ./bundle.sh --release         # signed + notarized + appcast (full release)
//
// The resulting binary connects to the Tokmeter daemon's HTTP REST API on
// localhost:9877. The daemon must be running:
//   tokmeter-mcp daemon start
//
// Auto-updates are powered by Sparkle 2.x. See RELEASE.md for the full
// release flow including notarization and appcast signing.

import PackageDescription

let package = Package(
    name: "TokmeterBar",
    platforms: [
        .macOS(.v14),
    ],
    products: [
        .executable(name: "TokmeterBar", targets: ["TokmeterBar"]),
    ],
    dependencies: [
        // Sparkle 2.x — auto-update framework for macOS apps.
        // Pinned to the 2.x major to avoid breaking API changes. Floor 2.10.0:
        // bundle.sh sets SURequireSignedFeed (Sparkle 2.9+) and
        // SUVerifyUpdateBeforeExtraction (2.7+); an older Sparkle would
        // silently ignore both. Package.resolved pins the exact release.
        .package(url: "https://github.com/sparkle-project/Sparkle", from: "2.10.0"),
    ],
    targets: [
        .executableTarget(
            name: "TokmeterBar",
            dependencies: [
                .product(name: "Sparkle", package: "Sparkle"),
            ],
            path: "Sources/TokmeterBar",
            resources: [
                .process("Resources"),
            ]
        ),
        .testTarget(
            name: "TokmeterBarTests",
            dependencies: ["TokmeterBar"],
            path: "Tests/TokmeterBarTests"
        ),
    ]
)
