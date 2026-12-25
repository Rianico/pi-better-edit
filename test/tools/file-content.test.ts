import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { loadHashStore } from "../../src/hash-store.js";
import { prepareFile } from "../../src/file-content/index.js";
import { contentChecksum } from "../../src/hashline/hasher.js";
import {
  getSnapshot,
  getSnapshotView,
  lineIdsByLine,
  snapshotHashFor,
  snapshotIOFor,
  upsertSnapshot,
} from "../../src/snapshot-store";
import { withTempFile } from "../support/fixtures.js";

describe("FileContent — deep seam", () => {
  it("prepares text with normalized LF, hashes, and preview", async () => {
    await withTempFile("sample.txt", "a\r\nb\r\nc\n", async ({ cwd }) => {
      const res = await prepareFile("sample.txt", cwd, {});
      expect(res.kind).toBe("text");
      expect(res.normalized).toBe("a\nb\nc\n");
      expect(res.bom).toBe("");
      expect(res.fileHashes.length).toBe(3);
      expect(res.preview).toContain("│a");
      expect(res.served.length).toBeGreaterThan(0);
    });
  });

  it("handles BOM and utf-8 note", async () => {
    await withTempFile("bom.txt", "\uFEFFhello\nworld\n", async ({ cwd }) => {
      const res = await prepareFile("bom.txt", cwd, {});
      expect(res.kind).toBe("text");
      expect(res.bom).toBe("\uFEFF");
      expect(res.normalized).toBe("hello\nworld\n");
    });
  });

  it("respects offset/limit in preview", async () => {
    await withTempFile("paged.txt", "a\nb\nc\nd\ne\n", async ({ cwd }) => {
      const res = await prepareFile("paged.txt", cwd, { offset: 2, limit: 2 });
      expect(res.preview).toContain("│b");
      expect(res.preview).toContain("│c");
      expect(res.preview).not.toContain("│a");
    });
  });

  it("short-circuits directory", async () => {
    await withTempFile("sample.txt", "x\n", async ({ cwd }) => {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(cwd, "subdir"));
      const res = await prepareFile("subdir", cwd, {});
      expect(res.kind).toBe("directory");
      expect(res.preview).toBe("");
      expect(res.fileHashes).toEqual([]);
    });
  });

  it("reports oversize line via preview warning", async () => {
    await withTempFile("big.txt", `${"x".repeat(250 * 1024)}\n`, async ({ cwd }) => {
      const res = await prepareFile("big.txt", cwd, {});
      expect(res.kind).toBe("text");
      expect(res.preview).toContain("exceeds");
    });
  });

  it("serves the anchors the snapshot store already holds, instead of recomputing them", async () => {
    await withTempFile("cache.txt", "hello\n", async ({ cwd }) => {
      const store = await loadHashStore();
      const content = "hello\n";
      await snapshotIOFor(store).upsert(
        join(cwd, "cache.txt"),
        contentChecksum(content),
        1,
        ["ZZZZ"],
        content,
        {},
      );
      const res = await prepareFile("cache.txt", cwd, { store, noPersist: true });
      expect(res.fileHashes).toEqual(["ZZZZ"]);
    });
  });

  it("carries the alignment's inherited line identities for drifted content without persisting", async () => {
    const prior = "alpha\nbravo\ncharlie\n";
    const drifted = "head1\nhead2\nalpha\nbravo\ncharlie\n";
    await withTempFile("drift.txt", drifted, async ({ cwd, path }) => {
      const store = await loadHashStore();
      await snapshotIOFor(store).upsert(
        join(cwd, "drift.txt"),
        contentChecksum(prior),
        3,
        ["AAAA", "BBBB", "CCCC"],
        prior,
        {},
      );
      const res = await prepareFile("drift.txt", cwd, {
        store,
        noPersist: true,
        render: "served",
      });
      expect(res.fileHashes).toHaveLength(5);
      expect(res.lineIds).toEqual([null, null, 1, 2, 3]);
      const committed = store.db
        .prepare("SELECT COUNT(*) AS n FROM file_snapshots WHERE path = ? AND snapshot_hash = ?")
        .get(path, snapshotHashFor(drifted)) as { n: number };
      expect(committed.n).toBe(0);
    });
  });

  it("reads an empty file whose only snapshot row is a legacy 0-line row, rebuilding its walk anchor", async () => {
    await withTempFile("empty-legacy.txt", "", async ({ cwd }) => {
      const store = await loadHashStore();
      upsertSnapshot(store, {
        path: join(cwd, "empty-legacy.txt"),
        snapshotHash: snapshotHashFor(""),
        lineCount: 0,
        hashes: [],
        content: "",
      });
      const res = await prepareFile("empty-legacy.txt", cwd, { store });
      expect(res.kind).toBe("text");
      expect(res.fileHashes).toHaveLength(1);
      expect(res.preview).toContain("[File is empty");
    });
  });

  it("hits the read-created 1-line empty snapshot on a second read, resolving its identity", async () => {
    await withTempFile("empty.txt", "", async ({ cwd }) => {
      const store = await loadHashStore();
      const path = join(cwd, "empty.txt");
      upsertSnapshot(store, {
        path,
        snapshotHash: snapshotHashFor(""),
        lineCount: 1,
        hashes: ["AAAA"],
        content: "",
        lineIds: [41],
      });
      // Ref: docs/spec/content-addressed-line-identity-mvcc.md — the 1-line empty row is a lookup hit, not an alignment miss.
      expect(getSnapshot(store, path, "")).toEqual(["AAAA"]);
      expect(getSnapshotView(store, path, "")?.anchors()).toEqual(["AAAA"]);
      expect(lineIdsByLine(store, path, "")).toEqual([41]);
      const res = await prepareFile("empty.txt", cwd, { store });
      expect(res.kind).toBe("text");
      expect(res.fileHashes).toEqual(["AAAA"]);
      expect(res.preview).toContain("AAAA");
      expect(res.preview).toContain("[File is empty");
    });
  });
});
