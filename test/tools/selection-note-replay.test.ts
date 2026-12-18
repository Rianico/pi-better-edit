import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT = "scripts/selection-note-replay.mjs";
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

interface NoteEvidence {
  fires: number;
  readsWithNote: number;
  fireShare: number | null;
  bySource: Record<string, number>;
  violationCount: number;
  violations: Array<{
    file: string;
    window: { start: number; end: number };
    note: { source: string; label: string; start: number; end: number; preposition?: string };
  }>;
}

interface LanguageMetrics {
  reads: number;
  reReads: number;
  reReadShare: number | null;
}

interface CorpusReport {
  sessions: number;
  totals: LanguageMetrics;
  byLanguage: Record<string, LanguageMetrics>;
  notes: NoteEvidence;
}

interface Movement {
  baselineReads: number;
  candidateReads: number;
  baselineShare: number | null;
  candidateShare: number | null;
  delta: number | null;
  noiseBand: number | null;
  withinNoise: boolean | null;
  attribution: "note" | "none" | "mixed" | "unknown";
  verdict: "inside-noise" | "candidate-lower" | "candidate-higher" | "unmeasured";
  reason: string;
}

interface ReplayReport {
  schemaVersion: number;
  baseline: CorpusReport | null;
  candidate: CorpusReport;
  reRead: Movement;
}

function anchorAt(value: number): string {
  let rest = value;
  let text = "";
  for (let index = 0; index < 4; index++) {
    text = ALPHABET[rest % ALPHABET.length]! + text;
    rest = Math.floor(rest / ALPHABET.length);
  }
  return text;
}

function toolCall(id: string, name: string, args: Record<string, unknown>) {
  return {
    type: "message",
    message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] },
  };
}

function toolResult(id: string, name: string, text: string) {
  return {
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: id,
      toolName: name,
      isError: false,
      content: [{ type: "text", text }],
    },
  };
}

function assistantProse(text: string) {
  return { type: "message", message: { role: "assistant", content: [{ type: "text", text }] } };
}

/** The range a page header prints: a whole file its count, a partial window its compact L range. */
function pageRange(start: number, end: number, total: number): string {
  if (start === 1 && end === total) return `${total} lines`;
  return start === end ? `L${start} of ${total}` : `L${start}-${end} of ${total}`;
}

/** One served page: the chrome line a read prints, plus its anchored rows. */
function served(file: string, start: number, end: number, total: number, clause = "", rows = 1) {
  const header = `[${file} (${pageRange(start, end, total)}${clause})]`;
  const body = Array.from(
    { length: rows },
    (_, index) => `${anchorAt(index)}│line ${start + index}`,
  ).join("\n");
  return `${header}\n${body}`;
}

interface ReadStep {
  readonly file: string;
  readonly text: string;
}

/** One synthetic session in pi's real JSONL shape: reads in order, plus assistant prose. */
function sessionLines(id: string, steps: ReadStep[], prose: string[] = []): unknown[] {
  const lines: unknown[] = [
    {
      type: "session",
      version: 3,
      id,
      timestamp: "2026-11-02T00:00:00.000Z",
      cwd: "/repo",
    },
  ];
  let calls = 0;
  for (const step of steps) {
    const callId = `call-${calls++}`;
    lines.push(
      toolCall(callId, "read", { file: step.file, windows: [{ offset: 1, limit: 2 }] }),
      toolResult(callId, "read", step.text),
    );
  }
  for (const text of prose) lines.push(assistantProse(text));
  return lines;
}

