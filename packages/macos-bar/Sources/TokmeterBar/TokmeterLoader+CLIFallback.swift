// TokmeterLoader+CLIFallback.swift — Offline path: when the daemon isn't
// running, the bar AUTO-STARTS the singleton daemon and reads from it over
// HTTP. It never spawns a per-fetch `tokmeter --json` scan — those cold-read
// the entire session history into memory (~2GB RSS each), and a stampede of
// them from the 30s poll (daily/models/sessions/signals/cross-tool…) used to
// exhaust RAM and panic the kernel.
//
// The only subprocesses the bar spawns are intentional one-shots:
//   • `tokmeter-mcp daemon start`   — singleton auto-start (debounced, idempotent)
//   • `tokmeter update`         — user-triggered pricing refresh
//   • `tokmeter install-cron`   — user-triggered cron install (in TokmeterLoader)
// All of them are bounded, single invocations — never one-per-fetch.

import Foundation

extension TokmeterLoader {

    func recordConnectionFailure(_ error: Error) {
        isDaemonAlive = false
        isDaemonDelayed = false
        consecutiveTimeouts = 0
        catchupProgress = nil
        needsNodeSetup = false
        isWarming = false
        hasFreshData = false
        liveContextFillPct = nil
        blockPct = nil
        partialStaleSections = []
        lastError = error.localizedDescription
    }

    /// Called when `/api/quick` hits its HTTP timeout. A live daemon stalled
    /// under heavy load is NOT offline — keep cached numbers visible and mark
    /// the service busy instead of wiping to "Usage service offline".
    func handleDaemonTimeout() async {
        consecutiveTimeouts += 1
        if hasFreshData || client.isDaemonRunning {
            if !isDaemonAlive { isDaemonAlive = true }
            if !isDaemonDelayed { isDaemonDelayed = true }
            if needsNodeSetup { needsNodeSetup = false }
            if hasFreshData {
                if lastError != nil { lastError = nil }
            } else {
                isWarming = consecutiveTimeouts < 3
                if consecutiveTimeouts >= 3 {
                    lastError = DaemonError.timedOut.localizedDescription
                }
            }
        } else {
            await handleDaemonOffline()
        }
    }

    // ─── Daemon offline handler (no CLI scan, ever) ──────────────────

    /// Called from `loadData()` when the daemon HTTP endpoint is unreachable.
    /// Starts the singleton daemon once and presents a warming skeleton —
    /// the next 30s poll tick reads real numbers over HTTP once the daemon
    /// is up. Cheap disk-derived footer state (pricing mtime, cron install)
    /// is still surfaced so the badges stay honest while the daemon warms.
    func handleDaemonOffline() async {
        self.isDaemonAlive = false
        self.isDaemonDelayed = false
        self.consecutiveTimeouts = 0
        self.catchupProgress = nil
        self.hasFreshData = false
        self.partialStaleSections = []
        // Keep a failed start's reason on screen. Clearing it every tick made
        // the UI flicker between the error and "warming" while nothing was
        // actually starting; the banner only renders when not warming.
        self.lastError = daemonStartError
        self.isWarming = daemonStartError == nil
        // Clear the live menubar-color inputs: with the daemon down we have no
        // fresh reading, and both ride the daemon's /api/quick — leaving them
        // would keep the menubar showing a stale color/% (a "live" lie) until
        // the daemon comes back. Cleared → menubarBand falls back to neutral.
        self.liveContextFillPct = nil
        self.blockPct = nil
        applyOfflinePricingAndCronStatus()
        ensureDaemonStarted()
    }

    /// Spawn `tokmeter-mcp daemon start` exactly once, detached. The daemon CLI
    /// itself enforces a PID singleton (it no-ops with "already running" if a
    /// live daemon exists), so the worst case from a redundant call is a quick
    /// no-op child. We still debounce with `isStartingDaemon` so concurrent
    /// poll ticks / fetches can't fork a burst of starts. The flag clears when
    /// the start subprocess returns (the detached child exits immediately
    /// after forking the real daemon).
    ///
    /// Backoff: `daemon start` exits 0 as soon as it forks, so a daemon that
    /// crash-loops (or can't bind its port) looked like a success and the bar
    /// spawned node/npx on every poll tick — every 5s at the minimum refresh,
    /// forever. Each attempt now pushes the next one out (15s doubling, capped
    /// at 5 min) until a read succeeds and loadData() resets the counter.
    /// `force` is for explicit user actions, which always run immediately.
    func ensureDaemonStarted(force: Bool = false) {
        guard !isStartingDaemon else { return }
        if force {
            daemonStartAttempts = 0
            daemonStartError = nil
        } else if Date() < nextDaemonStartAllowedAt {
            return
        }
        let candidates = NodeToolchain.candidates()
        guard !candidates.isEmpty else {
            self.lastError =
                "Install Node.js 22 or later, then choose Retry. Tokmeter needs Node to run its local usage service."
            self.isWarming = false
            self.hasFreshData = false
            self.needsNodeSetup = true
            return
        }
        needsNodeSetup = false
        isStartingDaemon = true
        daemonStartAttempts += 1
        let backoff = min(Self.daemonStartBackoffCap, 15 * pow(2, Double(daemonStartAttempts - 1)))
        nextDaemonStartAllowedAt = Date().addingTimeInterval(backoff)
        Task { [weak self] in
            guard let self else { return }
            defer { self.isStartingDaemon = false }
            do {
                guard let toolchain = await NodeToolchain.firstSupported(
                    candidates: candidates, environment: ProcessInfo.processInfo.environment) else {
                    self.needsNodeSetup = true
                    throw DaemonError.networkError("No working Node.js 22 or later was found. Update Node and choose Retry.")
                }
                // `daemon start` forks a detached child and returns fast; the
                // child becomes the long-lived daemon. This invocation never
                // scans — it just launches (or no-ops on) the singleton.
                _ = try await self.runProcess(
                    executable: toolchain.npx,
                    arguments: NodeToolchain.daemonArguments(version: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String),
                    timeout: 120
                )
                self.eventStream?.reconnectNow()
                self.cancelRecoveryRetry()
                await self.reloadAfterChange()
            } catch {
                let message = "Couldn't start the usage service: \(error.localizedDescription)"
                self.daemonStartError = message
                self.lastError = message
                self.isWarming = false
                self.hasFreshData = false
            }
        }
    }

