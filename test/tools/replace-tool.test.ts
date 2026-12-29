import { describe, expect, it } from "vitest";
import { join } from "path";
import { readFile } from "fs/promises";
import { lineHashes } from "../../src/hashline/anchor-allocator.js";
import { editToolSchema } from "../../src/edit";
import {
  setupIntegrationTest,
  withTempFile,
  useTestHome,
  testSessionManager,
} from "../support/fixtures";
useTestHome();

describe("editToolSchema", () => {
  it("has the object-root { file, edits } shape", () => {
    const schema = editToolSchema as any;
    expect(schema.type).toBe("object");
    expect(schema.properties.file.type).toBe("string");
    expect(schema.properties.file.minLength).toBe(1);
    expect(schema.properties.edits.type).toBe("array");
    expect(schema.properties.edits.items.type).toBe("object");
    expect(schema.properties.edits.items.properties.anchor_from.type).toBe("string");
    expect(schema.properties.edits.items.properties.anchor_to.type).toBe("string");
    expect(schema.properties.edits.items.properties.text.anyOf).toEqual([
      { type: "string", description: 'Bare file content for the range; use "" to delete' },
      { type: "null" },
    ]);
    expect(Object.keys(schema.properties.edits.items.properties).sort()).toEqual([
      "anchor_from",
      "anchor_to",
      "at",
      "range",
      "text",
      "text_ref",
    ]);
  });
});

describe("regEdit", () => {
  it("edits a single line via execute", async () => {
    await withTempFile("sample.txt", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.txt"));
      await readTool.execute("r1", { file: "sample.txt" }, undefined, undefined, {
        cwd,
        sessionManager: testSessionManager,
      } as any);
      const result = await editTool.execute(
        "e1",
        {
          file: "sample.txt",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        { cwd, sessionManager: testSessionManager } as any,
      );

      expect(result.content[0].text).toContain("Successfully edited");
      expect(result.content[0].text).toContain("Added 1 line(s), removed 1 line(s).");
    });
  });

  it("edits a range of lines via execute", async () => {
    await withTempFile("sample.txt", "aaa\nbbb\nccc\nddd\n", async ({ cwd }) => {
      const { readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\nddd\n", join(cwd, "sample.txt"));
      await readTool.execute("r1", { file: "sample.txt" }, undefined, undefined, {
        cwd,
        sessionManager: testSessionManager,
      } as any);

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.txt",
          edits: [
            { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[2]!, text: "BBB\nCCC" },
          ],
        },
        undefined,
        undefined,
        { cwd, sessionManager: testSessionManager } as any,
      );

      expect(result.content[0].text).toContain("Successfully edited");
      expect(result.content[0].text).toContain("Added 2 line(s), removed 2 line(s).");
    });
  });

  it("deletes a line via execute (empty content_lines)", async () => {
    await withTempFile("sample.txt", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.txt"));
      await readTool.execute("r1", { file: "sample.txt" }, undefined, undefined, {
        cwd,
        sessionManager: testSessionManager,
      } as any);

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.txt",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "" }],
        },
        undefined,
        undefined,
        { cwd, sessionManager: testSessionManager } as any,
      );

      expect(result.content[0].text).toContain("Successfully edited");
      expect(result.content[0].text).toContain("Added 0 line(s), removed 1 line(s).");
    });
  });

  it("reports noop when content is unchanged", async () => {
    await withTempFile("sample.txt", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.txt"));
      await readTool.execute("r1", { file: "sample.txt" }, undefined, undefined, {
        cwd,
        sessionManager: testSessionManager,
      } as any);

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.txt",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "bbb" }],
        },
        undefined,
        undefined,
        { cwd, sessionManager: testSessionManager } as any,
      );

      expect(result.content[0].text).toContain("No changes made");
      expect(result.details.classification).toBe("noop");
    });
  });

  it("rejects stale anchors with [E_STALE_ANCHOR]", async () => {
    await withTempFile("sample.txt", "aaa\nbbb\n", async ({ cwd }) => {
      const { editTool } = setupIntegrationTest(cwd);

      await expect(
        editTool.execute(
          "e1",
          {
            file: "sample.txt",
            edits: [{ at: "in-place", anchor_from: "ZZZZ", anchor_to: "ZZZZ", text: "x" }],
          },
          undefined,
          undefined,
          { cwd, sessionManager: testSessionManager } as any,
        ),
      ).rejects.toThrow(/E_UNKNOWN_ANCHOR/);
    });
  });

  it("rejects deleting an entire non-empty file", async () => {
    await withTempFile("sample.txt", "aaa\nbbb\n", async ({ cwd }) => {
      const { readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\n", join(cwd, "sample.txt"));
      await readTool.execute("r1", { file: "sample.txt" }, undefined, undefined, {
        cwd,
        sessionManager: testSessionManager,
      } as any);

      await expect(
        editTool.execute(
          "e1",
          {
            file: "sample.txt",
            edits: [{ at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[1]!, text: "" }],
          },
          undefined,
          undefined,
          { cwd, sessionManager: testSessionManager } as any,
        ),
      ).rejects.toThrow(/E_EMPTY_RANGE/);
    });
  });

  it("rejects unknown fields at top level via schema validation", async () => {
    await withTempFile("sample.txt", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.txt"));
      await readTool.execute("r1", { file: "sample.txt" }, undefined, undefined, {
        cwd,
        sessionManager: testSessionManager,
      } as any);

      await expect(
        editTool.execute(
          "e1",
          {
            at: "in-place",
            path: "sample.txt",
            anchor_from: hashes[1]!,
            anchor_to: hashes[1]!,
            replace_with: "BBB",
            unknown_field: "bad",
          } as any,
          undefined,
          undefined,
          { cwd, sessionManager: testSessionManager } as any,
        ),
      ).rejects.toThrow(/E_BAD_PAYLOAD/);
    });
  });

  it("reports metrics with edits_attempted = 1", async () => {
    await withTempFile("sample.txt", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.txt"));
      await readTool.execute("r1", { file: "sample.txt" }, undefined, undefined, {
        cwd,
        sessionManager: testSessionManager,
      } as any);

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.txt",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        { cwd, sessionManager: testSessionManager } as any,
      );

      expect(result.details.metrics.edits_attempted).toBe(1);
      expect(result.details.metrics.classification).toBe("applied");
    });
  });

  it("preserves CRLF line endings", async () => {
    await withTempFile("crlf.txt", "alpha\r\nbeta\r\ngamma\r\n", async ({ cwd, path }) => {
      const { readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("alpha\nbeta\ngamma\n", path);
      await readTool.execute("r1", { file: "crlf.txt" }, undefined, undefined, {
        cwd,
        sessionManager: testSessionManager,
      } as any);

      await editTool.execute(
        "e1",
        {
          file: "crlf.txt",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BETA" }],
        },
        undefined,
        undefined,
        { cwd, sessionManager: testSessionManager } as any,
      );

      const content = await readFile(path, "utf-8");
      expect(content).toBe("alpha\r\nBETA\r\ngamma\r\n");
    });
  });
});
