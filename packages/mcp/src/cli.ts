#!/usr/bin/env node
/**
 * @sriinnu/tokmeter-mcp — CLI entry point.
 *
 * Subcommands:
 *   tokmeter-mcp                        Start live TUI dashboard (default)
 *   tokmeter-mcp live                   Start live TUI dashboard
 *   tokmeter-mcp serve|mcp              Start MCP server (stdio transport)
 *   tokmeter-mcp statusline|status      Statusline mode (stdin or --ambient/--watch)
 *   tokmeter-mcp slash <cmd>            Zero-token 66-col card (cockpit|why|quota|live|routes|digest|statusline|doctor)
 *   tokmeter-mcp daemon start           Start cross-provider aggregation daemon
 *   tokmeter-mcp daemon stop            Stop the daemon
 *   tokmeter-mcp daemon status          Check daemon status
 *   tokmeter-mcp daemon restart         Restart the daemon
 *   tokmeter-mcp daemon install-agent   Install the launchd agent (macOS)
 *   tokmeter-mcp daemon uninstall-agent Remove the launchd agent
 *   tokmeter-mcp install-statusline     Install statusline hook for ALL editors
 *   tokmeter-mcp install-mcp            Install MCP server for ALL editors
 *   tokmeter-mcp install-plugin         Install /tokmeter slash command + statusline snippets
 *   tokmeter-mcp uninstall-plugin       Remove /tokmeter slash command files
 *   tokmeter-mcp snippets               Print tmux / Zellij / Starship / terminal title snippets
 *   tokmeter-mcp install-all|restore    Restore everything — statusline + MCP
 *   tokmeter-mcp uninstall-statusline   Remove statusline hook from all editors
 *   tokmeter-mcp uninstall-mcp          Remove MCP server from all editors
 *   tokmeter-mcp uninstall-hooks        Remove guard hooks older releases added
 *   tokmeter-mcp editors                List all supported editors
 *   tokmeter-mcp help                   Show usage instructions
 */

// Process-level error handlers — statusline must fail silently since editors
// expect stdout output, not stderr crashes. Other commands can be noisy.
// NOTE: import the constant from formatter so we don't drift two copies.
import { isDaemonChildEnv } from "./daemon/compat-names.js";

// Keep FALLBACK_STATUSLINE zero-dep so the statusline hot path never loads
// chalk or the @sriinnu/tokmeter barrel before printing its line.
const FALLBACK_STATUSLINE = "【♾️】 tokmeter";

const isStatusline = ["statusline", "status"].includes(process.argv[2] ?? "");
// The detached/launchd daemon child runs in the foreground with this env flag
// set (see server.ts). It's a long-lived singleton, so its crash policy
// differs from one-shot CLI commands: a recoverable throw must not silently
// take it down (that's the "offline" class of bug).
const isDaemonChild = process.argv[2] === "daemon" && isDaemonChildEnv();

process.on("unhandledRejection", (reason) => {
  if (isStatusline) {
    try {
      process.stdout.write(FALLBACK_STATUSLINE);
    } catch {}
    process.exit(0);
  }
  // A rejected promise (a dropped kosha fetch, a client socket reset) doesn't
  // corrupt process state — the daemon logs it and keeps serving instead of
  // dying. launchd is the backstop for states we genuinely can't recover.
  if (isDaemonChild) {
    console.error("[daemon] unhandled rejection (continuing):", reason);
    return;
  }
  console.error("Unhandled rejection:", reason);
  process.exit(1);
});

process.on("uncaughtException", (error) => {
  if (isStatusline) {
    try {
      process.stdout.write(FALLBACK_STATUSLINE);
    } catch {}
    process.exit(0);
  }
  // Unlike a rejection, an uncaught *exception* can leave V8 state
  // inconsistent, so we don't limp on. Exit cleanly and let launchd respawn
  // within ~1s; the daemon cold-starts and gap-fills from sealed aggregates +
  // JSONL, so no usage data is lost across the blip.
  if (isDaemonChild) {
    console.error("[daemon] uncaught exception, exiting for respawn:", error);
    process.exit(1);
  }
  console.error("Uncaught exception:", error);
  process.exit(1);
});

