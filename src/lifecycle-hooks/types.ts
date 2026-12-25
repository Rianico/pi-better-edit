import type { ServedRow } from "../served-session/serve-render.js";
import type { EditDetails } from "../edit-response.js";
import type { NormFile, ReadNormOptions } from "../file-reader.js";
import type { LFile, LoadFileOptions } from "../file-kind.js";
import type { Hasher } from "../hashline/hasher.js";
import type { TruncationResult } from "@earendil-works/pi-coding-agent";

import type { DisplayTransform } from "../bash-classifier.js";

export type ToolResultEvent = {
  toolName: string;
  isError: boolean;
  input?: Record<string, unknown>;
  content?: Array<{ type: string; text: string }>;
  details?: EditDetails;
};

export type ToolContext = {
  cwd: string;
  sessionManager?: { getSessionId(): string };
  ui: { notify: (msg: string, level: string) => void };
};

export type ServedBlocks = Array<{ type: string; text: string }>;

type SessionKeyFor = (ctx?: { sessionManager?: { getSessionId(): string } }) => string;

type FmtReadPreview = (
  normalized: string,
  opts: {
    offset?: number;
    limit?: number;
    sectionHeader?: (startLine: number, endLine: number, totalLines: number) => string;
    windows?: Array<{ offset: number; limit: number }>;
  },
  fileHashes: string[],
  absolutePath: string,
  maxBytes: number,
  maxLines: number,
) => Promise<{ text: string; truncation?: TruncationResult; served: ServedRow[] }>;

type RecordDiffServes = (input: {
  sessionKey: string;
  path: string;
  servedRows: ServedRow[];
  /**
   * Committed `file_snapshots.snapshot_hash` of the content served; binds the leases granted.
   * Absent when the materialization transaction already granted them (#395) — mirror-only.
   */
  contentHash?: string;
  /** SAFETY: mirror-binding only — `contentHash` binds the mirror but grants no leases (materialization already granted them, #455). */
  mirrorOnly?: boolean;
  resultLineCount?: number;
  firstChangedLine?: number;
  lastChangedLine?: number;
}) => Promise<void>;

export type SessionStartDeps = {
  initHasher: () => Promise<Hasher>;
  pruneMissingAll: () => Promise<void>;
};

export type WriteDeps = {
  clearUndo: (path: string, sessionKey: string) => Promise<void>;
  resolveTarget: (path: string) => Promise<string>;
  toCwd: (path: string, cwd: string) => string;
  valAccess: (resolved: string, display: string) => Promise<void>;
  loadFileKindAndText: (path: string, opts?: LoadFileOptions) => Promise<LFile>;
  readNormFile: (displayPath: string, cwd: string, opts?: ReadNormOptions) => Promise<NormFile>;
  fmtReadPreview: FmtReadPreview;
  recordDiffServes: RecordDiffServes;
  sessionKeyFor: SessionKeyFor;
  visLines: (s: string) => string[];
};

export type EditDeps = {
  finalizeToolResult: (details: EditDetails) => {
    content: ServedBlocks;
    servedRows?: ServedRow[];
  };
  recordDiffServes: RecordDiffServes;
  resolveTarget: (path: string) => Promise<string>;
  toCwd: (path: string, cwd: string) => string;
  sessionKeyFor: SessionKeyFor;
};

export type BashDeps = {
  resolveTarget: (path: string) => Promise<string>;
  toCwd: (path: string, cwd: string) => string;
  valAccess: (resolved: string, display: string) => Promise<void>;
  loadFileKindAndText: (path: string, opts?: LoadFileOptions) => Promise<LFile>;
  readNormFile: (displayPath: string, cwd: string, opts?: ReadNormOptions) => Promise<NormFile>;
  fmtReadPreview: FmtReadPreview;
  recordDiffServes: RecordDiffServes;
  sessionKeyFor: SessionKeyFor;
  visLines: (s: string) => string[];
  /** (docs/.archive_adrs/0048-bash-serve-admission-display-context-compound.md D2) re-run the terminal display transform on the exact raw head bytes. */
  runDisplayTransform: (transform: DisplayTransform, input: string) => Promise<string | undefined>;
};

export type LifecycleDeps = SessionStartDeps & WriteDeps & EditDeps & BashDeps;
