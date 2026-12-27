import { describe, expect, test } from "vitest";
import { renderAgentPlist } from "./launchd.js";

const plist = renderAgentPlist({
  nodePath: "/opt/homebrew/bin/node",
  cliEntry: "/tmp/tokmeter/cli.js",
  heapMb: 6144,
  logDir: "/tmp/tokmeter-logs",
});

describe("renderAgentPlist", () => {
  test("the daemon runs at Interactive priority, not launchd's throttled Background or Standard tiers", () => {
    // Both Background and Standard LaunchAgents get throttled to Utility QoS
    // (PRI 20T) under load, starving /api/ready, statusline, and TokmeterBar.
    expect(plist).toMatch(/<key>ProcessType<\/key>\s*<string>Interactive<\/string>/);
    expect(plist).not.toContain("<string>Background</string>");
    expect(plist).not.toContain("<string>Standard</string>");
  });

  test("a clean exit is not respawned, so a port collision can't loop", () => {
    expect(plist).toMatch(/<key>SuccessfulExit<\/key>\s*<false\/>/);
  });
});