// Force chalk to output ANSI colors even when stdout is not a TTY.
// The statusline runs as a subprocess hook (stdout → Claude Code, not a terminal),
// so chalk's auto-detection strips colors. FORCE_COLOR makes them always emit —
// unless the user set NO_COLOR or their own FORCE_COLOR, which must win, or the
// terminal says it is dumb.
if (process.env.FORCE_COLOR === undefined && !process.env.NO_COLOR && process.env.TERM !== "dumb") {
  process.env.FORCE_COLOR = "3";
}

const command = process.argv[2] ?? "live";

switch (command) {
  case "live": {
    const { startLive } = await import("./live.js");
    await startLive();
    break;
  }

  case "serve":
  case "mcp": {
    const { startServer } = await import("./server.js");
    await startServer();
    break;
  }

  case "statusline":
  case "status": {
    try {
      const { runStatusline } = await import("./statusline.js");
      await runStatusline(process.argv.slice(3));
      // runStatusline() exits in its own finally once output drains; this is a
      // belt-and-suspenders exit for the rare path where it returns without
      // exiting (e.g. a future refactor). The statusline must NEVER linger.
      process.exit(0);
    } catch {
      try {
        process.stdout.write(FALLBACK_STATUSLINE);
      } catch {}
      process.exit(0);
    }
    break;
  }

  case "slash": {
    const { runSlashCommand } = await import("./slash.js");
    await runSlashCommand(process.argv[3], process.argv.slice(4));
    break;
  }

  case "install-plugin":
  case "plugin-install": {
    const { installPlugin } = await import("./installer.js");
    const targetEditors = process.argv.slice(3);
    installPlugin({ editors: targetEditors.length > 0 ? targetEditors : undefined });
    break;
  }

  case "uninstall-plugin":
  case "plugin-uninstall": {
    const { uninstallPlugin } = await import("./installer.js");
    uninstallPlugin();
    break;
  }

  case "snippets": {
    const { formatStatuslineSnippets } = await import("./installer.js");
    console.log(formatStatuslineSnippets());
    break;
  }

  case "install-statusline":
  case "statusline-install": {
    const { installStatusline } = await import("./installer.js");
    const targetEditors = process.argv.slice(3);
    installStatusline(targetEditors.length > 0 ? targetEditors : undefined);
    break;
  }

  case "install-mcp":
  case "mcp-install": {
    const { installMCP } = await import("./installer.js");
    const targetEditors = process.argv.slice(3);
    installMCP(targetEditors.length > 0 ? targetEditors : undefined);
    break;
  }

  case "uninstall-statusline":
  case "statusline-uninstall": {
    const { uninstallStatusline } = await import("./installer.js");
    const targetEditors = process.argv.slice(3);
    uninstallStatusline(targetEditors.length > 0 ? targetEditors : undefined);
    break;
  }

  case "uninstall-mcp":
  case "mcp-uninstall": {
    const { uninstallMCP } = await import("./installer.js");
    const targetEditors = process.argv.slice(3);
    uninstallMCP(targetEditors.length > 0 ? targetEditors : undefined);
    break;
  }

  case "install-hooks":
  case "hooks-install": {
    const { installHooks } = await import("./installer.js");
    installHooks();
    break;
  }

  case "uninstall-hooks":
  case "hooks-uninstall": {
    const { uninstallHooks } = await import("./installer.js");
    uninstallHooks();
    break;
  }

  case "install-all":
  case "restore": {
    const { installAll } = await import("./installer.js");
    installAll();
    break;
  }

  case "editors": {
    const { listEditors } = await import("./installer.js");
    listEditors();
    break;
  }

  case "daemon": {
    const { runDaemonCLI } = await import("./daemon/server.js");
    const daemonCmd = process.argv[3] ?? "status";
    await runDaemonCLI(daemonCmd);
    break;
  }

  case "--version":
  case "-v": {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const pkg = new URL("../package.json", import.meta.url);
    console.log(JSON.parse(readFileSync(fileURLToPath(pkg), "utf-8")).version);
    break;
  }

  case "help":
  case "--help":
  case "-h":
    await printHelp();
    break;

  default: {
    const { C } = await import("./formatter.js");
    console.error(C.danger(`Unknown command: ${command}\n`));
    await printHelp();
    process.exit(1);
  }
}

