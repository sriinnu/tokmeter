import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

const rootDir = typeof __dirname === "string" ? __dirname : process.cwd();

export default defineConfig({
  resolve: {
    alias: [
      {
        find: "@sriinnu/tokmeter-core/project-models",
        replacement: resolve(rootDir, "packages/core/src/project-models.ts"),
      },
      {
        find: "@sriinnu/tokmeter-core/project-name",
        replacement: resolve(rootDir, "packages/core/src/project-name.ts"),
      },
      {
        find: "@sriinnu/tokmeter-core/subagent-share",
        replacement: resolve(rootDir, "packages/core/src/subagent-share.ts"),
      },
      {
        find: "@sriinnu/tokmeter-core",
        replacement: resolve(rootDir, "packages/core/src/index.ts"),
      },
    ],
  },
  test: {
    include: ["packages/*/src/**/*.test.ts", "packages/*/src/**/*.test.tsx"],
    globals: true,
    // Windows CI runners with Defender I/O scanning can push sqlite/tar tests past 5s under parallel load.
    testTimeout: 15_000,
    // Fresh temp HOME, frozen kosha catalog and no network per test file: a
    // test run must never write the real ~/.kosha or ~/.cache/tokmeter.
    globalSetup: ["./scripts/test/vitest-global-setup.ts"],
    setupFiles: ["./scripts/test/vitest-setup.ts"],
  },
});
