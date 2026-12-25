/**
 * SAFETY: #451 P2 — `scripts/build-dist.mjs` must fail loudly on direct invocation and never
 * silently skip the build. The old `pathToFileURL(argv[1]).href === import.meta.url` guard was
 * fail-open under aliased invocation (symlink, macOS `/tmp` -> `/private/tmp`): the URLs differ,
 * the guard read "imported", and the process exited 0 having built nothing. These subprocess
 * tests pin all three invocation kinds. Every direct invocation passes `--bogus-arg`, so `main`
 * fails in `parseArgs` before any bundler runs — no test here triggers a real build.
 */
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const buildDistPath = join(process.cwd(), "scripts", "build-dist.mjs");
const buildDistHref = pathToFileURL(buildDistPath).href;

describe("build-dist direct-invocation guard (#451 P2)", () => {
  it("does not run main when imported from another script", async () => {
    const dir = await mkdtemp(join(tmpdir(), "build-dist-import-test-"));
    try {
      const importerPath = join(dir, "importer.mjs");
      await writeFile(
        importerPath,
        [
          `import { PINNED_BUNDLER } from ${JSON.stringify(buildDistHref)};`,
          `console.log("imported:" + PINNED_BUNDLER);`,
          "",
        ].join("\n"),
        "utf-8",
      );
      const result = spawnSync(process.execPath, [importerPath, "--bogus-arg"], {
        cwd: process.cwd(),
        encoding: "utf-8",
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("imported:esbuild@");
      expect(result.stderr).not.toContain("unknown argument");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("runs main on direct invocation, including through a symlinked path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "build-dist-symlink-test-"));
    try {
      const linkPath = join(dir, "build-dist-link.mjs");
      await symlink(buildDistPath, linkPath);

      for (const [label, entry] of [
        ["direct", buildDistPath],
        ["symlinked", linkPath],
      ] as const) {
        const result = spawnSync(process.execPath, [entry, "--bogus-arg"], {
          cwd: process.cwd(),
          encoding: "utf-8",
        });
        expect(result.error, label).toBeUndefined();
        expect(result.status, label).toBe(1);
        expect(result.stderr, label).toContain("build-dist: unknown argument: --bogus-arg");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails loudly when argv[1] cannot be resolved (eval import)", () => {
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import(${JSON.stringify(buildDistHref)}).then(() => console.log("imported"));`,
      ],
      { cwd: process.cwd(), encoding: "utf-8" },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("build-dist: cannot resolve entry point");
    expect(result.stderr).toContain("refusing to skip the build silently");
  });
});
