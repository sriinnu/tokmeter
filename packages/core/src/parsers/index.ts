/**
 * @sriinnu/tokmeter-core — Parser registry and index.
 */

import type { ProviderId, SessionParser } from "../types.js";
import { AmpParser } from "./amp.js";
import { AntigravityParser } from "./antigravity.js";
import { AugmentParser } from "./augment.js";
import { ClaudeCodeParser } from "./claude-code.js";
import { ClineParser } from "./cline.js";
import { CodexParser } from "./codex.js";
import { CodexDesktopParser } from "./codex-desktop.js";
import { CopilotCliParser } from "./copilot-cli.js";
import { CursorParser } from "./cursor.js";
import { CustomSourceParser } from "./custom-source.js";
import { DeepSeekHarnessParser } from "./deepseek-harness.js";
import { DroidParser } from "./droid.js";
import { GeminiParser } from "./gemini.js";
import { KiloParser } from "./kilo.js";
import { KiloCliParser } from "./kilo-cli.js";
import { KimiParser } from "./kimi.js";
import { MuseParser } from "./muse.js";
import { MuxParser } from "./mux.js";
import { OpenClawParser } from "./openclaw.js";
import { OpenCodeParser } from "./opencode.js";
import { PiParser } from "./pi.js";
import { QwenParser } from "./qwen.js";
import { RibhuParser } from "./ribhu.js";
import { RooCodeParser } from "./roo-code.js";
import { SyntheticParser } from "./synthetic.js";
import { VSCodeCopilotParser } from "./vscode-copilot.js";
import { ZedParser } from "./zed.js";

function buildParsers(): SessionParser[] {
  return [
    new ClaudeCodeParser(),
    new OpenCodeParser(),
    new CodexParser(),
    new CodexDesktopParser(),
    new GeminiParser(),
    new CursorParser(),
    new AmpParser(),
    new DroidParser(),
    new OpenClawParser(),
    new PiParser(),
    new KimiParser(),
    new QwenParser(),
    new RooCodeParser(),
    new KiloParser(),
    new KiloCliParser(),
    new MuxParser(),
    new VSCodeCopilotParser(),
    new AntigravityParser(),
    new ZedParser(),
    new MuseParser(),
    new ClineParser(),
    new AugmentParser(),
    new CopilotCliParser(),
    new DeepSeekHarnessParser(),
    new RibhuParser(),
    new CustomSourceParser(),
    new SyntheticParser(),
  ];
}

/** Shared static parser instances for metadata queries (`sessionRoots`, `ALL_PROVIDER_IDS`). */
export const ALL_PARSERS: SessionParser[] = buildParsers();

/** Construct fresh stateful parser instances scoped to a single TokmeterCore instance. */
export function createParsers(ids?: ProviderId[]): SessionParser[] {
  const fresh = buildParsers();
  if (!ids || ids.length === 0) return fresh;
  return fresh.filter((p) => ids.includes(p.providerId));
}

/** Get a parser by provider ID. */
export function getParser(id: ProviderId): SessionParser | undefined {
  return ALL_PARSERS.find((p) => p.providerId === id);
}

/** Get parsers for specific provider IDs (or all if none specified). */
export function getParsers(ids?: ProviderId[]): SessionParser[] {
  if (!ids || ids.length === 0) return ALL_PARSERS;
  return ALL_PARSERS.filter((p) => ids.includes(p.providerId));
}

/** All valid provider IDs. */
export const ALL_PROVIDER_IDS: ProviderId[] = ALL_PARSERS.map((p) => p.providerId);
