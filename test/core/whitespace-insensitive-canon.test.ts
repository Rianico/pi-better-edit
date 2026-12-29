import { describe, expect, it, vi, beforeAll } from "vitest";
import { mkdtemp, rm } from "fs/promises";
import { join } from "path";
import { DatabaseSync } from "node:sqlite";

import { lineHashes, contentOnlyHashes } from "../../src/hashline/anchor-allocator.js";
import {
  CANON_VERSION,
  canon,
  canonByFrozenRegex,
  canonDigest,
} from "../../src/hashline/canon-epoch.js";
import { initHasher } from "../../src/hashline/hasher.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store";
import { getSnapshot, snapshotHashFor, upsertSnapshot } from "../../src/snapshot-store";
import { contentChecksum } from "../../src/hashline/hasher.js";
import { splitLines } from "../../src/utils";
import { getWritableTempRoot } from "../support/fixtures";
import { fixtureLineageBytes } from "../support/lineage-fixture";

beforeAll(async () => {
  await initHasher();
});

describe("canon — trim-only v4 whitespace class (issue #292, ADR-0005 superseded by issue #22)", () => {
  it("reports canon version 4", () => {
    expect(CANON_VERSION).toBe(4);
  });

  it("folds edge whitespace variants of a line in the canon, not in the anchor (ADR-0013)", async () => {
    const base = await contentOnlyHashes("func hello\n");
    const edgeVariants = ["  func hello\n", "func hello \n", "\tfunc hello\n"];
    for (const variant of edgeVariants) {
      expect(canon(variant.slice(0, -1))).toBe(canon("func hello"));
    }
    const interiorVariants = ["func  hello\n", "func\thello\n"];
    for (const variant of interiorVariants) {
      expect(canon(variant.slice(0, -1))).not.toBe(canon("func hello"));
    }
    for (const variant of [...edgeVariants, ...interiorVariants]) {
      expect((await contentOnlyHashes(variant))[0]).not.toBe(base[0]);
    }
  });

  it("keeps interior NBSP and EM SPACE significant while their edges still fold", async () => {
    const ascii = await contentOnlyHashes("func hello\n");
    const nbsp = await contentOnlyHashes("func\u00A0hello\n");
    const em = await contentOnlyHashes("func\u2003hello\n");
    expect(canon("func\u00A0hello")).not.toBe(canon("func hello"));
    expect(canon("func\u2003hello")).not.toBe(canon("func hello"));
    expect(canonDigest("func\u00A0hello")).not.toBe(canonDigest("func hello"));
    expect(canonDigest("func\u2003hello")).not.toBe(canonDigest("func hello"));
    expect(canonDigest("func\u00A0hello")).not.toBe(canonDigest("func\u2003hello"));
    expect(canon("\u00A0func hello\u00A0")).toBe(canon("func hello"));
    expect(nbsp[0]).not.toBe(ascii[0]);
    expect(em[0]).not.toBe(ascii[0]);
    expect(nbsp[0]).not.toBe(em[0]);
  });

  it("trims v4 class code points only at the line's edges (issue #292)", async () => {
    const ascii = await contentOnlyHashes("func hello\n");
    const nbspMiddle = await contentOnlyHashes("func\u00A0hello\n");
    const emMiddle = await contentOnlyHashes("func\u2003hello\n");
    const nbspPadded = await contentOnlyHashes("\u00A0func hello \u00A0\n");
    const bomInside = await contentOnlyHashes("func\uFEFF hello\n");
    expect(canon("\u00A0func hello \u00A0")).toBe(canon("func hello"));
    for (const variant of ["func\u00A0hello", "func\u2003hello", "func\uFEFF hello"]) {
      expect(canon(variant)).not.toBe(canon("func hello"));
      expect(canonDigest(variant)).not.toBe(canonDigest("func hello"));
    }
    expect(canonDigest("func\u00A0hello")).not.toBe(canonDigest("func\u2003hello"));
    expect(nbspMiddle[0]).not.toBe(ascii[0]);
    expect(emMiddle[0]).not.toBe(ascii[0]);
    expect(nbspPadded[0]).not.toBe(ascii[0]);
    expect(bomInside[0]).not.toBe(ascii[0]);
    expect(canonDigest("func\u200Bhello")).not.toBe(canonDigest("func hello"));
  });

  it("keeps zero-width, joiner and soft-hyphen code points significant (issue #22)", async () => {
    const ascii = await contentOnlyHashes("func hello\n");
    const significant = ["\u200B", "\u200C", "\u200D", "\u00AD", "\u2060", "\u180E"];
    for (const cp of significant) {
      const variant = await contentOnlyHashes(`func${cp}hello\n`);
      expect(variant[0]).not.toBe(ascii[0]);
    }
  });

  it("folds whitespace-only lines in the canon while their anchors differ", async () => {
    const blank = await contentOnlyHashes("\n");
    const spaces = await contentOnlyHashes("   \n");
    const tab = await contentOnlyHashes("\t\n");
    expect(canon("   ")).toBe("");
    expect(canon("\t")).toBe("");
    expect(spaces[0]).not.toBe(blank[0]);
    expect(tab[0]).not.toBe(blank[0]);
  });
});

