import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getWritableTempRoot } from "../support/fixtures";

/**
 * #391: a deliberate hang must still fail at its own ceiling — a green suite proves nothing if the
 * timer guard is inert. A throwaway child vitest runs one test sleeping 60s under a 150ms ceiling;
 * it must exit failed, name the 150ms timeout, and return long before the sleep could finish.
 */
describe("test timeout guard (#391)", () => {
  it("fails a deliberate hang at its own per-test ceiling, long before the sleep ends", async () => {
    const dir = await mkdtemp(join(await getWritableTempRoot(), "timeout-guard-"));
    try {
      const file = join(dir, "hang.test.ts");
      await writeFile(
        file,
        'import { it } from "vitest";\n' +
          'it("deliberate hang", async () => {\n' +
          "  await new Promise((resolve) => setTimeout(resolve, 60_000));\n" +
          "}, 150);\n",
        "utf-8",
      );
      const relative = file.slice(process.cwd().length + 1);
      const started = Date.now();
      const result = spawnSync(
        process.execPath,
        [join(process.cwd(), "node_modules/vitest/vitest.mjs"), "run", relative],
        { cwd: process.cwd(), encoding: "utf-8", timeout: 15_000 },
      );
      const elapsed = Date.now() - started;
      const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      expect(output).toContain("Test timed out in 150ms");
      expect(elapsed).toBeLessThan(15_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