// ─── Help ───────────────────────────────────────────────────────────

async function printHelp(): Promise<void> {
  const { C } = await import("./formatter.js");
  const b = C.bold;
  const d = C.dim;
  const t = C.title;
  const a = C.accent;

  console.log(`
${t("【♾️】 tokmeter  @sriinnu/tokmeter-mcp")} ${d("— token observatory for AI coding agents")}

${b("USAGE")}
  ${a("tokmeter-mcp")} ${d("[command]")}

${b("COMMANDS")}
  ${a("live")}              Start the live TUI dashboard ${d("(default)")}
  ${a("serve, mcp")}        Start MCP server via stdio transport
  ${a("statusline")}        Claude Code / multi-CLI statusline (--ambient --watch --style)
  ${a("status")}            Alias for statusline
  ${a("slash <cmd>")}       Render a 66-col /tokmeter card (cockpit|why|quota|live|routes|digest|statusline|doctor)
  ${a("daemon start")}      Start cross-provider aggregation daemon
  ${a("daemon stop")}       Stop the daemon
  ${a("daemon status")}     Check daemon status
  ${a("daemon restart")}    Restart the daemon
  ${a("daemon install-agent")} Keep it running: launchd agent, starts at login (macOS)
  ${a("daemon uninstall-agent")} Remove the launchd agent
  ${a("install-statusline")} Install statusline hook for ALL editors
  ${a("install-mcp")}       Install MCP server for ALL editors
  ${a("install-plugin")}    Install /tokmeter slash command + multi-CLI snippets
  ${a("uninstall-plugin")}  Remove /tokmeter slash command files
  ${a("snippets")}          Print tmux / Zellij / Starship / title snippets
  ${a("install-all")}       Restore everything — statusline + MCP
  ${a("uninstall-statusline")} Remove statusline hook from all editors
  ${a("uninstall-mcp")}     Remove MCP server from all editors
  ${a("uninstall-hooks")}   Remove guard hooks older releases added
  ${a("editors")}           List all supported editors
  ${a("help")}              Show this help message
  ${a("--version")}         Print the installed version

${b("DAEMON — Cross-Provider Aggregation")}
  The daemon enables real-time aggregation across multiple AI coding assistants.
  When running, the statusline shows both your session AND totals from all
  open windows (Claude Code, Cursor, Codex, etc.)

  ${d("# Start the daemon")}
  ${a("tokmeter-mcp daemon start")}

  ${d("# Check if running")}
  ${a("tokmeter-mcp daemon status")}

  ${d("# Stop the daemon")}
  ${a("tokmeter-mcp daemon stop")}

${b("SUPPORTED EDITORS")}
  Claude Code, OpenCode, Codex, Cursor, Windsurf, Zed, VS Code Copilot

${b("INSTALL EXAMPLES")}
  ${d("# Install statusline for ALL editors")}
  ${a("tokmeter-mcp install-statusline")}

  ${d("# Install MCP for ALL editors")}
  ${a("tokmeter-mcp install-mcp")}

  ${d("# Install for specific editor(s)")}
  ${a("tokmeter-mcp install-statusline claude opencode")}

${b("MCP TOOLS")}
  When running as an MCP server, tokmeter-mcp exposes these tools:

  Start with ${a("tokmeter_pulse")}. Every tool is read-only; deleting stays in ${a("tokmeter cleanup")}.

  ${d("Overview   ")} ${a("tokmeter_pulse, tokmeter_digest, tokmeter_timeline, tokmeter_heatmap, tokmeter_streaks")}
  ${d("Breakdowns ")} ${a("tokmeter_models, tokmeter_providers, tokmeter_projects, tokmeter_search")}
  ${d("Analysis   ")} ${a("tokmeter_compare, tokmeter_forecast, tokmeter_efficiency, tokmeter_leaderboard, tokmeter_anomaly, tokmeter_cache_efficiency")}
  ${d("Advice     ")} ${a("tokmeter_model_advisor, tokmeter_cost_optimization_tips, tokmeter_budget, tokmeter_budget_alert")}
  ${d("Data       ")} ${a("tokmeter_export, tokmeter_backups, tokmeter_cleanup_preview")}

${d("docs: https://github.com/sriinnu/tokmeter")}
`);
}
