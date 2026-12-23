import AppKit
import SwiftUI

struct ConnectionIssueView: View {
    let error: String
    let needsNodeSetup: Bool
    let isRetrying: Bool
    let retry: () -> Void

    @State private var nodeHint: String?
    @State private var copiedBrew = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 6) {
                Image(systemName: "bolt.trianglebadge.exclamationmark.fill")
                    .foregroundColor(.orange)
                    .font(.system(size: 12))
                Text(error)
                    .font(.system(size: 10, weight: .medium, design: .rounded))
                    .foregroundColor(.primary.opacity(0.8))
                    .fixedSize(horizontal: false, vertical: true)
            }
            if needsNodeSetup, let nodeHint {
                Text(nodeHint)
                    .font(.system(size: 9.5, design: .monospaced))
                    .foregroundColor(.primary.opacity(0.68))
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 12) {
                if needsNodeSetup {
                    Button("Install Node.js") {
                        NSWorkspace.shared.open(URL(string: "https://nodejs.org/en/download")!)
                    }
                    Button(copiedBrew ? "Copied!" : "brew install node") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString("brew install node", forType: .string)
                        copiedBrew = true
                    }
                    .help("Copy `brew install node` to the clipboard")
                }
                Button("Retry", action: retry).disabled(isRetrying)
            }
            .font(.system(size: 11, weight: .medium))
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: 10).fill(Color.orange.opacity(0.12)))
        .accessibilityElement(children: .contain)
        .onAppear {
            guard needsNodeSetup, nodeHint == nil else { return }
            if let detected = NodeToolchain.resolve() {
                nodeHint = "Detected binary: \(detected.node) (requires Node 22+)."
            } else {
                nodeHint = "No Node 22+ binary found in Homebrew, /usr/local/bin, or version managers."
            }
        }
        .task(id: copiedBrew) {
            guard copiedBrew else { return }
            try? await Task.sleep(for: .seconds(1.5))
            if !Task.isCancelled { copiedBrew = false }
        }
    }
}
