import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readGuardedTextFile } from "../../src/file-content/guarded-text-read";
import { useTestHome, withTempFile } from "../support/fixtures";

useTestHome();

describe("readGuardedTextFile opened-handle re-stat", () => {
  it("declines a path whose opened handle is not a regular file even when the stat seam claims one", async () => {
    await withTempFile("guide.md", "# Guide\n", async ({ cwd }) => {
      const deviceLink = join(cwd, "null.md");
      await symlink("/dev/null", deviceLink);
      const result = await readGuardedTextFile(deviceLink, async () => ({
        isFile: () => true,
        size: 1,
      }));
      expect(result).toBeUndefined();
    });
  });

  it("serves a regular file through the default stat", async () => {
    await withTempFile("guide.md", "# Guide\n", async ({ path }) => {
      expect(await readGuardedTextFile(path)).toBe("# Guide\n");
    });
  });
});
