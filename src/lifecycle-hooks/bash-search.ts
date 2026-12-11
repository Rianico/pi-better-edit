import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { stripBOM, toLF } from "../edit-diff.js";
import { commitServe } from "../served-session/serve-commit.js";
import { snapshotHashFor } from "../snapshot-store";
import { bashBanner } from "../bash-view-banner.js";
import { fmtServedRows, type ServedRow } from "../served-session/serve-render.js";
import {
  BASH_SEARCH_MAX_FILES,
  BASH_SEARCH_WALK_MAX_FILES,
  SEARCH_MAX_MATCHES,
  SERVED_MAX_LINES,
} from "../constants.js";
import type {
  BashFilesList,
  BashMultiSearch,
  BashRecursiveSearch,
  BashSearch,
} from "../bash-classifier.js";
import { notifyBashViewOnce } from "./bash-notice.js";
import {
  applySliceToServedRows,
  isWalkableDirName,
  parseSearchStdout,
  parseTripleStdout,
  searchRowsWithinBudget,
  singleTextBlock,
} from "./bash-parse.js";
import { loadTextTarget } from "./bash-target.js";
import type { BashDeps, ServedBlocks, ToolContext, ToolResultEvent } from "./types.js";

async function walkSearchFiles(
  rootAbsolute: string,
  rootDisplay: string,
): Promise<Map<string, string> | undefined> {
  const found = new Map<string, string>();
  let root;
  try {
    root = await lstat(rootAbsolute);
  } catch {
    return undefined;
  }
  if (root.isSymbolicLink()) return undefined;
  if (root.isFile()) {
    found.set(rootAbsolute, rootDisplay);
    return found;
  }
  if (!root.isDirectory()) return undefined;
  const queue: Array<{ abs: string; display: string }> = [
    { abs: rootAbsolute, display: rootDisplay },
  ];
  let visited = 0;
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    let entries;
    try {
      entries = await readdir(current.abs, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (isWalkableDirName(entry.name)) {
          queue.push({
            abs: join(current.abs, entry.name),
            display: join(current.display, entry.name),
          });
          if (queue.length > BASH_SEARCH_WALK_MAX_FILES) return undefined;
        }
        continue;
      }
      if (!entry.isFile()) continue;
      visited += 1;
      if (visited > BASH_SEARCH_WALK_MAX_FILES) return undefined;
      found.set(join(current.abs, entry.name), join(current.display, entry.name));
    }
  }
  return found;
}

// Ref: docs/.archive_adrs/0048-bash-serve-admission-display-context-compound.md
async function tripleSplitAmbiguous(
  deps: BashDeps,
  rawLines: readonly string[],
  effCwd: string,
  admitted: ReadonlyMap<string, string>,
): Promise<boolean> {
  if (admitted.size < 2) return false;
  for (const raw of rawLines) {
    const resolved = new Set<string>();
    let idx = raw.indexOf(":");
    while (idx !== -1) {
      const prefix = raw.slice(0, idx);
      const rest = raw.slice(idx + 1);
      const numbered = /^(\d+):[\s\S]*$/.exec(rest);
      const line = numbered === null ? NaN : Number(numbered[1]);
      if (Number.isSafeInteger(line) && line >= 1) {
        try {
          const abs = await deps.resolveTarget(deps.toCwd(prefix, effCwd));
          if (admitted.has(abs)) {
            resolved.add(abs);
            if (resolved.size > 1) return true;
          }
        } catch {
          // HACK: an unresolvable target is not a hit; the scan continues with the next token.
        }
      }
      idx = raw.indexOf(":", idx + 1);
    }
  }
  return false;
}

