import { describe, expect, it, vi, beforeAll, afterEach } from "vitest";
import { mkdtemp, rm } from "fs/promises";
import { join } from "path";

import { loadHashStore, shutdownHashStore } from "../../src/hash-store";
import { snapshotHashFor } from "../../src/snapshot-store";
import { getServed, loadLeases } from "../../src/served-session/index.js";
import { commitServe } from "../../src/served-session/serve-commit.js";
import { initHasher } from "../../src/hashline/hash-identity.js";
import {
  addServedSpanObserver,
  clearServedSpanObserversForTests,
  type ServedSpanNotification,
} from "../../src/served-spans.js";
import { getWritableTempRoot, materializedLineHashes } from "../support/fixtures";

const SESSION = "serve-commit-test";

beforeAll(async () => {
  await initHasher();
});

afterEach(() => {
  clearServedSpanObserversForTests();
});

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(await getWritableTempRoot(), "serve-commit-test-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", "");
  try {
    await run(home);
  } finally {
    shutdownHashStore();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

describe("commitServe — the serve commit has one owner", () => {
  it("commits the mirror, grants leases, then notifies — in that order", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const path = join(home, "order.txt");
      const content = "alpha\nbravo\n";
      const hashes = await materializedLineHashes(content, path);
      const servedRows = hashes.map((hash, position) => ({ position, hash }));
      const observed: Array<{
        served: (string | null)[];
        anchors: string[];
        notification: ServedSpanNotification;
      }> = [];
      addServedSpanObserver((notification) => {
        observed.push({
          served: getServed(store, SESSION, path),
          anchors: loadLeases(store, SESSION, path).map((lease) => lease.anchor),
          notification,
        });
      });

      await commitServe({
        sessionKey: SESSION,
        path,
        servedRows,
        contentHash: snapshotHashFor(content),
        spans: { kind: "page", lineCount: 2 },
        source: "auto-read",
        content,
        record: { kind: "diff", resultLineCount: 2, firstChangedLine: 1 },
      });

      expect(observed).toHaveLength(1);
      expect(observed[0]!.served).toEqual(hashes);
      expect(observed[0]!.anchors).toEqual(hashes);
      expect(observed[0]!.notification).toEqual({
        filePath: path,
        spans: [{ startLine: 1, lineCount: 2 }],
        source: "auto-read",
        content,
      });
    });
  });

  it("a failed lease grant still records the mirror and still notifies, without throwing", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const path = join(home, "lease-boom.txt");
      const content = "alpha\nbravo\n";
      const hashes = await materializedLineHashes(content, path);
      const servedRows = hashes.map((hash, position) => ({ position, hash }));
      const observed: ServedSpanNotification[] = [];
      addServedSpanObserver((notification) => {
        observed.push(notification);
      });
      store.db.exec(
        "CREATE TRIGGER fail_lease BEFORE INSERT ON served_leases " +
          "BEGIN SELECT RAISE(ABORT, 'lease boom'); END;",
      );

      await expect(
        commitServe({
          sessionKey: SESSION,
          path,
          servedRows,
          contentHash: snapshotHashFor(content),
          spans: { kind: "page", lineCount: 2 },
          source: "auto-read",
          content,
          record: { kind: "diff", resultLineCount: 2, firstChangedLine: 1 },
        }),
      ).resolves.toBeUndefined();

      expect(getServed(store, SESSION, path)).toEqual(hashes);
      expect(loadLeases(store, SESSION, path)).toEqual([]);
      expect(observed).toHaveLength(1);
    });
  });

  it("derives spans from the rows when the policy says rows", async () => {
    const recorder = vi.fn(async () => {});
    const observed: ServedSpanNotification[] = [];
    addServedSpanObserver((notification) => {
      observed.push(notification);
    });
    const servedRows = [
      { position: 1, hash: "AAA1" },
      { position: 3, hash: "BBB2" },
    ];

    await commitServe({
      sessionKey: SESSION,
      path: "/tmp/rows.txt",
      servedRows,
      contentHash: "snap",
      spans: { kind: "rows" },
      source: "diff",
      record: { kind: "diff" },
      recorder,
    });

    expect(observed.map((notification) => notification.spans)).toEqual([
      [
        { startLine: 2, lineCount: 1 },
        { startLine: 4, lineCount: 1 },
      ],
    ]);
    expect(recorder).toHaveBeenCalledWith({
      sessionKey: SESSION,
      path: "/tmp/rows.txt",
      servedRows,
      contentHash: "snap",
    });
  });

  it("notifies nothing for a zero-line page", async () => {
    const recorder = vi.fn(async () => {});
    const observer = vi.fn();
    addServedSpanObserver(observer);

    await commitServe({
      sessionKey: SESSION,
      path: "/tmp/empty.txt",
      servedRows: [{ position: 0, hash: "AAA1" }],
      contentHash: "snap",
      spans: { kind: "page", lineCount: 0 },
      source: "auto-read",
      record: { kind: "diff" },
      recorder,
    });

    expect(observer).not.toHaveBeenCalled();
    expect(recorder).toHaveBeenCalledOnce();
  });

  it("records nothing and notifies nothing for a preview commit", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const path = join(home, "preview.txt");
      const recorder = vi.fn(async () => {});
      const observer = vi.fn();
      addServedSpanObserver(observer);

      await commitServe({
        sessionKey: SESSION,
        path,
        servedRows: [{ position: 0, hash: "AAA1" }],
        contentHash: "snap",
        spans: { kind: "rows" },
        source: "reject-and-serve",
        record: { kind: "none" },
        recorder,
      });

      expect(recorder).not.toHaveBeenCalled();
      expect(observer).not.toHaveBeenCalled();
      expect(getServed(store, SESSION, path)).toEqual([]);
    });
  });

  it("propagates a record failure when the commit is not best-effort", async () => {
    const boom = new Error("record boom");
    const recorder = vi.fn(async () => {
      throw boom;
    });
    const observer = vi.fn();
    addServedSpanObserver(observer);

    await expect(
      commitServe({
        sessionKey: SESSION,
        path: "/tmp/propagate.txt",
        servedRows: [{ position: 0, hash: "AAA1" }],
        contentHash: "snap",
        spans: { kind: "rows" },
        source: "reject-and-serve",
        record: { kind: "diff" },
        recorder,
        onRecordFailure: "propagate",
      }),
    ).rejects.toBe(boom);
    expect(observer).not.toHaveBeenCalled();
  });

  it("swallows a record failure by default and still notifies", async () => {
    const recorder = vi.fn(async () => {
      throw new Error("record boom");
    });
    const observer = vi.fn();
    addServedSpanObserver(observer);

    await expect(
      commitServe({
        sessionKey: SESSION,
        path: "/tmp/swallow.txt",
        servedRows: [{ position: 0, hash: "AAA1" }],
        contentHash: "snap",
        spans: { kind: "rows" },
        source: "auto-read",
        record: { kind: "diff" },
        recorder,
      }),
    ).resolves.toBeUndefined();
    expect(observer).toHaveBeenCalledOnce();
  });
});
