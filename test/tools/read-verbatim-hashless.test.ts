import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fmtReadPreview } from "../../src/file-content/preview";
import { hashStorePath } from "../../src/hash-store.js";
import { setupReadTest, useTestHome, withTempFile } from "../support/fixtures";

/**
 * The structural proof that verbatim allocates no anchors: the allocator module is mocked so
 * `lineHashes` throws (a verbatim read that completes could not have hashed a row through the
 * preview) and the `hashesFor`/`anchorsForWalk` seams count their calls (the loader half).
 */
const seamCalls = vi.hoisted(() => ({ hashesFor: 0, anchorsForWalk: 0 }));
vi.mock("../../src/hashline/anchor-allocator.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/hashline/anchor-allocator.js")>();
  return {
    ...actual,
    lineHashes: () => {
      throw new Error("lineHashes sentinel: verbatim must not hash");
    },
    hashesFor: (...args: Parameters<typeof actual.hashesFor>) => {
      seamCalls.hashesFor++;
      return actual.hashesFor(...args);
    },
    anchorsForWalk: (...args: Parameters<typeof actual.anchorsForWalk>) => {
      seamCalls.anchorsForWalk++;
      return actual.anchorsForWalk(...args);
    },
  };
});

const home = useTestHome();

/**
 * The store-file-absence assertion below needs a store dir that is fresh per call (#89), which the
 * `HOME`-derived path inside `withTempFile` gives. The worker-wide setupFiles seam points at one dir
 * shared by every test in this file. It writes `process.env` rather than `vi.stubEnv` because the
 * file-level `useTestHome()` owns those stubs and unstubs them in `afterAll`.
 */
async function withoutStoreSeam(run: () => Promise<void>): Promise<void> {
  const previous = process.env.PI_BETTER_EDIT_CONFIG_DIR;
  process.env.PI_BETTER_EDIT_CONFIG_DIR = "";
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.PI_BETTER_EDIT_CONFIG_DIR;
    else process.env.PI_BETTER_EDIT_CONFIG_DIR = previous;
  }
}

describe("verbatim hashless seam", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the lineHashes sentinel live (served preview hashes lazily)", async () => {
    await expect(fmtReadPreview("a\n", {}, undefined, home.testPath)).rejects.toThrow(
      "lineHashes sentinel",
    );
  });

  it("reads a file in verbatim without hashing a single line", async () => {
    await withTempFile("plain.txt", "alpha\nbeta\n", async ({ cwd }) => {
      const { readTool, ctx } = setupReadTest(cwd);
      seamCalls.hashesFor = 0;
      const result = await readTool.execute(
        "v1",
        { file: "plain.txt", mode: "verbatim" },
        undefined,
        undefined,
        ctx,
      );
      expect(result.content[0]!.text).toBe("[plain.txt (verbatim, 2 lines)]\nalpha\nbeta");
      expect(seamCalls.hashesFor).toBe(0);
    });
  });

  it("still assigns anchors through the walk seam on the served path", async () => {
    await withTempFile("plain.txt", "alpha\nbeta\n", async ({ cwd }) => {
      const { readTool, ctx } = setupReadTest(cwd);
      seamCalls.anchorsForWalk = 0;
      const result = await readTool.execute("s1", { file: "plain.txt" }, undefined, undefined, ctx);
      expect(result.content[0]!.text).toContain("│alpha");
      expect(seamCalls.anchorsForWalk).toBeGreaterThan(0);
    });
  });
  it("keeps verbatim hashless with no precomputed hashes (render is the authority)", async () => {
    const result = await fmtReadPreview(
      "alpha\nbeta\n",
      { render: "verbatim" },
      undefined,
      home.testPath,
    );
    expect(result.text).toBe("alpha\nbeta");
    expect(result.served).toEqual([]);
  });

  it("keeps verbatim hashless with no precomputed hashes in windows mode", async () => {
    const result = await fmtReadPreview(
      "alpha\nbeta\ngamma\n",
      { render: "verbatim", windows: [{ offset: 2, limit: 1 }] },
      undefined,
      home.testPath,
    );
    expect(result.text).toContain("beta");
    expect(result.text).not.toMatch(/^[A-Za-z0-9]{3}│/m);
    expect(result.served).toEqual([]);
  });

  it("opens no anchor store for a verbatim read, and does for a served read", async () => {
    await withoutStoreSeam(() =>
      withTempFile("plain.txt", "alpha\nbeta\n", async ({ cwd }) => {
        const { readTool, ctx } = setupReadTest(cwd);
        const storePath = hashStorePath();

        await readTool.execute(
          "v2",
          { file: "plain.txt", mode: "verbatim" },
          undefined,
          undefined,
          ctx,
        );
        expect(existsSync(storePath)).toBe(false);

        await readTool.execute("s2", { file: "plain.txt" }, undefined, undefined, ctx);
        expect(existsSync(storePath)).toBe(true);
      }),
    );
  });
});