async function serveMatchTriples(
  deps: BashDeps,
  event: ToolResultEvent,
  ctx: ToolContext,
  input: { effCwd: string; admitted: ReadonlyMap<string, string> },
): Promise<{ content: ServedBlocks } | undefined> {
  const stdoutText = singleTextBlock(event);
  if (stdoutText === undefined) return undefined;
  const normalizedObserved = toLF(stripBOM(stdoutText).text);
  const parsed = parseTripleStdout(normalizedObserved);
  if (parsed === undefined || parsed.length === 0) return undefined;
  if (parsed.length > SEARCH_MAX_MATCHES) return undefined;
  // Ref: docs/.archive_adrs/0048-bash-serve-admission-display-context-compound.md
  const rawLines = normalizedObserved.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  if (await tripleSplitAmbiguous(deps, rawLines, input.effCwd, input.admitted)) return undefined;
  const grouped = new Map<string, Array<{ line: number; content: string }>>();
  for (const row of parsed) {
    const resolved = await deps.resolveTarget(deps.toCwd(row.file, input.effCwd));
    if (!input.admitted.has(resolved)) return undefined;
    const rows = grouped.get(resolved) ?? [];
    if (!rows.some((existing) => existing.line === row.line)) {
      rows.push({ line: row.line, content: row.content });
    }
    grouped.set(resolved, rows);
  }
  for (const rows of grouped.values()) {
    for (let i = 1; i < rows.length; i++) {
      if (rows[i]!.line <= rows[i - 1]!.line) return undefined;
    }
  }
  if (grouped.size === 0 || grouped.size > BASH_SEARCH_MAX_FILES) return undefined;
  const verified: Array<{
    display: string;
    absolutePath: string;
    normalized: string;
    allLines: string[];
    servedRows: ServedRow[];
  }> = [];
  for (const [resolved, rows] of grouped) {
    const display = input.admitted.get(resolved) ?? resolved;
    const target = await loadTextTarget(deps, display, input.effCwd);
    if (target === undefined) return undefined;
    const servedRows: ServedRow[] = [];
    for (const row of rows) {
      // Ref: docs/.archive_adrs/0033-bash-view-interception.md
      if (target.allLines[row.line - 1] !== row.content) return undefined;
      const hash = target.fileHashes[row.line - 1];
      if (hash === undefined) return undefined;
      servedRows.push({ position: row.line - 1, hash });
    }
    verified.push({ display, ...target, servedRows });
  }
  const sessionKey = deps.sessionKeyFor(ctx);
  const blocks: string[] = [];
  for (const group of verified) {
    await commitServe({
      sessionKey,
      path: group.absolutePath,
      servedRows: group.servedRows,
      contentHash: snapshotHashFor(group.normalized),
      spans: { kind: "rows" },
      source: "auto-read",
      content: group.normalized,
      record: { kind: "diff" },
      recorder: deps.recordDiffServes,
    });
    const count = group.servedRows.length;
    blocks.push(
      `[${group.display} (${count} ${count === 1 ? "match" : "matches"})]\n${fmtServedRows(group.servedRows, group.allLines)}`,
    );
  }
  notifyBashViewOnce(ctx, sessionKey);
  return {
    content: [{ type: "text", text: `${bashBanner("search")}\n${blocks.join("\n")}` }],
  };
}

export async function handleBashMultiSearch(
  deps: BashDeps,
  event: ToolResultEvent,
  ctx: ToolContext,
  search: BashMultiSearch,
): Promise<{ content: ServedBlocks } | undefined> {
  if (!search.lineNumbered) return undefined;
  const effCwd = search.baseDir === undefined ? ctx.cwd : deps.toCwd(search.baseDir, ctx.cwd);
  const admitted = new Map<string, string>();
  for (const filePath of search.filePaths) {
    admitted.set(await deps.resolveTarget(deps.toCwd(filePath, effCwd)), filePath);
  }
  return await serveMatchTriples(deps, event, ctx, { effCwd, admitted });
}

export async function handleBashRecursiveSearch(
  deps: BashDeps,
  event: ToolResultEvent,
  ctx: ToolContext,
  search: BashRecursiveSearch,
): Promise<{ content: ServedBlocks } | undefined> {
  if (!search.lineNumbered) return undefined;
  const effCwd = search.baseDir === undefined ? ctx.cwd : deps.toCwd(search.baseDir, ctx.cwd);
  const rootResolved = await deps.resolveTarget(deps.toCwd(search.dirPath, effCwd));
  const walked = await walkSearchFiles(rootResolved, search.dirPath);
  if (walked === undefined) return undefined;
  return await serveMatchTriples(deps, event, ctx, { effCwd, admitted: walked });
}

