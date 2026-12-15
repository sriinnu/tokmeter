import { expect, it, vi } from "vitest";
import { filterFilesByMtime } from "./fs-helpers.js";

const stat = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", () => ({ stat }));

it("bounds pending stats without dropping unreadable files or reordering matches", async () => {
  const paths = Array.from({ length: 1_000 }, (_, i) => String(i));
  paths.splice(123, 0, "missing", "800");
  let pending = 0;
  let peak = 0;
  stat.mockImplementation(async (path: string) => {
    peak = Math.max(peak, ++pending);
    await Promise.resolve();
    pending--;
    if (path === "missing") throw new Error("File was moved");
    return { mtimeMs: Number(path) };
  });

  const result = await filterFilesByMtime(paths, 800);
  expect(result).toEqual(["missing", "800", ...paths.slice(-200)]);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(64);
  expect(stat).toHaveBeenCalledTimes(paths.length);
});
