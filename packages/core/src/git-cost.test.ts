import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  attributeGitBranchCost,
  inspectGitBranch,
  renderGitCostMarkdown,
  renderGitCostText,
} from "./git-cost.js";
import type { TokenRecord } from "./types.js";

const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: env ? { ...process.env, ...env } : process.env,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("git branch cost attribution", () => {
  it("inspects a branch window relative to base and attributes cwd and fallback records", () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "tokmeter-git-cost-")));
    dirs.push(repo);

    const baseEnv = {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_AUTHOR_DATE: "2026-11-26T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-11-26T10:00:00Z",
    };
    const branchEnv = {
      ...baseEnv,
      GIT_AUTHOR_DATE: "2026-11-27T12:00:00Z",
      GIT_COMMITTER_DATE: "2026-11-27T12:00:00Z",
    };

    git(repo, ["init", "-b", "main"]);
    writeFileSync(join(repo, "README.md"), "base\n");
    git(repo, ["add", "README.md"]);
    git(repo, ["commit", "-m", "initial"], baseEnv);

    git(repo, ["checkout", "-b", "feat/pr-cost"]);
    writeFileSync(join(repo, "feature.ts"), "export const x = 1;\n");
    git(repo, ["add", "feature.ts"]);
    git(repo, ["commit", "-m", "add feature"], branchEnv);

    const win = inspectGitBranch(repo, {
      base: "main",
      leadMinutes: 30,
      now: Date.parse("2026-11-27T13:00:00Z"),
    });
    expect(win.branch).toBe("feat/pr-cost");
    expect(win.baseRef).toBe("main");
    expect(win.commitCount).toBe(1);
    expect(win.windowBasis).toBe("branch-commits");
    expect(win.windowStartMs).toBe(Date.parse("2026-11-27T11:30:00Z"));

    const records: TokenRecord[] = [
      // Inside window + repo subpath cwd
      {
        timestamp: Date.parse("2026-11-27T11:45:00Z"),
        provider: "claude-code",
        model: "claude-opus-4-6",
        project: "ignored",
        cwd: join(repo, "packages"),
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 9000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 10500,
        cost: 1.25,
        isSubagent: true,
      },
      // Inside window, no cwd -> project fallback
      {
        timestamp: Date.parse("2026-11-27T12:10:00Z"),
        provider: "codex",
        model: "gpt-5.6",
        project: win.repoName,
        inputTokens: 500,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 700,
        cost: 0.75,
        kind: "compaction",
      },
      // Outside window (before lead time)
      {
        timestamp: Date.parse("2026-11-27T10:00:00Z"),
        provider: "claude-code",
        model: "claude-opus-4-6",
        project: win.repoName,
        cwd: repo,
        inputTokens: 9999,
        outputTokens: 9999,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 19998,
        cost: 99,
      },
      // Different repo cwd
      {
        timestamp: Date.parse("2026-11-27T12:05:00Z"),
        provider: "claude-code",
        model: "claude-opus-4-6",
        project: "other-repo",
        cwd: "/tmp/completely-different-repo",
        inputTokens: 500,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1000,
        cost: 50,
      },
    ];

    const report = attributeGitBranchCost(records, win);
    expect(report.matchedRecords).toBe(2);
    expect(report.directCwdMatches).toBe(1);
    expect(report.projectFallbackMatches).toBe(1);
    expect(report.totalCost).toBeCloseTo(2.0, 5);
    expect(report.subagentCost).toBeCloseTo(1.25, 5);
    expect(report.subagentTokens).toBe(10500);
    expect(report.subagentRecords).toBe(1);
    expect(report.compactionCost).toBeCloseTo(0.75, 5);
    expect(report.compactionEvents).toBe(1);
    expect(renderGitCostText(report)).toContain("feat/pr-cost");
    const md = renderGitCostMarkdown(report);
    expect(md).toContain("<details>");
    expect(md).toContain("$2.00");
  });

  it("attributes non-existent subdirs inside symlinked repo aliases via ancestor realpath", () => {
    const parent = mkdtempSync(join(tmpdir(), "tokmeter-git-symlink-"));
    dirs.push(parent);
    const repo = join(parent, "real-repo");
    const linkPath = join(parent, "alias-repo");
    const env = {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_AUTHOR_DATE: "2026-11-27T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-11-27T10:00:00Z",
    };

    git(parent, ["init", "-b", "main", repo]);
    writeFileSync(join(repo, "README.md"), "base\n");
    git(repo, ["add", "README.md"]);
    git(repo, ["commit", "-m", "initial"], env);

    git(repo, ["checkout", "-b", "feat/symlink-test"]);
    writeFileSync(join(repo, "work.ts"), "export const ok = true;\n");
    git(repo, ["add", "work.ts"]);
    git(repo, ["commit", "-m", "work"], {
      ...env,
      GIT_AUTHOR_DATE: "2026-11-27T12:00:00Z",
      GIT_COMMITTER_DATE: "2026-11-27T12:00:00Z",
    });

    try {
      symlinkSync(repo, linkPath, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        return;
      }
      throw err;
    }

    const win = inspectGitBranch(repo, {
      base: "main",
      leadMinutes: 30,
      now: Date.parse("2026-11-27T13:00:00Z"),
    });
    const records: TokenRecord[] = [
      {
        timestamp: Date.parse("2026-11-27T11:50:00Z"),
        provider: "codex",
        model: "gpt-5.6",
        project: "ignored",
        cwd: join(linkPath, "deleted-subdir", "nested"),
        inputTokens: 400,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 500,
        cost: 0.42,
      },
    ];

    const report = attributeGitBranchCost(records, win);
    expect(report.matchedRecords).toBe(1);
    expect(report.directCwdMatches).toBe(1);
  });

  it("rejects unsafe git refs containing option flags or '..'", () => {
    expect(() => inspectGitBranch(process.cwd(), { base: "--exec=evil" })).toThrow();
    expect(() => inspectGitBranch(process.cwd(), { base: "main..HEAD" })).toThrow();
  });

  it("attributes Claude Code records in hyphenated repo paths and filters false unpriced warnings", () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), "tokmeter-hyphen-")));
    dirs.push(parent);
    const repo = join(parent, "my-hyphen-repo");
    mkdirSync(repo, { recursive: true });
    const env = {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_AUTHOR_DATE: "2026-11-27T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-11-27T10:00:00Z",
    };

    git(parent, ["init", "-b", "main", repo]);
    writeFileSync(join(repo, "README.md"), "base\n");
    git(repo, ["add", "README.md"]);
    git(repo, ["commit", "-m", "initial"], env);

    git(repo, ["checkout", "-b", "feat/hyphen"]);
    writeFileSync(join(repo, "app.ts"), "export const v = 1;\n");
    git(repo, ["add", "app.ts"]);
    git(repo, ["commit", "-m", "hyphen work"], {
      ...env,
      GIT_AUTHOR_DATE: "2026-11-27T12:00:00Z",
      GIT_COMMITTER_DATE: "2026-11-27T12:00:00Z",
    });

    const win = inspectGitBranch(repo, {
      base: "main",
      leadMinutes: 30,
      now: Date.parse("2026-11-27T13:00:00Z"),
    });
    expect(win.repoName).toBe("my-hyphen-repo");

    const records: TokenRecord[] = [
      // Verbatim cwd from ClaudeCodeParser
      {
        timestamp: Date.parse("2026-11-27T11:45:00Z"),
        provider: "claude-code",
        model: "claude-opus-4-6",
        project: "my-hyphen-repo",
        cwd: repo,
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        cost: 0.5,
      },
      // Legacy cached record with non-existent slug-mangled cwd -> falls back to project match
      {
        timestamp: Date.parse("2026-11-27T11:50:00Z"),
        provider: "claude-code",
        model: "claude-opus-4-6",
        project: "my-hyphen-repo",
        cwd: "/tmp/nonexistent/my/hyphen/repo",
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        cost: 0.5,
      },
      // Excluded from unpriced warnings: costEligible: false, direct $0, skipped, opaque
      {
        timestamp: Date.parse("2026-11-27T11:51:00Z"),
        provider: "claude-code",
        model: "codex-auto-review",
        project: "my-hyphen-repo",
        cwd: repo,
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        cost: 0,
      },
      {
        timestamp: Date.parse("2026-11-27T11:52:00Z"),
        provider: "claude-code",
        model: "unknown-x",
        project: "my-hyphen-repo",
        cwd: repo,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 500,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        cost: 0,
      },
    ];

    const report = attributeGitBranchCost(records, win);
    expect(report.matchedRecords).toBe(4);
    expect(report.directCwdMatches).toBe(3);
    expect(report.projectFallbackMatches).toBe(1);
    expect(report.totalCost).toBeCloseTo(1.0, 5);
    expect(report.unpricedRecords).toBe(1);
  });
});
