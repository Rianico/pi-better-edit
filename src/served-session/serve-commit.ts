import {
  hasFullContentObservers,
  hasSlicesContentObservers,
  spanTextsForLines,
  notifyServedSpans,
  servedRowsToSpans,
  type ServedSpan,
  type ServedSpanNotification,
} from "../served-spans.js";
import { reportDiagnostic } from "../diagnostics.js";
import type { ServedRow } from "../serve-render.js";
import { recordAnchorLine, sliceServedLines } from "./anchor-line-map.js";
import { createSessionHandle } from "./session.js";

/**
 * The one owner of the serve commit for a page: record the served mirror (and, inside the existing
 * writer, grant the leases), then notify span consumers. The order is the contract — a consumer
 * that hears about a page may read its mirror and lease, so both must be durable first.
 *
 * The commit does not re-grant: `writeServeRecord` owns the mirror-then-grant pair and its
 * best-effort grant policy, and splitting them here would change the durability grade.
 */
type ServeSpanPolicy = { kind: "page"; lineCount: number } | { kind: "rows" };

type ServeCommitRecord =
  | { kind: "diff"; resultLineCount?: number; firstChangedLine?: number; lastChangedLine?: number }
  | { kind: "rejection"; lineCount: number }
  | { kind: "none" };

type ServeRecorder = (input: {
  sessionKey: string;
  path: string;
  servedRows: ServedRow[];
  /**
   * Absent for an edit or undo commit: the materialization transaction already granted those
   * leases (sparsely, #395), so the serve record is mirror-only.
   */
  contentHash?: string;
  /** SAFETY: mirror-binding only — `contentHash` binds the mirror but grants no leases; the materialization transaction already granted them (#455). */
  mirrorOnly?: boolean;
  resultLineCount?: number;
  firstChangedLine?: number;
  lastChangedLine?: number;
}) => Promise<void>;

interface ServeCommitInput {
  sessionKey: string;
  path: string;
  contentHash?: string;
  servedRows: ServedRow[];
  mirrorOnly?: boolean;
  spans: ServeSpanPolicy;
  source: ServedSpanNotification["source"];
  content?: string;
  record: ServeCommitRecord;
  onRecordFailure?: "swallow" | "propagate";
  recorder?: ServeRecorder;
}

export const recordDiffServes: ServeRecorder = async (input) => {
  await createSessionHandle(input.sessionKey, input.path).recordDiff(input.servedRows, {
    ...(input.contentHash !== undefined ? { contentHash: input.contentHash } : {}),
    ...(input.mirrorOnly !== undefined ? { mirrorOnly: input.mirrorOnly } : {}),
    ...(input.resultLineCount !== undefined ? { resultLineCount: input.resultLineCount } : {}),
    ...(input.firstChangedLine !== undefined ? { firstChangedLine: input.firstChangedLine } : {}),
    ...(input.lastChangedLine !== undefined ? { lastChangedLine: input.lastChangedLine } : {}),
  });
};

async function recordServe(input: ServeCommitInput): Promise<void> {
  if (input.record.kind === "diff") {
    await (input.recorder ?? recordDiffServes)({
      sessionKey: input.sessionKey,
      path: input.path,
      servedRows: input.servedRows,
      ...(input.contentHash !== undefined ? { contentHash: input.contentHash } : {}),
      ...(input.mirrorOnly !== undefined ? { mirrorOnly: input.mirrorOnly } : {}),
      ...(input.record.resultLineCount !== undefined
        ? { resultLineCount: input.record.resultLineCount }
        : {}),
      ...(input.record.firstChangedLine !== undefined
        ? { firstChangedLine: input.record.firstChangedLine }
        : {}),
      ...(input.record.lastChangedLine !== undefined
        ? { lastChangedLine: input.record.lastChangedLine }
        : {}),
    });
    return;
  }
  if (input.record.kind !== "rejection") return;
  await createSessionHandle(input.sessionKey, input.path).recordServeFeedback(
    input.servedRows,
    "live",
    input.record.lineCount,
    input.contentHash,
  );
}

function spansFor(policy: ServeSpanPolicy, servedRows: ServedRow[]): ServedSpan[] {
  if (policy.kind === "rows") return servedRowsToSpans(servedRows);
  return policy.lineCount > 0 ? [{ startLine: 1, lineCount: policy.lineCount }] : [];
}

export async function commitServe(input: ServeCommitInput): Promise<void> {
  if (input.record.kind === "none") return;
  if (input.servedRows.length > 0) {
    try {
      await recordServe(input);
      if (input.content !== undefined && input.contentHash !== undefined) {
        const slices = sliceServedLines(
          input.content,
          input.servedRows.map((row) => row.position + 1),
        );
        for (const row of input.servedRows) {
          if (row.hash !== null) {
            recordAnchorLine(
              input.sessionKey,
              input.path,
              row.hash,
              row.position + 1,
              input.contentHash,
              slices.get(row.position + 1),
            );
          }
        }
      }
    } catch (error) {
      if (input.onRecordFailure === "propagate") throw error;
      reportDiagnostic("served-session", "Failed to record served rows:", error);
    }
  }
  const notifySpans = spansFor(input.spans, input.servedRows);
  const attachContent = input.content !== undefined && hasFullContentObservers();
  const notifySpanTexts =
    input.content !== undefined && !attachContent && hasSlicesContentObservers()
      ? spanTextsForLines(
          notifySpans,
          sliceServedLines(
            input.content,
            notifySpans.flatMap((span) =>
              Array.from({ length: span.lineCount }, (_, index) => span.startLine + index),
            ),
          ),
        )
      : undefined;
  notifyServedSpans({
    filePath: input.path,
    spans: notifySpans,
    source: input.source,
    ...(attachContent ? { content: input.content } : {}),
    ...(notifySpanTexts !== undefined ? { spanTexts: notifySpanTexts } : {}),
  });
}
