/**
 * SAFETY: Edit-range version diagnostic — the producer emits `edits[].range` for the pi-lens read
 * guard (#377), and the consumer side only reads it from the release floors below. The funnel is
 * deliberately non-blocking: an unreadable version, an unmet floor, or a missing package warns at
 * most once and never changes the edit path.
 *
 * HOW the installed versions are located: pi-lens is an npm extension under pi's agent tree, and
 * pi is the host package (its manifest is found by walking up from the running entry point). Both
 * readers are best-effort and return undefined rather than throwing.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** First pi release that runs the `prepareArguments` seam this producer relies on. */
export const PI_EDIT_RANGE_FLOOR = "1.8.0";

/** First pi-lens release containing #6070, the consumer of `edits[].range`. Confirm at release. */
export const PI_LENS_EDIT_RANGE_FLOOR = "4.6.1";

type VersionReader = () => string | undefined;
type Warn = (message: string) => void;

function readVersionFile(path: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (typeof parsed === "object" && parsed !== null) {
      const version = (parsed as { version?: unknown }).version;
      if (typeof version === "string") return version;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function agentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR;
  if (configured !== undefined && configured.length > 0) return configured;
  return join(process.env.HOME ?? homedir(), ".pi", "agent");
}

/** Walk up from a file until a manifest with one of the expected names is found. */
function versionFromAncestor(start: string, names: readonly string[]): string | undefined {
  let current = dirname(start);
  for (let depth = 0; depth < 12; depth += 1) {
    const manifest = join(current, "package.json");
    if (existsSync(manifest)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(manifest, "utf-8"));
        const name =
          typeof parsed === "object" && parsed !== null
            ? (parsed as { name?: unknown }).name
            : undefined;
        if (typeof name === "string" && names.includes(name)) {
          const version =
            typeof parsed === "object" && parsed !== null
              ? (parsed as { version?: unknown }).version
              : undefined;
          if (typeof version === "string") return version;
        }
      } catch {
        return undefined;
      }
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

function readInstalledPiVersion(): string | undefined {
  let fromEntry: string | undefined;
  try {
    const entry = process.argv[1];
    if (entry !== undefined) {
      fromEntry = versionFromAncestor(realpathSync(entry), ["@earendil-works/pi-coding-agent"]);
    }
  } catch {
    fromEntry = undefined;
  }
  if (fromEntry !== undefined) return fromEntry;
  try {
    const resolved = createRequire(import.meta.url).resolve("@earendil-works/pi-coding-agent");
    return versionFromAncestor(resolved, ["@earendil-works/pi-coding-agent"]);
  } catch {
    return undefined;
  }
}

function readInstalledLensVersion(): string | undefined {
  const root = agentDir();
  const candidates = [
    join(root, "npm", "node_modules", "pi-lens", "package.json"),
    join(root, "extensions", "pi-lens", "package.json"),
    join(process.cwd(), "node_modules", "pi-lens", "package.json"),
  ];
  for (const candidate of candidates) {
    const version = readVersionFile(candidate);
    if (version !== undefined) return version;
  }
  return undefined;
}

/** Compare dotted versions; a prerelease sorts below its release. Unparseable input compares equal. */
export function compareVersions(left: string, right: string): number {
  const parse = (value: string): { parts: number[]; prerelease: boolean } | undefined => {
    const match = /^\s*v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/.exec(value);
    if (match === null) return undefined;
    return {
      parts: [Number(match[1]), Number(match[2]), Number(match[3])],
      prerelease: match[4] !== undefined,
    };
  };
  const a = parse(left);
  const b = parse(right);
  if (a === undefined || b === undefined) return 0;
  for (let index = 0; index < 3; index += 1) {
    const delta = a.parts[index]! - b.parts[index]!;
    if (delta !== 0) return delta;
  }
  if (a.prerelease === b.prerelease) return 0;
  return a.prerelease ? -1 : 1;
}

export interface EditRangeFloorOptions {
  readPiVersion?: VersionReader;
  readLensVersion?: VersionReader;
  warn?: Warn;
}

/**
 * Build the session_start sink. It reads both versions at most once and prints at most one warning,
 * so a reload or a second session in the same process stays quiet.
 */
export function createEditRangeFloorWarning(options: EditRangeFloorOptions = {}): () => void {
  const readPiVersion = options.readPiVersion ?? readInstalledPiVersion;
  const readLensVersion = options.readLensVersion ?? readInstalledLensVersion;
  const warn = options.warn ?? ((message: string) => console.error(message));
  let warned = false;
  return () => {
    if (warned) return;
    warned = true;
    const pi = readPiVersion();
    const lens = readLensVersion();
    const unmet: string[] = [];
    if (pi !== undefined && compareVersions(pi, PI_EDIT_RANGE_FLOOR) < 0) {
      unmet.push(`pi ${pi} < ${PI_EDIT_RANGE_FLOOR}`);
    }
    if (lens !== undefined && compareVersions(lens, PI_LENS_EDIT_RANGE_FLOOR) < 0) {
      unmet.push(`pi-lens ${lens} < ${PI_LENS_EDIT_RANGE_FLOOR}`);
    }
    if (unmet.length === 0) return;
    warn(
      `[pi-better-edit] edit line ranges stay off: the pi-lens read guard needs pi >= ${PI_EDIT_RANGE_FLOOR} and pi-lens >= ${PI_LENS_EDIT_RANGE_FLOOR} (found ${unmet.join(", ")}). Editing is unaffected.`,
    );
  };
}
