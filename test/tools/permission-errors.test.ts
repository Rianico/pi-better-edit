import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { chmodSync, mkdirSync } from "fs";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import register from "../../index";
import { makeFakePiRegistry, withHome, testSessionManager } from "../support/fixtures";
import { shutdownHashStore } from "../../src/hash-store";

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const isWindows = process.platform === "win32";

describe.skipIf(isRoot || isWindows)("permission errors", () => {
  let tempRoot: string;
  let tempDir: string;
  let restoreHome: (() => void) | undefined;

  beforeAll(() => {
    tempRoot = join(process.cwd(), ".tmp");
    mkdirSync(tempRoot, { recursive: true });
    tempDir = mkdtempSync(join(tempRoot, "pi-perm-test-"));
    restoreHome = withHome(tempDir);
  });

  afterAll(() => {
    shutdownHashStore();
    rmSync(tempDir, { recursive: true, force: true });
    restoreHome?.();
  });

  describe("read tool EACCES", () => {
    it("throws 'File is not readable' when file has no permissions", async () => {
      const filePath = join(tempDir, "unreadable.txt");
      writeFileSync(filePath, "secret content", "utf-8");
      chmodSync(filePath, 0o000);

      try {
        const { pi, getTool } = makeFakePiRegistry();
        register(pi);
        const readTool = getTool("read");

        await expect(
          readTool.execute("r1", { file: filePath }, undefined, undefined, {
            cwd: tempDir,
            sessionManager: testSessionManager,
          } as any),
        ).rejects.toThrow("File is not readable");
      } finally {
        chmodSync(filePath, 0o644);
      }
    });
  });

  describe("edit tool EACCES", () => {
    it("throws 'File is not writable' when file has no permissions", async () => {
      const filePath = join(tempDir, "unwritable.txt");
      writeFileSync(filePath, "original content\n", "utf-8");
      chmodSync(filePath, 0o000);

      try {
        const { pi, getTool } = makeFakePiRegistry();
        register(pi);
        const editTool = getTool("edit");

        await expect(
          editTool.execute(
            "e1",
            {
              file: filePath,
              edits: [
                { at: "in-place", anchor_from: "abcc", anchor_to: "abcc", text: "new content" },
              ],
            },
            undefined,
            undefined,
            { cwd: tempDir, sessionManager: testSessionManager } as any,
          ),
        ).rejects.toThrow("File is not writable");
      } finally {
        chmodSync(filePath, 0o644);
      }
    });
  });
});