async function writeSession(root: string, name: string, lines: unknown[]) {
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, name),
    `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
    "utf-8",
  );
}

/**
/**
 * `pairs` files read twice in a row (the first read is a same-file re-read) plus `singles` files
 * read once. Every page carries a shipped note whose span contains its two-line window's first line
 * and reaches its end, so the fixture also pins the correctness rule on happy data.
 */
function repeatedReads(extension: string, pairs: number, singles: number): unknown[] {
  const steps: ReadStep[] = [];
  const span = `; in function body_${pairs}_${singles} (L1-9)`;
  for (let index = 0; index < pairs; index++) {
    const file = `/repo/src/pair-${index}.${extension}`;
    const text = served(file, 1, 2, 9, span);
    steps.push({ file, text }, { file, text });
  }
  for (let index = 0; index < singles; index++) {
    const file = `/repo/src/solo-${index}.${extension}`;
    steps.push({ file, text: served(file, 1, 2, 9, span) });
  }
  return sessionLines(`session-${extension}-${pairs}-${singles}`, steps);
}

interface CliResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(args: string[]): CliResult {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf-8",
    cwd: process.cwd(),
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function reported(args: string[]): ReplayReport {
  const result = runCli([...args, "--limit-sessions", "10", "--json"]);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as ReplayReport;
}

describe("selection-range note replay", () => {
  it("counts note fires by source and the per-language re-read share", async () => {
    const root = await mkdtemp(join(tmpdir(), "selection-note-replay-"));
    const baseline = join(root, "baseline");
    const candidate = join(root, "candidate");
    try {
      await writeSession(
        baseline,
        "typescript.jsonl",
        sessionLines("baseline-ts", [
          { file: "/repo/src/a.ts", text: served("/repo/src/a.ts", 1, 2, 40) },
          { file: "/repo/src/a.ts", text: served("/repo/src/a.ts", 1, 2, 40) },
        ]),
      );
      await writeSession(
        candidate,
        "typescript.jsonl",
        sessionLines("candidate-ts", [
          {
            file: "/repo/src/a.ts",
            text: served("/repo/src/a.ts", 10, 11, 120, "; in function parse_args (L5-30)"),
          },
          {
            file: "/repo/src/a.ts",
            text: served("/repo/src/a.ts", 10, 11, 120, "; in function parse_args (L5-30)"),
          },
          {
            file: "/repo/src/b.ts",
            text: served("/repo/src/b.ts", 4, 5, 90, "; in class Engine (L1-80)"),
          },
        ]),
      );
      await writeSession(
        candidate,
        "markdown.jsonl",
        sessionLines("candidate-md", [
          {
            file: "/repo/README.md",
            text: served("/repo/README.md", 5, 6, 60, '; in section "Install" (L3-20)'),
          },
        ]),
      );
      await writeSession(
        candidate,
        "text.jsonl",
        sessionLines(
          "candidate-txt",
          [
            {
              file: "/repo/notes.txt",
              text: `${served("/repo/notes.txt", 2, 3, 60, "; in paragraph, lines 1-7")}\nabcd│[x.ts (lines 1-2 of 9 total; in function f, lines 1-9)]`,
            },
          ],
          [
            "The note reads `[x.ts (lines 1-2 of 9 total; in function f (span 1-9))]` in the header.",
          ],
        ),
      );

      const report = reported(["--baseline", baseline, "--candidate", candidate]);

      expect(report.schemaVersion).toBe(2);
      expect(report.candidate.sessions).toBe(3);
      expect(report.candidate.totals.reads).toBe(5);
      expect(report.candidate.totals.reReads).toBe(1);
      expect(report.candidate.totals.reReadShare).toBeCloseTo(0.2, 8);
      expect(report.candidate.byLanguage.typescript?.reads).toBe(3);

      expect(report.candidate.notes.fires).toBe(5);
      expect(report.candidate.notes.readsWithNote).toBe(5);
      expect(report.candidate.notes.fireShare).toBeCloseTo(1, 8);
      expect(report.candidate.notes.bySource).toEqual({ ast: 3, md: 1, text: 1 });
      expect(report.candidate.notes.violationCount).toBe(0);

      expect(report.baseline?.totals.reads).toBe(2);
      expect(report.baseline?.notes.fires).toBe(0);

      expect(report.reRead.baselineShare).toBeCloseTo(0.5, 8);
      expect(report.reRead.candidateShare).toBeCloseTo(0.2, 8);
      expect(report.reRead.delta).toBeCloseTo(-0.3, 8);
      expect(report.reRead.withinNoise).toBe(true);
      expect(report.reRead.verdict).toBe("inside-noise");
      expect(report.reRead.attribution).toBe("note");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports a movement beyond the 95% band as a direction", async () => {
    const root = await mkdtemp(join(tmpdir(), "selection-note-replay-moved-"));
    const baseline = join(root, "baseline");
    const candidate = join(root, "candidate");
    try {
      await writeSession(baseline, "typescript.jsonl", repeatedReads("ts", 100, 0));
      await writeSession(candidate, "typescript.jsonl", repeatedReads("ts", 60, 80));

      const report = reported(["--baseline", baseline, "--candidate", candidate]);

      expect(report.baseline?.totals.reads).toBe(200);
      expect(report.candidate.totals.reads).toBe(200);
      expect(report.reRead.baselineShare).toBeCloseTo(0.5, 8);
      expect(report.reRead.candidateShare).toBeCloseTo(0.3, 8);
      expect(report.reRead.delta).toBeCloseTo(-0.2, 8);
      expect(report.reRead.withinNoise).toBe(false);
      expect(report.reRead.verdict).toBe("candidate-lower");
      expect(report.reRead.attribution).toBe("mixed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails a note whose span misses the window's first line, equals the window, or carries the wrong preposition", async () => {
    const root = await mkdtemp(join(tmpdir(), "selection-note-replay-violation-"));
    try {
      await writeSession(
        root,
        "typescript.jsonl",
        sessionLines("violations", [
          {
            file: "/repo/src/a.ts",
            text: served("/repo/src/a.ts", 5, 6, 40, "; in function a (L5-6)"),
          },
          {
            file: "/repo/src/b.ts",
            text: served("/repo/src/b.ts", 5, 9, 40, "; in function b (L6-7)"),
          },
          {
            file: "/repo/src/c.ts",
            text: served("/repo/src/c.ts", 5, 9, 40, "; in function c (L3-7)"),
          },
          {
            file: "/repo/src/e.ts",
            text: served("/repo/src/e.ts", 5, 6, 40, "; starts in function e (L1-30)"),
          },
          {
            file: "/repo/src/d.ts",
            text: served("/repo/src/d.ts", 5, 6, 40, "; in function d (L1-30)"),
          },
          {
            file: "/repo/src/f.ts",
            text: served("/repo/src/f.ts", 10, 11, 40, "; starts in function f (L5-10)"),
          },
        ]),
      );

      const result = runCli(["--candidate", root, "--limit-sessions", "10", "--json"]);

      expect(result.stderr).toContain("violation");
      expect(result.status).toBe(1);
      const report = JSON.parse(result.stdout) as ReplayReport;
      expect(report.candidate.notes.violationCount).toBe(4);
      expect(report.candidate.notes.violations.map((entry) => entry.file)).toEqual([
        "/repo/src/a.ts",
        "/repo/src/b.ts",
        "/repo/src/c.ts",
        "/repo/src/e.ts",
      ]);
      expect(report.candidate.notes.violations.map((entry) => entry.note.preposition)).toEqual([
        "in",
        "in",
        "in",
        "starts in",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("accepts a legal straddle and a legacy straddle", async () => {
    const root = await mkdtemp(join(tmpdir(), "selection-note-replay-straddle-"));
    try {
      await writeSession(
        root,
        "typescript.jsonl",
        sessionLines("straddle", [
          {
            file: "/repo/src/a.ts",
            text: served("/repo/src/a.ts", 10, 11, 40, "; starts in function straddle (L5-10)"),
          },
          {
            file: "/repo/src/b.ts",
            text: `[/repo/src/b.ts (lines 5-9 of 40 total; in function legacy, lines 3-7)]\n${anchorAt(0)}│line 5`,
          },
        ]),
      );

      const result = runCli(["--candidate", root, "--limit-sessions", "10", "--json"]);

      expect(result.status).toBe(0);
      const report = JSON.parse(result.stdout) as ReplayReport;
      expect(report.candidate.notes.fires).toBe(2);
      expect(report.candidate.notes.violationCount).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails a shipped `starts in` note on a whole-file page", async () => {
    const root = await mkdtemp(join(tmpdir(), "selection-note-replay-whole-file-shipped-"));
    try {
      await writeSession(
        root,
        "typescript.jsonl",
        sessionLines("whole-file-shipped", [
          {
            file: "/repo/src/a.ts",
            text: served("/repo/src/a.ts", 1, 40, 40, "; starts in function a (L1-30)"),
          },
        ]),
      );

      const result = runCli(["--candidate", root, "--limit-sessions", "10", "--json"]);

      expect(result.stderr).toContain("violation");
      expect(result.status).toBe(1);
      const report = JSON.parse(result.stdout) as ReplayReport;
      expect(report.candidate.notes.fires).toBe(1);
      expect(report.candidate.notes.violationCount).toBe(1);
      expect(report.candidate.notes.violations.map((entry) => entry.file)).toEqual([
        "/repo/src/a.ts",
      ]);
      expect(report.candidate.notes.violations[0]?.window).toEqual({ start: 1, end: 40 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails a legacy note on a whole-file page", async () => {
    const root = await mkdtemp(join(tmpdir(), "selection-note-replay-whole-file-legacy-"));
    try {
      await writeSession(
        root,
        "text.jsonl",
        sessionLines("whole-file-legacy", [
          {
            file: "/repo/notes.txt",
            text: `[/repo/notes.txt (40 lines total; in paragraph, lines 1-7)]\n${anchorAt(0)}│line 1`,
          },
        ]),
      );

      const result = runCli(["--candidate", root, "--limit-sessions", "10", "--json"]);

      expect(result.status).toBe(1);
      const report = JSON.parse(result.stdout) as ReplayReport;
      expect(report.candidate.notes.fires).toBe(1);
      expect(report.candidate.notes.violationCount).toBe(1);
      expect(report.candidate.notes.violations.map((entry) => entry.file)).toEqual([
        "/repo/notes.txt",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("emits a violation window with exactly the served span's start and end", async () => {
    const root = await mkdtemp(join(tmpdir(), "selection-note-replay-window-shape-"));
    try {
      await writeSession(
        root,
        "typescript.jsonl",
        sessionLines("window-shape", [
          {
            file: "/repo/src/a.ts",
            text: served("/repo/src/a.ts", 5, 6, 40, "; in function a (L5-6)"),
          },
        ]),
      );

      const result = runCli(["--candidate", root, "--limit-sessions", "10", "--json"]);

      expect(result.status).toBe(1);
      const report = JSON.parse(result.stdout) as ReplayReport;
      const window = report.candidate.notes.violations[0]?.window;
      expect(window).toEqual({ start: 5, end: 6 });
      expect(Object.keys(window ?? {}).sort()).toEqual(["end", "start"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("names every reason the predicate applies in the stderr violation line", async () => {
    const root = await mkdtemp(join(tmpdir(), "selection-note-replay-message-"));
    try {
      await writeSession(
        root,
        "typescript.jsonl",
        sessionLines("message", [
          {
            file: "/repo/src/a.ts",
            text: served("/repo/src/a.ts", 1, 40, 40, "; starts in function a (L1-30)"),
          },
        ]),
      );

      const result = runCli(["--candidate", root, "--limit-sessions", "10", "--json"]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "a note whose window covers its whole file, whose span does not contain the served " +
          "window's first line or equals the window, or whose preposition is wrong",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a note legal on a partial section of a multi-window page", async () => {
    const root = await mkdtemp(join(tmpdir(), "selection-note-replay-multi-window-"));
    try {
      await writeSession(
        root,
        "typescript.jsonl",
        sessionLines("multi-window", [
          {
            file: "/repo/src/a.ts",
            text: `[/repo/src/a.ts (40 lines)]\n[L10-20 · in function a (L1-30)]\n${anchorAt(0)}│line 10`,
          },
          {
            file: "/repo/src/b.ts",
            text: `[/repo/src/b.ts (40 lines)]\n[L21-40 · starts in function b (L5-35)]\n${anchorAt(0)}│line 21`,
          },
        ]),
      );

      const result = runCli(["--candidate", root, "--limit-sessions", "10", "--json"]);

      expect(result.status).toBe(0);
      const report = JSON.parse(result.stdout) as ReplayReport;
      expect(report.candidate.notes.fires).toBe(2);
      expect(report.candidate.notes.violationCount).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails a compact section note without or before a page total", async () => {
    const root = await mkdtemp(join(tmpdir(), "selection-note-replay-section-no-total-"));
    try {
      await writeSession(
        root,
        "typescript.jsonl",
        sessionLines("section-no-total", [
          {
            file: "/repo/src/a.ts",
            text: `[L5-6 · in function a (L1-30)]\n${anchorAt(0)}│line 5`,
          },
          {
            file: "/repo/src/b.ts",
            text: `[L5-6 · in function a (L1-30)]\n[/repo/src/b.ts (40 lines)]\n${anchorAt(0)}│line 5`,
          },
        ]),
      );

      const result = runCli(["--candidate", root, "--limit-sessions", "10", "--json"]);

      expect(result.status).toBe(1);
      const report = JSON.parse(result.stdout) as ReplayReport;
      expect(report.candidate.notes.violationCount).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ignores fabricated section-shaped lines outside header positions", async () => {
    const root = await mkdtemp(join(tmpdir(), "selection-note-replay-spoofed-section-"));
    try {
      await writeSession(
        root,
        "typescript.jsonl",
        sessionLines("spoofed-section", [
          {
            file: "/repo/src/a.ts",
            text: `[/repo/src/a.ts (40 lines)]\n${anchorAt(0)}│line 1\n[L5-6 · in function a (L1-30)]\n${anchorAt(1)}│line 2`,
          },
          {
            file: "/repo/src/b.ts",
            text: `[/repo/src/b.ts (40 lines)]\n\n[L5-6 · in function a (L1-30) [junk]]`,
          },
        ]),
      );

      const result = runCli(["--candidate", root, "--limit-sessions", "10", "--json"]);

      expect(result.status).toBe(0);
      const report = JSON.parse(result.stdout) as ReplayReport;
      expect(report.candidate.notes.fires).toBe(0);
      expect(report.candidate.notes.violationCount).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("accepts a legacy section header and span clause alongside compact headers", async () => {
    const root = await mkdtemp(join(tmpdir(), "selection-note-replay-legacy-section-"));
    try {
      await writeSession(
        root,
        "typescript.jsonl",
        sessionLines("legacy-section", [
          {
            file: "/repo/src/a.ts",
            text: `[/repo/src/a.ts (40 lines)]\n[Lines 10-20 of 40 total; in function legacy (span 1-30)]\n${anchorAt(0)}│line 10`,
          },
          {
            file: "/repo/src/b.ts",
            text: served("/repo/src/b.ts", 5, 6, 40, "; in function compact (L1-30)"),
          },
        ]),
      );

      const result = runCli(["--candidate", root, "--limit-sessions", "10", "--json"]);

      expect(result.status).toBe(0);
      const report = JSON.parse(result.stdout) as ReplayReport;
      expect(report.candidate.notes.fires).toBe(2);
      expect(report.candidate.notes.violationCount).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails a clause whose line range is not a positive interval within the file", async () => {
    const root = await mkdtemp(join(tmpdir(), "selection-note-replay-clause-range-"));
    try {
      await writeSession(
        root,
        "typescript.jsonl",
        sessionLines("clause-range", [
          {
            file: "/repo/src/a.ts",
            text: served("/repo/src/a.ts", 5, 6, 40, "; in function a (L0-30)"),
          },
          {
            file: "/repo/src/b.ts",
            text: served("/repo/src/b.ts", 5, 6, 40, "; in function b (L30-20)"),
          },
          {
            file: "/repo/src/c.ts",
            text: served("/repo/src/c.ts", 5, 6, 40, "; in function c (L1-99)"),
          },
        ]),
      );

      const result = runCli(["--candidate", root, "--limit-sessions", "10", "--json"]);

      expect(result.status).toBe(1);
      const report = JSON.parse(result.stdout) as ReplayReport;
      expect(report.candidate.notes.violationCount).toBe(3);
      expect(report.candidate.notes.violations.map((entry) => entry.file)).toEqual([
        "/repo/src/a.ts",
        "/repo/src/b.ts",
        "/repo/src/c.ts",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leaves movement unmeasured when no baseline corpus is named", async () => {
    const root = await mkdtemp(join(tmpdir(), "selection-note-replay-nobaseline-"));
    try {
      await writeSession(root, "typescript.jsonl", repeatedReads("ts", 3, 1));

      const report = reported(["--candidate", root]);

      expect(report.baseline).toBeNull();
      expect(report.reRead.candidateReads).toBe(7);
      expect(report.reRead.baselineReads).toBe(0);
      expect(report.reRead.delta).toBeNull();
      expect(report.reRead.withinNoise).toBeNull();
      expect(report.reRead.attribution).toBe("unknown");
      expect(report.reRead.verdict).toBe("unmeasured");
      expect(report.reRead.reason).toContain("baseline");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses to call a corpus compared with itself a measurement", async () => {
    const root = await mkdtemp(join(tmpdir(), "selection-note-replay-same-"));
    try {
      await writeSession(root, "typescript.jsonl", repeatedReads("ts", 3, 1));

      const report = reported(["--baseline", root, "--candidate", root]);

      expect(report.reRead.verdict).toBe("unmeasured");
      expect(report.reRead.reason).toContain("same corpus");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails loudly when the corpus is absent, never vacuously", async () => {
    const root = await mkdtemp(join(tmpdir(), "selection-note-replay-absent-"));
    const empty = join(root, "empty");
    try {
      await mkdir(empty, { recursive: true });
      const absent = join(root, "definitely-not-a-corpus");

      const missing = runCli(["--candidate", absent]);
      expect(missing.status).toBe(2);
      expect(missing.stderr).toContain("candidate corpus not found");
      expect(missing.stderr).toContain(absent);

      const noSessions = runCli(["--candidate", empty]);
      expect(noSessions.status).toBe(2);
      expect(noSessions.stderr).toContain("no .jsonl sessions");
      expect(noSessions.stderr).toContain(empty);

      const namedBaseline = runCli(["--baseline", absent, "--candidate", empty]);
      expect(namedBaseline.status).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
