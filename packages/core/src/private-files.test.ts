import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ensurePrivateDirectory,
  ensurePrivateFile,
  readPrivateFileUtf8,
  writePrivateFile,
} from "./private-files.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tokmeter-private-test-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("owner-only Tokmeter storage", () => {
  it.skipIf(process.platform === "win32")(
    "tightens an old directory and file, then replaces the file privately",
    () => {
      const dir = join(root, "tokmeter");
      const file = join(dir, "scan-cache.json");
      mkdirSync(dir, { mode: 0o755 });
      writeFileSync(file, "old", { mode: 0o644 });
      chmodSync(dir, 0o755);
      chmodSync(file, 0o644);

      ensurePrivateDirectory(dir);
      ensurePrivateFile(file);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);

      writePrivateFile(file, "new");
      expect(readFileSync(file, "utf8")).toBe("new");
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  );

  it.skipIf(process.platform === "win32")("refuses symlinked directories and linked files", () => {
    const dir = join(root, "real");
    mkdirSync(dir);
    symlinkSync(dir, join(root, "linked-dir"));
    expect(() => ensurePrivateDirectory(join(root, "linked-dir"))).toThrow(/regular directory/);

    const file = join(dir, "file");
    writeFileSync(file, "secret");
    symlinkSync(file, join(dir, "linked-file"));
    linkSync(file, join(dir, "hardlink"));
    expect(() => ensurePrivateFile(join(dir, "linked-file"))).toThrow(/regular file/);
    expect(() => ensurePrivateFile(file)).toThrow(/singly linked/);
  });

  it("readPrivateFileUtf8 handles ENOENT, maxBytes, mode tightening, and symlinks atomically", () => {
    const dir = join(root, "atomic");
    mkdirSync(dir);
    expect(readPrivateFileUtf8(join(dir, "missing.json"))).toBeNull();

    const file = join(dir, "data.json");
    writeFileSync(file, "hello world", { mode: 0o644 });
    if (process.platform !== "win32") chmodSync(file, 0o644);
    expect(readPrivateFileUtf8(file, { maxBytes: 100 })).toBe("hello world");
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }

    expect(() => readPrivateFileUtf8(file, { maxBytes: 5 })).toThrow(/exceeds 5 bytes/);
    expect(() =>
      readPrivateFileUtf8(file, { maxBytes: 5, onTooLarge: (sz) => new Error(`too big: ${sz}`) })
    ).toThrow(/too big: 11/);

    if (process.platform !== "win32") {
      const link = join(dir, "link.json");
      symlinkSync(file, link);
      expect(() => readPrivateFileUtf8(link)).toThrow();
      const hardlink = join(dir, "hard.json");
      linkSync(file, hardlink);
      expect(() => readPrivateFileUtf8(file)).toThrow(/singly linked/);
    }
  });
});
