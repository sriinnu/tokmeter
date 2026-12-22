/**
 * @sriinnu/tokmeter-core — Ribhu coding harness parser.
 *
 * Zero-config built-in parser for Ribhu (`~/.ribhu/usage/*.jsonl`, written by
 * `crates/ribhu/src/usage_log.rs` under `ribhu_core::state::state_root()`).
 *
 * Also reads `providerPaths.ribhu` and any legacy enabled `customSources`
 * entries with `provider: "ribhu"`, deduplicating roots by resolved path so
 * existing configs never double-scan or double-count.
 */

import { join, resolve } from "node:path";
import { loadConfig } from "../config-service.js";
import { reconcileResponseRecords } from "../response-identity.js";
import type { ScanFilterOptions, SessionParser, TokenRecord } from "../types.js";
import { scanCanonicalUsageRoot } from "./custom-source.js";
import { expandHome, getConfiguredProviderPaths } from "./utils.js";

export class RibhuParser implements SessionParser {
  readonly providerId = "ribhu" as const;

  /**
   * Default `~/.ribhu/usage` plus `providerPaths.ribhu` and legacy enabled
   * `customSources` entries tagged `provider: "ribhu"`, deduplicated by
   * resolved path.
   */
  sessionRoots(homeDir: string): string[] {
    const candidates: string[] = [
      join(homeDir, ".ribhu", "usage"),
      ...getConfiguredProviderPaths("ribhu", homeDir).map((p) => expandHome(p, homeDir)),
    ];
    try {
      for (const source of loadConfig(homeDir).customSources) {
        if (
          source.enabled !== false &&
          source.format === "tokmeter-usage-jsonl" &&
          source.provider === "ribhu"
        ) {
          candidates.push(expandHome(source.path, homeDir));
        }
      }
    } catch {
      // Malformed config must not block Ribhu's default usage directory.
    }

    const seen = new Set<string>();
    const roots: string[] = [];
    for (const candidate of candidates) {
      const key = resolve(candidate);
      if (seen.has(key)) continue;
      seen.add(key);
      roots.push(candidate);
    }
    return roots;
  }

  async scan(homeDir: string, opts?: ScanFilterOptions): Promise<TokenRecord[]> {
    const out: TokenRecord[] = [];
    await this.scanStreaming(homeDir, opts, (records) => {
      for (const item of records) out.push(item);
    });
    return reconcileResponseRecords(out);
  }

  async scanStreaming(
    homeDir: string,
    opts: ScanFilterOptions | undefined,
    onFile: (records: TokenRecord[]) => void | Promise<void>
  ): Promise<void> {
    for (const root of this.sessionRoots(homeDir)) {
      await scanCanonicalUsageRoot(root, "ribhu", this.providerId, homeDir, opts, onFile);
    }
  }
}
