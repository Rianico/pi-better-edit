import { SERVED_MAX_LINES } from "../constants.js";
import type { BashDeps } from "./types.js";

/**
 * The one text-target pipeline for every bash serve seam: resolve the display
 * path against the effective cwd, access-check it, classify it, and — for a
 * text file — re-read it normalized with per-line hashes. A directory verdict
 * is returned (not swallowed) because the single-file search seam delegates
 * `rg` directory operands to the recursive walk; every other non-text kind
 * declines (`undefined`). `write.ts` deliberately keeps its own inline load:
 * its auto-read error-as-content semantics and `WriteDeps` shape differ from
 * the bash serve seams this loader unifies.
 */
export type LoadedTextTarget =
  | { kind: "directory"; absolutePath: string }
  | {
      kind: "text";
      absolutePath: string;
      normalized: string;
      fileHashes: string[];
      allLines: string[];
      originalEnding: string;
      text: string;
    };

export async function loadTextTarget(
  deps: BashDeps,
  displayPath: string,
  effCwd: string,
): Promise<LoadedTextTarget | undefined> {
  const resolvedPath = await deps.resolveTarget(deps.toCwd(displayPath, effCwd));
  await deps.valAccess(resolvedPath, displayPath);
  const file = await deps.loadFileKindAndText(resolvedPath, {
    maxLines: SERVED_MAX_LINES,
    displayPath,
  });
  if (file.kind === "directory") return { kind: "directory", absolutePath: resolvedPath };
  if (file.kind !== "text") return undefined;
  const { normalized, fileHashes, absolutePath, originalEnding } = await deps.readNormFile(
    displayPath,
    effCwd,
    {
      maxLines: SERVED_MAX_LINES,
      preloadedFile: file,
    },
  );
  return {
    kind: "text",
    absolutePath,
    normalized,
    fileHashes,
    allLines: deps.visLines(normalized),
    originalEnding,
    text: file.text,
  };
}