export async function handleBashFilesList(
  deps: BashDeps,
  event: ToolResultEvent,
  ctx: ToolContext,
  search: BashFilesList,
): Promise<{ content: ServedBlocks } | undefined> {
  const effCwd = search.baseDir === undefined ? ctx.cwd : deps.toCwd(search.baseDir, ctx.cwd);
  const rootDisplay = search.dirPath ?? ".";
  const rootResolved = await deps.resolveTarget(deps.toCwd(rootDisplay, effCwd));
  const walked = await walkSearchFiles(rootResolved, rootDisplay);
  if (walked === undefined) return undefined;
  // Ref: docs/.archive_adrs/0033-bash-view-interception.md
  const stdoutText = singleTextBlock(event);
  if (stdoutText === undefined) return undefined;
  const lines = toLF(stripBOM(stdoutText).text).split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0 || lines.length > BASH_SEARCH_MAX_FILES) return undefined;
  for (const entry of lines) {
    if (entry === "" || !walked.has(await deps.resolveTarget(deps.toCwd(entry, effCwd)))) {
      return undefined;
    }
  }
  return {
    content: [{ type: "text", text: `${bashBanner("file-list")}\n${lines.join("\n")}` }],
  };
}

export async function handleBashSearch(
  deps: BashDeps,
  event: ToolResultEvent,
  ctx: ToolContext,
  search: BashSearch,
  observedText?: string,
): Promise<{ content: ServedBlocks } | undefined> {
  const effCwd = search.baseDir === undefined ? ctx.cwd : deps.toCwd(search.baseDir, ctx.cwd);
  const resolvedPath = await deps.resolveTarget(deps.toCwd(search.filePath, effCwd));
  await deps.valAccess(resolvedPath, search.filePath);
  const file = await deps.loadFileKindAndText(resolvedPath, {
    maxLines: SERVED_MAX_LINES,
    displayPath: search.filePath,
  });
  if (file.kind === "directory") {
    if (search.program !== "rg") return undefined;
    return await handleBashRecursiveSearch(deps, event, ctx, {
      program: "rg",
      pattern: search.pattern,
      dirPath: search.filePath,
      lineNumbered: search.lineNumbered,
      ...(search.baseDir !== undefined ? { baseDir: search.baseDir } : {}),
    });
  }
  if (file.kind !== "text") return undefined;
  const stdoutText = observedText ?? singleTextBlock(event);
  if (stdoutText === undefined) return undefined;
  const rows = parseSearchStdout(
    toLF(stripBOM(stdoutText).text),
    search.context === undefined ? undefined : { context: true },
  );
  if (rows === undefined || rows.length === 0) return undefined;
  const matchLines = searchRowsWithinBudget(rows, search.context);
  if (matchLines === undefined) return undefined;
  // Ref: docs/.archive_adrs/0048-bash-serve-admission-display-context-compound.md
  for (let i = 1; i < rows.length; i++) {
    if (rows[i]!.line <= rows[i - 1]!.line) return undefined;
  }
  const { normalized, fileHashes, absolutePath } = await deps.readNormFile(
    search.filePath,
    effCwd,
    {
      maxLines: SERVED_MAX_LINES,
      preloadedFile: file,
    },
  );
  const diskLines = deps.visLines(normalized);
  const servedRows: ServedRow[] = [];
  for (const { line, content } of rows) {
    if (diskLines[line - 1] !== content) return undefined;
    const hash = fileHashes[line - 1];
    if (hash === undefined) return undefined;
    servedRows.push({ position: line - 1, hash });
  }
  // Ref: docs/.archive_adrs/0039-compound-bash-view-interception.md
  const shownRows = applySliceToServedRows(servedRows, search.sliceOps ?? []);
  if (shownRows.length === 0) return undefined;
  // Ref: docs/.archive_adrs/0048-bash-serve-admission-display-context-compound.md
  const shownMatchRows = shownRows.filter((row) => matchLines.has(row.position + 1)).length;
  const shownContextRows = shownRows.length - shownMatchRows;
  const sessionKey = deps.sessionKeyFor(ctx);
  await commitServe({
    sessionKey,
    path: absolutePath,
    servedRows: shownRows,
    contentHash: snapshotHashFor(normalized),
    spans: { kind: "rows" },
    source: "auto-read",
    content: normalized,
    record: { kind: "diff" },
    recorder: deps.recordDiffServes,
  });
  const matchNoun = shownMatchRows === 1 ? "match" : "matches";
  const contextNoun = shownContextRows === 1 ? "line" : "lines";
  const matches = `${shownMatchRows} ${matchNoun}`;
  const count =
    shownContextRows === 0 ? matches : `${matches}, ${shownContextRows} context ${contextNoun}`;
  const header = `${bashBanner("search")}\n[${search.filePath} (${count})]`;
  notifyBashViewOnce(ctx, sessionKey);
  return {
    content: [{ type: "text", text: `${header}\n${fmtServedRows(shownRows, diskLines)}` }],
  };
}
