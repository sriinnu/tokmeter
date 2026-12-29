# tokmeter-mcp

[![sriinnu/tokmeter MCP server](https://glama.ai/mcp/servers/sriinnu/tokmeter/badges/score.svg)](https://glama.ai/mcp/servers/sriinnu/tokmeter)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-sriinnu-tokmeter-5323003d/badge.svg)](https://www.tensorblock.co/mcp/servers/github-sriinnu-tokmeter-5323003d)


`@sriinnu/tokmeter-mcp` provides an MCP server for usage queries, a local aggregation daemon, a live terminal UI, and editor statusline hooks.

Pairs with [`@sriinnu/tokmeter`](https://www.npmjs.com/package/@sriinnu/tokmeter) for the core parsing engine. Works with Claude Code, Cursor, OpenCode, Codex CLI, Windsurf, Zed, VS Code Copilot, and more. No telemetry, no analytics, no crash reports, and no account — your usage data stays on your machine (see [Security and privacy](https://github.com/sriinnu/tokmeter/blob/main/docs/security.md)).

## Install

```bash
npm install -g @sriinnu/tokmeter-mcp
```

Or run directly:

```bash
npx @sriinnu/tokmeter-mcp
```

## Commands

| Command                           | Description                                 |
| --------------------------------- | ------------------------------------------- |
| `tokmeter-mcp`                         | Start live TUI dashboard (default)          |
| `tokmeter-mcp live`                    | Start live TUI dashboard                    |
| `tokmeter-mcp serve`                   | Start MCP server (stdio transport)          |
| `tokmeter-mcp statusline`              | Statusline mode for editor hooks            |
| `tokmeter-mcp daemon start`            | Start cross-provider aggregation daemon     |
| `tokmeter-mcp daemon stop`             | Stop the daemon                             |
| `tokmeter-mcp daemon status`           | Check daemon status                         |
| `tokmeter-mcp daemon restart`          | Restart the daemon                          |
| `tokmeter-mcp daemon install-agent`    | Keep it running via a launchd agent (macOS) |
| `tokmeter-mcp daemon uninstall-agent`  | Remove the launchd agent                    |
| `tokmeter-mcp slash <cmd>`             | Run a slash-style summary command           |
| `tokmeter-mcp install-statusline`      | Install statusline hook for all editors     |
| `tokmeter-mcp install-mcp`             | Install MCP server for all editors          |
| `tokmeter-mcp install-plugin`          | Install the Claude Code plugin              |
| `tokmeter-mcp uninstall-plugin`        | Remove the Claude Code plugin               |
| `tokmeter-mcp install-all`             | Restore everything — statusline + MCP       |
| `tokmeter-mcp uninstall-statusline`, `uninstall-mcp` | Remove what the installers added |
| `tokmeter-mcp uninstall-hooks`         | Remove guard hooks a release ≤ 1.19.3 added |
| `tokmeter-mcp editors`                 | List all supported editors                  |

## Usage

### Live Dashboard

```bash
# Launch the live terminal UI
tokmeter-mcp live
```

Interactive terminal dashboard with live-updating token counts, cost breakdowns, and sparkline trends. Refreshes automatically as sessions change.

### MCP Server

```bash
# Start as MCP server (stdio transport for editor integration)
tokmeter-mcp serve
```

#### MCP Configuration

For Claude Code, register it with the `claude` CLI:

```bash
claude mcp add tokmeter --scope user -- npx -y @sriinnu/tokmeter-mcp serve
```

For other clients, add this to the client's MCP settings file. The `serve`
argument is required; without it the package starts the terminal dashboard.

```json
{
  "mcpServers": {
    "tokmeter": {
      "command": "npx",
      "args": ["-y", "@sriinnu/tokmeter-mcp", "serve"]
    }
  }
}
```

Or with a global install:

```json
{
  "mcpServers": {
    "tokmeter": {
      "command": "tokmeter-mcp",
      "args": ["serve"]
    }
  }
}
```

Auto-install for all supported editors:

```bash
tokmeter-mcp install-mcp
```

For Claude Code, `install-mcp` (1.15.0 and later) registers it through `claude mcp add --scope user` (or
prints that command when the `claude` CLI isn't on your PATH), and points out
any old, inert entry left in `settings.json`, which you can delete.

For OpenCode, `install-mcp` (1.15.0 and later) writes to `~/.config/opencode/opencode.json` under `mcp`,
in OpenCode's own shape, and removes the old entry:

```json
{
  "mcp": {
    "tokmeter": {
      "type": "local",
      "command": ["npx", "-y", "@sriinnu/tokmeter-mcp", "serve"],
      "enabled": true
    }
  }
}
```

#### MCP Tools

Once connected, the server exposes these tools to the AI agent:

| Tool | Purpose |
| --- | --- |
| `tokmeter_pulse` | Usage snapshot |
| `tokmeter_models`, `tokmeter_providers`, `tokmeter_projects` | Cost and token breakdowns |
| `tokmeter_timeline`, `tokmeter_heatmap` | Usage over time |
| `tokmeter_search`, `tokmeter_compare`, `tokmeter_export` | Search, compare, and export |
| `tokmeter_budget`, `tokmeter_budget_alert`, `tokmeter_forecast` | Budget and forecast estimates |
| `tokmeter_cache_efficiency`, `tokmeter_efficiency`, `tokmeter_anomaly` | Efficiency and anomalies |
| `tokmeter_model_advisor`, `tokmeter_cost_optimization_tips` | Cost suggestions |
| `tokmeter_leaderboard`, `tokmeter_digest`, `tokmeter_streaks` | Reports and usage patterns |
| `tokmeter_receipt`, `tokmeter_git_cost` | Privacy-scrubbed receipts and per-branch PR cost attribution |
| `tokmeter_cleanup_preview`, `tokmeter_backups` | Preview a cleanup and list backups (deleting and restoring are CLI/TUI only) |

Every tool declares MCP annotations, and all 24 are
`readOnlyHint: true, openWorldHint: false`. Nothing an agent can call deletes
or restores session data: `tokmeter_cleanup_preview` ends by pointing the user
at `tokmeter cleanup`, which previews again, always writes a backup and asks for
confirmation. Releases up to 1.19.3 also had owner-gated delete and restore
tools; they were removed. See
[docs/mcp-tools.md](https://github.com/sriinnu/tokmeter/blob/main/docs/mcp-tools.md) and
[docs/backup-restore.md](https://github.com/sriinnu/tokmeter/blob/main/docs/backup-restore.md).

### Statusline

```bash
# Run once for statusline output (designed for editor hooks)
tokmeter-mcp statusline
```

The statusline produces a compact, ANSI-colored summary of your current session's token usage and cost. Designed to be called by editor hooks (Claude Code, OpenCode, etc.) and rendered inline.

Auto-install for all supported editors:

```bash
tokmeter-mcp install-statusline
```

### Daemon

The daemon enables real-time cross-provider aggregation. When running, the statusline shows both your current session totals AND aggregated totals from all open AI coding agents.

```bash
# Start the aggregation daemon
tokmeter-mcp daemon start

# Check status
tokmeter-mcp daemon status

# Stop it
tokmeter-mcp daemon stop
```

### Programmatic API

```typescript
import { startServer } from "@sriinnu/tokmeter-mcp";

// Start MCP server programmatically
await startServer();
```

```typescript
import { startLive } from "@sriinnu/tokmeter-mcp/live.js";

// Launch the live TUI
await startLive();
```

```typescript
import { runStatusline } from "@sriinnu/tokmeter-mcp/statusline.js";

// Run a single statusline tick
await runStatusline();
```

```typescript
import { runDaemonCLI } from "@sriinnu/tokmeter-mcp/daemon/server.js";

// Control the daemon
await runDaemonCLI("start");
await runDaemonCLI("status");
await runDaemonCLI("stop");
```

## Supported Editors

Claude Code, OpenCode, Codex CLI, Cursor, Windsurf, Zed, VS Code Copilot, and more. Run `tokmeter-mcp editors` to see the full list.

## Author

**Srinivas Pendela** — [@sriinnu](https://github.com/sriinnu)

## License

AGPL-3.0-only. Core source retains MPL-2.0. License texts and the build source snapshot are included in `dist/licenses/`; see [licenses and source](https://github.com/sriinnu/tokmeter/blob/main/docs/licensing.md).

## Daemon ownership and refresh

Status and stop verify the PID against a recorded process start time and command hash. Legacy instances without an identity file must match the installed CLI entrypoint (`@sriinnu/tokmeter-mcp`, or `@sriinnu/drishti` for pre-rename daemons). Uncertain or changed identity is refused; process inspection and signalling are separate OS operations, so this is not an atomic process handle.

Startup publishes credentials and ownership only after acquiring the WebSocket listener. A competing start cannot replace the winner's token. Concurrent full rescans share one active or queued full refresh; incremental refreshes remain serialized. These paths have synthetic identity, refresh-count, and listener-contention tests. Windows process inspection still needs Windows runtime validation.

During an Antigravity conversation scan, the packaged Node daemon runs SQLite reads in a worker. An unfiltered `GET /api/daily` (or `GET /api/summary` once warmed) can return the last completed snapshot for the current local day while a refresh runs. Check `X-Tokmeter-Computed-At` (Unix milliseconds), `X-Tokmeter-Refreshing` and `X-Tokmeter-Refresh-Failed` to show when that snapshot was captured and whether the latest refresh failed. `GET /api/agents` (`?scope=today|recent`) and `GET /api/bar-snapshot` return strictly attested parent/subagent attribution trees without fabricating missing teams or swarms. A cold start, a disk-only warmup or a change of local day waits for a live scan on `/api/daily`.

Use `GET /api/daily?fresh=true` to wait for an in-progress or due refresh. Filtered requests and the CLI already wait. This option follows the daemon's usual freshness interval and does not force a full rescan.
