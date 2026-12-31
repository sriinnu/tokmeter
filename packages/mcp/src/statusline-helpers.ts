/**
 * Pure CLI option parsing, git/path, terminal, and formatting helpers
 * extracted from `statusline.ts`.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  STATUSLINE_DENSITIES,
  STATUSLINE_STYLES,
  type StatuslineDensity,
  type StatuslineStyle,
} from "@sriinnu/tokmeter";
import type { StatuslineFormat } from "./statusline-view.js";

/** Where the statusline keeps its hot-path caches for this user. */
export function statuslineCacheDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): string {
  const runtime = env.XDG_RUNTIME_DIR;
  if (runtime && isAbsolute(runtime)) return join(runtime, "tokmeter-statusline");
  return join(home, ".cache", "tokmeter", "statusline");
}

/** A terminal that declares itself dumb gets no color and ASCII glyphs. */
export function isDumbTerminal(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TERM === "dumb";
}

/**
 * NO_COLOR and a dumb terminal disable color; FORCE_COLOR (anything but "0")
 * re-enables it. cli.ts sets FORCE_COLOR itself for chalk, but only when
 * neither of those asked for plain text.
 */
export function colorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const force = env.FORCE_COLOR;
  if (force !== undefined) return force !== "0";
  return !env.NO_COLOR && !isDumbTerminal(env);
}

/**
 * Run git in the session's repo without letting that repo run code or take
 * locks: the cwd is whatever project Claude Code has open, and its
 * .git/config could name an fsmonitor hook that `git status` would execute.
 */
export function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd,
    timeout: 1500,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  }).toString();
}

/**
 * The HEAD file whose mtime tells one checkout state from the next:
 * `.git/HEAD`, or for a linked worktree (where `.git` is a one-line file
 * naming its git dir) that dir's HEAD. Only ever stat'ed; null when `cwd` is
 * not a repo root.
 */
export function gitHeadPath(cwd: string): string | null {
  const dotGit = join(cwd, ".git");
  try {
    const content = readFileSync(dotGit, "utf-8").slice(0, 4096);
    const match = /^gitdir: (.+)$/m.exec(content);
    if (!match) return null;
    const head = join(resolve(cwd, match[1].trim()), "HEAD");
    return existsSync(head) ? head : null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "EISDIR" || code === "EPERM") {
      const head = join(dotGit, "HEAD");
      return existsSync(head) ? head : null;
    }
    return null;
  }
}

/** Compact age for stale markers: "41s", "3m", "2h". */
export function formatAge(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.round(s / 3600)}h`;
}

/** Interactive / multi-CLI flags accepted by `tokmeter-mcp statusline`. */
export interface StatuslineCliOptions {
  ambient: boolean;
  agent?: string;
  cwd?: string;
  style?: StatuslineStyle;
  density?: StatuslineDensity;
  theme?: string;
  format?: StatuslineFormat;
  cols?: number;
  watch: boolean;
  watchMs: number;
  noColor: boolean;
}

const VALID_FORMATS = new Set<string>(["ansi", "tmux", "plain", "title"]);

export function parseStatuslineArgs(argv: string[]): StatuslineCliOptions {
  const out: StatuslineCliOptions = {
    ambient: false,
    watch: false,
    watchMs: 2000,
    noColor: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--ambient") {
      out.ambient = true;
    } else if (a === "--no-color") {
      out.noColor = true;
    } else if (a === "--watch") {
      out.watch = true;
      out.ambient = true;
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) {
        out.watchMs = Math.max(500, Number.parseInt(next, 10));
        i++;
      }
    } else if (a.startsWith("--watch=")) {
      out.watch = true;
      out.ambient = true;
      const n = Number.parseInt(a.slice(8), 10);
      if (Number.isFinite(n) && n > 0) out.watchMs = Math.max(500, n);
    } else if (a === "--agent" && argv[i + 1]) {
      out.agent = argv[++i];
    } else if (a.startsWith("--agent=")) {
      out.agent = a.slice(8);
    } else if (a === "--cwd" && argv[i + 1]) {
      out.cwd = argv[++i];
    } else if (a.startsWith("--cwd=")) {
      out.cwd = a.slice(6);
    } else if (a === "--style" && argv[i + 1]) {
      const val = argv[++i];
      if (STATUSLINE_STYLES.includes(val as StatuslineStyle)) out.style = val as StatuslineStyle;
    } else if (a.startsWith("--style=")) {
      const val = a.slice(8);
      if (STATUSLINE_STYLES.includes(val as StatuslineStyle)) out.style = val as StatuslineStyle;
    } else if (a === "--density" && argv[i + 1]) {
      const val = argv[++i];
      if (STATUSLINE_DENSITIES.includes(val as StatuslineDensity)) {
        out.density = val as StatuslineDensity;
      }
    } else if (a.startsWith("--density=")) {
      const val = a.slice(10);
      if (STATUSLINE_DENSITIES.includes(val as StatuslineDensity)) {
        out.density = val as StatuslineDensity;
      }
    } else if (a === "--theme" && argv[i + 1]) {
      out.theme = argv[++i];
    } else if (a.startsWith("--theme=")) {
      out.theme = a.slice(8);
    } else if (a === "--format" && argv[i + 1]) {
      const val = argv[++i];
      if (VALID_FORMATS.has(val)) out.format = val as StatuslineFormat;
    } else if (a.startsWith("--format=")) {
      const val = a.slice(9);
      if (VALID_FORMATS.has(val)) out.format = val as StatuslineFormat;
    } else if (a === "--cols" && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(n) && n > 0) out.cols = n;
    } else if (a.startsWith("--cols=")) {
      const n = Number.parseInt(a.slice(7), 10);
      if (Number.isFinite(n) && n > 0) out.cols = n;
    }
  }
  return out;
}

export function cleanModelName(raw: string): string {
  let name = raw;
  if (name.startsWith("claude-")) name = name.slice(7).replace(/-\d{8}$/, "");
  if (name.toLowerCase().endsWith("[1m]")) {
    return `${name.slice(0, -4).trimEnd()} ∞`;
  }
  return name;
}
