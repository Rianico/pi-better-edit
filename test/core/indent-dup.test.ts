import { describe, expect, it } from "vitest";
import { lineHashes } from "../../src/hashline/anchor-allocator.js";
import { resEdit } from "../../src/hashline/resolve.js";
import { applyEdit } from "../../src/hashline/apply.js";
import { useTestHome } from "../support/fixtures";

const home = useTestHome();

describe("indentation: pure edit preserves duplicates verbatim", () => {
  it("preserves leading duplication when indentation matches exactly — no stripping", async () => {
    const file = "  foo\nbar\n  baz";
    const hashes = await lineHashes(file, home.testPath);
    const result = applyEdit(
      file,
      resEdit({ anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "  foo\n  bar" }),
      undefined,
      undefined,
      { filePath: home.testPath },
    );
    expect(result.content).toBe("  foo\n  foo\n  bar\n  baz");
  });

  it("preserves leading duplication when both indentation and content match — no stripping", async () => {
    const file = "  foo\n  bar\n  baz";
    const hashes = await lineHashes(file, home.testPath);
    const result = applyEdit(
      file,
      resEdit({ anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "  foo\n  new" }),
      undefined,
      undefined,
      { filePath: home.testPath },
    );
    expect(result.content).toBe("  foo\n  foo\n  new\n  baz");
  });
});
