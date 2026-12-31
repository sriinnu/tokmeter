import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectDoctorReport, formatDoctorReport } from "./doctor.js";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokmeter-doctor-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("tokmeter doctor", () => {
  it("flags Node < 22 as fail, 22.12 as warn, and 22.16 as ok", async () => {
    const home = makeTempHome();
    const probe = async () => "ready" as const;

    const failReport = await collectDoctorReport({
      homeDir: home,
      nodeVersion: "v20.19.0",
      platform: "darwin",
      probeDaemon: probe,
    });
    expect(failReport.checks.find((c) => c.id === "node-runtime")?.status).toBe("fail");
    expect(failReport.overallStatus).toBe("fail");

    const warnReport = await collectDoctorReport({
      homeDir: home,
      nodeVersion: "v22.12.0",
      platform: "darwin",
      probeDaemon: probe,
    });
    expect(warnReport.checks.find((c) => c.id === "node-runtime")?.status).toBe("warn");

    const okReport = await collectDoctorReport({
      homeDir: home,
      nodeVersion: "v22.16.0",
      platform: "darwin",
      probeDaemon: probe,
    });
    expect(okReport.checks.find((c) => c.id === "node-runtime")?.status).toBe("ok");
  });

  it("checks daemon token permissions without ever exposing secret content", async () => {
    const home = makeTempHome();
    const daemonDir = join(home, ".tokmeter", "daemon");
    mkdirSync(daemonDir, { recursive: true });
    const tokenPath = join(daemonDir, "daemon.token");
    const fixtureValue = "ab".repeat(32);
    writeFileSync(tokenPath, fixtureValue, "utf8");
    const report = await collectDoctorReport({
      homeDir: home,
      nodeVersion: "v22.16.0",
      platform: "win32",
      probeDaemon: async () => "ready",
    });
    expect(report.checks.find((c) => c.id === "daemon")?.status).toBe("ok");
    expect(report.checks.find((c) => c.id === "daemon")?.detail).toContain("token present");
    expect(JSON.stringify(report)).not.toContain(fixtureValue);
    expect(formatDoctorReport(report)).not.toContain(fixtureValue);

    if (process.platform !== "win32") {
      chmodSync(tokenPath, 0o644);
      const warnReport = await collectDoctorReport({
        homeDir: home,
        nodeVersion: "v22.16.0",
        platform: "linux",
        probeDaemon: async () => "ready",
      });
      const daemonCheck = warnReport.checks.find((c) => c.id === "daemon");
      expect(daemonCheck?.status).toBe("warn");
      expect(daemonCheck?.detail).toContain("0644");
      expect(JSON.stringify(warnReport)).not.toContain(fixtureValue);
      expect(formatDoctorReport(warnReport)).not.toContain(fixtureValue);

      chmodSync(tokenPath, 0o600);
      const fixedReport = await collectDoctorReport({
        homeDir: home,
        nodeVersion: "v22.16.0",
        platform: "linux",
        probeDaemon: async () => "ready",
      });
      expect(fixedReport.checks.find((c) => c.id === "daemon")?.status).toBe("ok");
      expect(JSON.stringify(fixedReport)).not.toContain(fixtureValue);
    }
  });

  it("detects macOS LaunchAgent ProcessType Background warning and fresh/stale kosha pricing", async () => {
    const home = makeTempHome();
    const now = Date.parse("2026-12-31T12:00:00Z");

    const launchAgents = join(home, "Library", "LaunchAgents");
    mkdirSync(launchAgents, { recursive: true });
    writeFileSync(
      join(launchAgents, "com.tokmeter.daemon.plist"),
      "<plist><dict><key>ProcessType</key><string>Background</string></dict></plist>",
      "utf8"
    );

    const daemonDir = join(home, ".tokmeter", "daemon");
    mkdirSync(daemonDir, { recursive: true });
    const tokenPath = join(daemonDir, "daemon.token");
    writeFileSync(tokenPath, "0".repeat(64), "utf8");
    chmodSync(tokenPath, 0o600);

    const koshaDir = join(home, ".kosha");
    mkdirSync(koshaDir, { recursive: true });
    const registry = join(koshaDir, "registry.json");
    writeFileSync(registry, "{}", "utf8");
    const staleDate = new Date(now - 30 * 3_600_000);
    utimesSync(registry, staleDate, staleDate);

    const report = await collectDoctorReport({
      homeDir: home,
      nodeVersion: "v22.16.0",
      platform: "darwin",
      now,
      probeDaemon: async () => "ready",
    });

    expect(report.checks.find((c) => c.id === "daemon")?.status).toBe("warn");
    expect(report.checks.find((c) => c.id === "daemon")?.detail).toContain("Background");
    expect(report.checks.find((c) => c.id === "pricing")?.status).toBe("warn");
    expect(report.checks.find((c) => c.id === "pricing")?.summary).toContain("Stale");

    const freshDate = new Date(now - 2 * 3_600_000);
    utimesSync(registry, freshDate, freshDate);
    const freshReport = await collectDoctorReport({
      homeDir: home,
      nodeVersion: "v22.16.0",
      platform: "darwin",
      now,
      probeDaemon: async () => "ready",
    });
    expect(freshReport.checks.find((c) => c.id === "pricing")?.status).toBe("ok");
  });

  it("reports agents, relay sealed days, and Claude statusline integration", async () => {
    const home = makeTempHome();
    mkdirSync(join(home, ".claude", "projects"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ statusLine: { command: "tokmeter-mcp statusline" } }),
      "utf8"
    );
    const aggregates = join(home, ".cache", "tokmeter", "aggregates");
    mkdirSync(aggregates, { recursive: true });
    writeFileSync(join(aggregates, "2026-12-30.json"), "{}", "utf8");

    const report = await collectDoctorReport({
      homeDir: home,
      nodeVersion: "v22.16.0",
      platform: "darwin",
      now: Date.parse("2026-12-31T12:00:00Z"),
      probeDaemon: async () => "down",
    });

    expect(report.checks.find((c) => c.id === "agents")?.status).toBe("ok");
    expect(report.checks.find((c) => c.id === "relay")?.summary).toContain("1 sealed day(s)");
    expect(report.checks.find((c) => c.id === "integrations")?.summary).toContain(
      "claude-statusline wired"
    );
    expect(formatDoctorReport(report)).toContain("tokmeter doctor (darwin)");
  });
});
