import { SERVED_MAX_LINES } from "../constants.js";
import type { BashDeps } from "./types.js";

export async function loadTextTarget(
  deps: BashDeps,
  displayPath: string,
  effCwd: string,
): Promise<
  { absolutePath: string; normalized: string; fileHashes: string[]; allLines: string[] } | undefined
> {
  const resolvedPath = await deps.resolveTarget(deps.toCwd(displayPath, effCwd));
  await deps.valAccess(resolvedPath, displayPath);
  const file = await deps.loadFileKindAndText(resolvedPath, {
    maxLines: SERVED_MAX_LINES,
    displayPath,
  });
  if (file.kind !== "text") return undefined;
  const { normalized, fileHashes, absolutePath } = await deps.readNormFile(displayPath, effCwd, {
    maxLines: SERVED_MAX_LINES,
    preloadedFile: file,
  });
  return { absolutePath, normalized, fileHashes, allLines: deps.visLines(normalized) };
}

export async function resolveSegmentFile(
  deps: BashDeps,
  filePath: string,
  effCwd: string,
): Promise<
  { normalized: string; allLines: string[]; fileHashes: string[]; diskLines: string[] } | undefined
> {
  const resolvedPath = await deps.resolveTarget(deps.toCwd(filePath, effCwd));
  await deps.valAccess(resolvedPath, filePath);
  const file = await deps.loadFileKindAndText(resolvedPath, {
    maxLines: SERVED_MAX_LINES,
    displayPath: filePath,
  });
  if (file.kind !== "text") return undefined;
  const { normalized, fileHashes } = await deps.readNormFile(filePath, effCwd, {
    maxLines: SERVED_MAX_LINES,
    preloadedFile: file,
  });
  const allLines = deps.visLines(normalized);
  return { normalized, allLines, fileHashes, diskLines: allLines };
}