    /// User-triggered Start (the footer control). Mirrors the offline
    /// auto-start but gives immediate warming feedback and refreshes once up.
    func startDaemonFromUI() {
        isWarming = true
        ensureDaemonStarted(force: true)
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: 1_400_000_000)
            await self?.reloadAfterChange()
        }
    }

    /// User-triggered Restart. Runs `daemon restart` — a launchd kickstart when
    /// the agent supervises it, otherwise a clean stop+start — then refreshes.
    func restartDaemon() {
        guard !isStartingDaemon else { return }
        daemonStartAttempts = 0
        daemonStartError = nil
        let candidates = NodeToolchain.candidates()
        guard !candidates.isEmpty else {
            self.needsNodeSetup = true
            self.lastError =
                "Install Node.js 22 or later, then choose Retry. Tokmeter needs Node to run its local usage service."
            return
        }
        needsNodeSetup = false
        isStartingDaemon = true
        Task { [weak self] in
            guard let self else { return }
            defer { self.isStartingDaemon = false }
            do {
                guard let toolchain = await NodeToolchain.firstSupported(
                    candidates: candidates, environment: ProcessInfo.processInfo.environment) else {
                    self.needsNodeSetup = true
                    throw DaemonError.networkError("No working Node.js 22 or later was found. Update Node and choose Retry.")
                }
                _ = try await self.runProcess(
                    executable: toolchain.npx,
                    arguments: NodeToolchain.daemonArguments(
                        version: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String,
                        subcommand: "restart"),
                    timeout: 120
                )
                self.eventStream?.reconnectNow()
                await self.reloadAfterChange()
            } catch {
                self.lastError = "Couldn't restart the usage service: \(error.localizedDescription)"
            }
        }
    }

    // ─── Pricing refresh via CLI (user-triggered, one-shot) ──────────

    func refreshPricingViaCLI() async {
        let candidates = NodeToolchain.candidates()
        guard let toolchain = await NodeToolchain.firstSupported(
            candidates: candidates, environment: ProcessInfo.processInfo.environment) else {
            pricingRefreshError =
                "No working Node.js 22 or later was found — run `tokmeter update` manually."
            return
        }
        do {
            _ = try await runProcess(executable: toolchain.npx,
                                     arguments: NodeToolchain.cliArguments(version: NodeToolchain.appVersion, subcommand: "update"),
                                     timeout: 30)
            await reloadAfterChange()
        } catch {
            pricingRefreshError = "Pricing update failed: \(error.localizedDescription)"
        }
    }

    // ─── Offline status (no daemon) ──────────────────────────────────

    /// Mirror of /api/pricing-status + /api/cron-status, computed from disk
    /// when the daemon isn't running. These are cheap stat() calls — no scan.
    /// Log parsing (lastRunOk / lastRunTail) stays daemon-side — when the
    /// daemon's dead we just expose install state + 0 last-run.
    func applyOfflinePricingAndCronStatus() {
        let fm = FileManager.default
        let home = NSHomeDirectory()

        let registryPath = home + "/.kosha/registry.json"
        if let attrs = try? fm.attributesOfItem(atPath: registryPath),
           let modified = attrs[.modificationDate] as? Date {
            self.pricingMtime = modified.timeIntervalSince1970 * 1000
        } else {
            self.pricingMtime = 0
        }

        let plistPath = home + "/Library/LaunchAgents/com.sriinnu.tokmeter.daily.plist"
        let installed = fm.fileExists(atPath: plistPath)
        self.cronStatus = CronStatus(
            installed: installed,
            lastRunMtime: 0,
            lastRunOk: nil,
            lastRunTail: ""
        )
    }

    // ─── Subprocess runner ───────────────────────────────────────────

    func runProcess(executable: String, arguments: [String], timeout: TimeInterval) async throws -> String {
        let toolchain = NodeToolchain(binDirectory: URL(fileURLWithPath: executable).deletingLastPathComponent().path)
        return try await SubprocessRunner.run(
            executable: executable, arguments: arguments,
            environment: toolchain.environment(base: ProcessInfo.processInfo.environment), timeout: timeout
        )
    }
}