describe("stable mapping — byte-exact reuse (ADR-0013)", () => {
  it("does not reuse a hash across a whitespace-only edit", async () => {
    const old = await contentOnlyHashes("a\nfunc hello\nc\n");
    const mapped = await lineHashes("a\nfunc  hello\nc\n", "/test/ws-reuse.ts", {
      content: "a\nfunc hello\nc\n",
      hashes: old,
      removedHashes: new Set([old[0]!]),
    });
    expect(mapped[1]).not.toBe(old[1]);
    expect(mapped[2]).toBe(old[2]);
  });

  it("rotates when a token is added (brace merged onto the line)", async () => {
    const old = await contentOnlyHashes("a\nfunc hello()\n");
    const mapped = await lineHashes("a\nfunc hello() {\n", "/test/ws-rotate.ts", {
      content: "a\nfunc hello()\n",
      hashes: old,
      removedHashes: new Set([old[0]!]),
    });
    expect(mapped[1]).not.toBe(old[1]);
  });
});

describe("snapshot cache — canon-version invalidation (ADR-0005)", () => {
  async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
    const tmp = await mkdtemp(join(await getWritableTempRoot(), "pi-canon-version-test-"));
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("XDG_CONFIG_HOME", "");
    vi.stubEnv("PI_BETTER_EDIT_CONFIG_DIR", "");
    try {
      await run(tmp);
    } finally {
      shutdownHashStore();
      vi.unstubAllEnvs();
      await rm(tmp, { recursive: true, force: true });
    }
  }
  function sqlitePath(home: string): string {
    return join(home, ".local", "state", "pi-better-edit", "hash-store.sqlite");
  }

  it("round-trips a snapshot under the current canon version", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const content = "func hello\nworld\n";
      const hashes = ["aB33", "xY77"];
      upsertSnapshot(store, {
        path: "/p.ts",
        snapshotHash: snapshotHashFor(content),
        lineCount: splitLines(content).length,
        hashes,
        content,
      });
      expect(getSnapshot(store, "/p.ts", content)).toEqual(hashes);
    });
  });

  it("treats a pre-bump (old-canon) snapshot as a cache miss", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const content = "func hello\n";
      const rawChecksum = contentChecksum(content);
      store.db
        .prepare(
          "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, lineage) VALUES (?, ?, ?, ?, 1, ?)",
        )
        .run(
          "/old.ts",
          rawChecksum,
          splitLines(content).length,
          Date.now(),
          fixtureLineageBytes([{ lineId: 1, canonHash: 0, rawHash: 0, anchor: "ZZZZ" }]),
        );

      expect(getSnapshot(store, "/old.ts", content)).toBeUndefined();

      upsertSnapshot(store, {
        path: "/old.ts",
        snapshotHash: snapshotHashFor(content),
        lineCount: splitLines(content).length,
        hashes: ["ABCC"],
        content,
      });
      expect(getSnapshot(store, "/old.ts", content)).toEqual(["ABCC"]);
      const db = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const row = db
        .prepare("SELECT snapshot_hash FROM file_snapshots WHERE path = ? AND snapshot_hash LIKE ?")
        .get("/old.ts", `${CANON_VERSION}:%`) as { snapshot_hash: string } | undefined;
      db.close();
      expect(row?.snapshot_hash).toBe(snapshotHashFor(content));
    });
  });

  it("uses the raw whole-file checksum as the cache key base", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const content = "func hello\n";
      upsertSnapshot(store, {
        path: "/p.ts",
        snapshotHash: snapshotHashFor(content),
        lineCount: splitLines(content).length,
        hashes: ["ABCC"],
        content,
      });
      const db = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const row = db
        .prepare("SELECT snapshot_hash FROM file_snapshots WHERE path = ?")
        .get("/p.ts") as { snapshot_hash: string } | undefined;
      db.close();
      expect(row?.snapshot_hash).toBe(snapshotHashFor(content));
      expect(row?.snapshot_hash.startsWith(`${CANON_VERSION}:`)).toBe(true);
      expect(row?.snapshot_hash.endsWith(contentChecksum(content))).toBe(true);
    });
  });
});

describe("canon — fast path parity with the frozen 28-code-point regex", () => {
  it("matches the frozen regex over every UTF-16 code unit in edge combinations", () => {
    const codeUnits: string[] = Array.from({ length: 0x10000 }, (_, code) =>
      String.fromCharCode(code),
    );
    for (let code = 0; code < 0x10000; code += 1) {
      const unit = codeUnits[code]!;
      const cases = [unit, `${unit}x`, `x${unit}`, `${unit}x${unit}`, `${unit}${unit}`];
      for (const line of cases) {
        expect(canon(line), `U+${code.toString(16).padStart(4, "0")} ${JSON.stringify(line)}`).toBe(
          canonByFrozenRegex(line),
        );
      }
    }
  });

  it("matches the frozen regex for boundary, surrogate-pair and multi-run strings", () => {
    const frozen = [
      "",
      " ",
      "   ",
      "\t\n",
      "\uFEFF",
      "\uFEFFabc\uFEFF",
      "\u0009abc\u000a",
      "\u0085abc\u00a0",
      "\u1680abc\u2000",
      "\u200a\u2028abc\u2029\u202f",
      "\u205f\u3000abc\u200e\u200f\uFEFF",
      "\u{1F600}abc\u{1F600}",
      " \u{1F600} ",
      "\uD83D\uDE00",
      "\uD83D \uDE00",
      "a\u200B\uFEFFa",
      "\u00a0a\u00a0b\u00a0",
      " \t\r\n\u0085\u3000x\u3000\u0085\n\r\t ",
      "abc",
    ];
    for (const line of frozen) {
      expect(canon(line), JSON.stringify(line)).toBe(canonByFrozenRegex(line));
    }
  });
});
