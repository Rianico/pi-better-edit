import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function srcFiles(dir = "src"): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...srcFiles(p));
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

describe("C4: single DDL owner per store table", () => {
  it("each of file_snapshots / lineage_chunks / served_session_meta has exactly one CREATE TABLE in src/", () => {
    const files = srcFiles();
    for (const table of ["file_snapshots", "lineage_chunks", "served_session_meta"]) {
      const owners = files.filter((f) =>
        readFileSync(f, "utf-8").includes(`CREATE TABLE IF NOT EXISTS ${table} (`),
      );
      expect(owners, table).toEqual(["src/store-kernel/schema.ts"]);
    }
  });

  it("store-janitor does not probe schema for hasChunks; reclaim no-ops on a table-less db", async () => {
    const janitor = readFileSync("src/store-janitor.ts", "utf-8");
    expect(janitor).not.toContain("PRAGMA table_info(file_snapshots)");
    expect(janitor).not.toContain("hasChunks");
    const { reclaimUnreferencedLineageChunks } = await import("../../src/snapshot-lineage.js");
    const db = new DatabaseSync(":memory:");
    try {
      expect(reclaimUnreferencedLineageChunks(db)).toEqual({ chunks: 0, bytes: 0 });
    } finally {
      db.close();
    }
  });

  it("served-session/session.ts runs no open-time vacuum and no inTransaction alias", () => {
    const session = readFileSync("src/served-session/session.ts", "utf-8");
    expect(session).not.toContain("vacuumSnapshots");
    expect(session).not.toContain("function inTransaction");
  });

  it("pure callers no longer import serve-render from served-session/", () => {
    const pure = [
      ...srcFiles("src/hashline"),
      ...srcFiles("src/mutation-engine"),
      ...srcFiles("src/lifecycle-hooks"),
      "src/edit-diff.ts",
      "src/edit-response.ts",
      "src/noop-guard.ts",
    ];
    for (const f of pure) {
      expect(readFileSync(f, "utf-8"), f).not.toContain("served-session/serve-render");
    }
    expect(statSync("src/serve-render.ts").isFile()).toBe(true);
  });

  it("snapshot-store has no 1-line ensureSnapshotSchema pass-through", () => {
    const idx = readFileSync("src/snapshot-store/index.ts", "utf-8");
    expect(idx).not.toContain("export function ensureSnapshotSchema");
  });

  it("shared contiguous-run + snapshot-row helpers exist in snapshot-lineage and are used by both owners", async () => {
    const mod = await import("../../src/snapshot-lineage.js");
    expect(typeof mod.contiguousRunsOf).toBe("function");
    expect(mod.contiguousRunsOf([3, 1, 2, 2, 7, 5])).toEqual([
      { start: 1, endExclusive: 4 },
      { start: 5, endExclusive: 6 },
      { start: 7, endExclusive: 8 },
    ]);
    const src = srcFiles()
      .map((f) => readFileSync(f, "utf-8"))
      .join("\n");
    expect(src.match(/contiguousRunsOf\(/g)?.length).toBeGreaterThanOrEqual(3);
    expect(readFileSync("src/snapshot-store/index.ts", "utf-8")).toContain(
      "snapshotLineageRowBySnapshotId",
    );
    expect(readFileSync("src/served-session/session.ts", "utf-8")).toContain(
      "snapshotLineageRowBySnapshotId",
    );
  });
});
