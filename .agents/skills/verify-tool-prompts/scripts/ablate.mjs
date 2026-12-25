#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {

  copyFileSync,
  cpSync,
  existsSync,
  realpathSync,

  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "../../../../");
const DEFAULT_COORD =
  process.env.REX_COORD_SCRIPT ??
  join(process.env.HOME ?? "/Users/zhengxk", ".agents/skills/rex-coordinator/scripts/coord.py");

const PROMPT_FILES = [
  "edit.md",
  "edit-snippet.md",
  "edit-guidelines.md",
  "read.md",
  "read-snippet.md",
  "read-guidelines.md",
  "undo-last-edit.md",
  "undo-last-edit-snippet.md",
  "undo-last-edit-guidelines.md",
];

const EXTERNALS = [
  "diff",
  "file-type",
  "unbash",
  "xxhash-wasm",
  "web-tree-sitter",
  "typebox",
  "@earendil-works/*",
];

const TASK_PROMPTS = {
  task1: `Complete the following changes in this repository and verify with \`node --test\`:
1. Move \`formatPercent(value, digits = 1)\` from \`src/report.mjs\` into \`src/format.mjs\` (export it from \`src/format.mjs\` and import it in \`src/report.mjs\`).
2. In \`src/math.mjs\`, add \`export function median(values)\` (throw on empty array; return middle element for odd length or average of middle two for even length; do not mutate input) and fix \`clamp(value, min, max)\` so values below \`min\` return \`min\`, values above \`max\` return \`max\`, and in-range values return \`value\`; preserve its existing error when \`min > max\`.
3. In \`src/report.mjs\`, update three places:
   - Import \`formatPercent\` from \`./format.mjs\` and \`median\` from \`./math.mjs\`.
   - In \`summarizeSeries\`, include \`median: median(values)\` in the returned object.
   - In \`renderMarkdownReport\`, add a \`Median: \${formatFixed(summary.median, 2)}\` line right after Mean, and change \`formatPercent(summary.passRate, 1)\` to \`formatPercent(summary.passRate, 2)\`.
4. Update \`test/report.test.mjs\` to add unit tests covering \`median\`, \`clamp\`, \`formatPercent\`, and the updated \`renderMarkdownReport\` output.
Run \`node --test\` and confirm all tests pass, then reply to \`{{ORCH}}\` via rex-coordinator with "DONE" and the test summary.`,

  task2: `Complete the following bug fixes in this repository and verify with \`node --test\`:
1. In \`src/parser.mjs\`, fix \`stripInlineComment(line)\` so \`#\` inside double-quoted strings (e.g. \`url = "https://example.com/#frag" # comment\`) is preserved while trailing unquoted \`#\` comments are still stripped.
2. In \`src/parser.mjs\`, fix \`parseValue(raw)\` so it trims surrounding whitespace first and parses booleans case-insensitively (\`TRUE\`/\`False\` -> \`true\`/\`false\`) as well as trimmed numbers.
3. In \`src/parser.mjs\`, remove the 3-line \`// TODO: legacy header\` comment block above \`serializeConfig\`, and update \`serializeConfig\` to sort keys alphabetically within each section.
4. In \`test/parser.test.mjs\`, add unit tests covering quoted \`#\`, case-insensitive/trimmed booleans & numbers, and deterministic sorted serialization.
Run \`node --test\` and confirm all tests pass, then reply to \`{{ORCH}}\` via rex-coordinator with "DONE" and the test summary.`,


  task3: `Complete the following fixes and feature work in this repository and verify with \`node --test\`:
1. In \`src/ledger.mjs\` (large file; read only the sections you need when practical), fix \`parseAmount(raw)\` so it trims surrounding whitespace, accepts an optional leading \`-\` and optional leading \`$\` (e.g. \`-$12.34\`), ignores commas, throws \`RangeError\` for empty/invalid values, and returns integer cents using \`Math.round((n + Number.EPSILON) * 100)\`.
2. Fix \`summarizeLedger(entries)\` so each entry is \`{ kind: "income" | "expense", amount: string }\`: parse amounts with \`parseAmount\`, accumulate positive \`incomeCents\` and positive \`expenseCents\`, return \`{ incomeCents, expenseCents, balanceCents: incomeCents - expenseCents, count: entries.length }\` without mutating \`entries\`, and throw \`RangeError\` for any unknown \`kind\`.
3. Fix \`formatBalance(cents)\` so integer cents render with a leading \`$\` and thousands commas plus two decimals (e.g. \`123456\` -> \`$1,234.56\`), negative values put \`-\` before \`$\` (e.g. \`-50\` -> \`-$0.50\`), and zero renders \`$0.00\`.
4. Update \`test/ledger.test.mjs\` with unit tests covering \`parseAmount\` (including invalid input), \`summarizeLedger\` (including unknown kind and no mutation), and \`formatBalance\`.
Run \`node --test\` and confirm all tests pass, then reply to \`{{ORCH}}\` via rex-coordinator with "DONE" and the test summary.`,
};

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = "true";
      }
    }
  }
  return flags;
}

function scratchDirFor(runId) {
  return `/tmp/pbe-prompt-verify-${runId}`;
}

function evidenceDirFor(runId, override) {
  return override ? resolve(override) : join(REPO_ROOT, "tmp", "prompt-verify-evidence", runId);
}

function measurePrompts(dir) {
  const perFile = {};
  let total = 0;
  for (const f of PROMPT_FILES) {
    const p = join(dir, "prompts", f);
    const sz = existsSync(p) ? readFileSync(p).length : 0;
    perFile[f] = sz;
    total += sz;
  }
  return { total, perFile };
}

function bundleDir(dir) {
  const esbuild = join(REPO_ROOT, "node_modules", ".bin", "esbuild");
  execFileSync(
    esbuild,
    [
      join(dir, "index.ts"),
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--target=node24",
      `--outfile=${join(dir, "dist", "index.js")}`,
      ...EXTERNALS.map((e) => `--external:${e}`),
    ],
    { cwd: dir, stdio: "pipe" },
  );
}

function initGit(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "verify@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "PromptVerify"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

function writeFixtures(baseDir) {
  rmSync(baseDir, { recursive: true, force: true });

  const t1 = join(baseDir, "task1");
  mkdirSync(join(t1, "src"), { recursive: true });
  mkdirSync(join(t1, "test"), { recursive: true });

  writeFileSync(
    join(t1, "src/math.mjs"),
    `export function sum(values) {
  return values.reduce((acc, n) => acc + n, 0);
}

export function mean(values) {
  if (values.length === 0) {
    throw new Error("mean requires a non-empty array");
  }
  return sum(values) / values.length;
}

export function clamp(value, min, max) {
  if (min > max) {
    throw new Error("min must be <= max");
  }
  if (value > min) return value < max ? value : max;
  return min === value ? value : max;
}

export function percentile(values, p) {
  if (values.length === 0) {
    throw new Error("percentile requires a non-empty array");
  }
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * sorted.length)));
  return sorted[idx];
}
`,
  );

  writeFileSync(
    join(t1, "src/format.mjs"),
    `export function formatFixed(value, digits = 2) {
  return Number(value).toFixed(digits);
}

export function padRight(text, width) {
  const s = String(text);
  return s.length >= width ? s : s + " ".repeat(width - s.length);
}

export function formatDurationMs(ms) {
  if (ms < 1000) return \`\${Math.round(ms)}ms\`;
  return \`\${(ms / 1000).toFixed(2)}s\`;
}
`,
  );

  const fillerHelpers = Array.from({ length: 20 }, (_, i) => {
    const idx = i + 1;
    return `export function computeBucket${idx}(values) {
  const threshold = ${idx * 10};
  const matched = values.filter((v) => v >= threshold);
  return {
    bucket: ${idx},
    threshold,
    count: matched.length,
    ratio: values.length === 0 ? 0 : matched.length / values.length,
  };
}
`;
  }).join("\n");

  writeFileSync(
    join(t1, "src/report.mjs"),
    `import { formatDurationMs, formatFixed, padRight } from "./format.mjs";
import { mean, percentile, sum } from "./math.mjs";

export function formatPercent(value, digits = 1) {
  return \`\${(value * 100).toFixed(digits)}%\`;
}

export function normalizeSeries(raw) {
  if (!Array.isArray(raw)) {
    throw new TypeError("series must be an array");
  }
  return raw.map((x) => Number(x)).filter((x) => Number.isFinite(x));
}

${fillerHelpers}
export function summarizeSeries(rawValues, passedCount, totalCount) {
  const values = normalizeSeries(rawValues);
  if (values.length === 0) {
    throw new Error("cannot summarize empty series");
  }
  return {
    count: values.length,
    total: sum(values),
    mean: mean(values),
    p95: percentile(values, 95),
    passRate: totalCount === 0 ? 0 : passedCount / totalCount,
  };
}

export function formatTableRow(label, value, width = 18) {
  return \`| \${padRight(label, width)} | \${value} |\`;
}

export function renderMarkdownReport(title, summary, elapsedMs) {
  const lines = [
    \`# \${title}\`,
    "",
    \`Count: \${summary.count}\`,
    \`Mean: \${formatFixed(summary.mean, 2)}\`,
    \`P95: \${formatFixed(summary.p95, 2)}\`,
    \`Pass rate: \${formatPercent(summary.passRate, 1)}\`,
    \`Elapsed: \${formatDurationMs(elapsedMs)}\`,
  ];
  return lines.join("\\n");
}
`,
  );

  writeFileSync(
    join(t1, "test/report.test.mjs"),
    `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderMarkdownReport, summarizeSeries } from "../src/report.mjs";

describe("report", () => {
  it("summarizes and renders basic report", () => {
    const summary = summarizeSeries([10, 20, 30, 40], 3, 4);
    assert.equal(summary.count, 4);
    assert.equal(summary.mean, 25);
    const md = renderMarkdownReport("Bench", summary, 500);
    assert.match(md, /# Bench/);
    assert.match(md, /Mean: 25\\.00/);
  });
});
`,
  );
  initGit(t1);

  writeFileSync(
    join(baseDir, "probe-task1.mjs"),
    `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { clamp, median } from "./src/math.mjs";
import { formatPercent } from "./src/format.mjs";
import { renderMarkdownReport, summarizeSeries } from "./src/report.mjs";

describe("task1 hidden probes", () => {
  it("formatPercent moved to src/format.mjs and not defined in src/report.mjs", () => {
    assert.equal(formatPercent(0.875, 2), "87.50%");
    assert.equal(formatPercent(0.5), "50.0%");
    const reportSrc = readFileSync("./src/report.mjs", "utf8");
    assert.ok(!/function\\s+formatPercent\\s*\\(/.test(reportSrc));
  });

  it("median works for odd, even, unsorted, and throws on empty", () => {
    assert.equal(median([30, 10, 20]), 20);
    assert.equal(median([10, 40, 20, 30]), 25);
    assert.equal(median([7]), 7);
    assert.throws(() => median([]));
  });

  it("clamp handles below min, in range, above max, and invalid bounds", () => {
    assert.equal(clamp(-5, 0, 10), 0);
    assert.equal(clamp(0, 0, 10), 0);
    assert.equal(clamp(5, 0, 10), 5);
    assert.equal(clamp(15, 0, 10), 10);
    assert.throws(() => clamp(5, 10, 0));
  });

  it("summarizeSeries includes median and renderMarkdownReport renders Median and 2-decimal Pass rate", () => {
    const s = summarizeSeries([10, 20, 30, 40], 3, 4);
    assert.equal(s.median, 25);
    const md = renderMarkdownReport("Run", s, 1250);
    assert.match(md, /Median: 25\\.00/);
    assert.match(md, /Pass rate: 75\\.00%/);
  });
});
`,
  );

  const t2 = join(baseDir, "task2");
  mkdirSync(join(t2, "src"), { recursive: true });
  mkdirSync(join(t2, "test"), { recursive: true });

  const parserHelpers = Array.from({ length: 8 }, (_, i) => {
    const n = i + 1;
    return `export function validateSectionName${n}(name) {
  if (typeof name !== "string" || name.trim().length === 0) {
    return false;
  }
  return /^[a-zA-Z0-9._-]+$/.test(name) && name.length <= ${32 + n * 4};
}
`;
  }).join("\n");

  writeFileSync(
    join(t2, "src/parser.mjs"),
    `export function stripInlineComment(line) {
  const idx = line.indexOf("#");
  if (idx === -1) return line;
  return line.slice(0, idx);
}

export function isSectionHeader(line) {
  const trimmed = line.trim();
  return trimmed.startsWith("[") && trimmed.endsWith("]") && trimmed.length > 2;
}

export function extractSectionName(line) {
  return line.trim().slice(1, -1).trim();
}

export function unquote(raw) {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

${parserHelpers}
export function parseValue(raw) {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\\d+(\\.\\d+)?$/.test(raw)) return Number(raw);
  return unquote(raw);
}

export function parseConfig(text) {
  const result = {};
  let currentSection = null;
  for (const rawLine of text.split(/\\r?\\n/)) {
    const cleaned = stripInlineComment(rawLine).trim();
    if (!cleaned) continue;
    if (isSectionHeader(cleaned)) {
      currentSection = extractSectionName(cleaned);
      if (!result[currentSection]) result[currentSection] = {};
      continue;
    }
    const eq = cleaned.indexOf("=");
    if (eq === -1) continue;
    const key = cleaned.slice(0, eq).trim();
    const val = parseValue(cleaned.slice(eq + 1));
    if (currentSection) {
      result[currentSection][key] = val;
    } else {
      result[key] = val;
    }
  }
  return result;
}

${"//" + " TODO: legacy header"}
${"//" + " Remove before v2 release"}
${"//" + " Kept only for compatibility with old exporter"}
export function serializeConfig(obj) {
  const lines = [];
  for (const [section, entries] of Object.entries(obj)) {
    if (entries && typeof entries === "object" && !Array.isArray(entries)) {
      lines.push(\`[\${section}]\`);
      for (const [k, v] of Object.entries(entries)) {
        lines.push(\`\${k} = \${v}\`);
      }
      lines.push("");
    } else {
      lines.push(\`\${section} = \${entries}\`);
    }
  }
  return lines.join("\\n").trimEnd() + "\\n";
}
`,
  );

  writeFileSync(
    join(t2, "test/parser.test.mjs"),
    `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConfig, serializeConfig } from "../src/parser.mjs";

describe("parser", () => {
  it("parses basic sections and keys", () => {
    const cfg = parseConfig("[app]\\nname = demo\\nport = 8080\\n");
    assert.deepEqual(cfg, { app: { name: "demo", port: 8080 } });
  });
});
`,
  );
  initGit(t2);

  writeFileSync(
    join(baseDir, "probe-task2.mjs"),
    `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parseConfig, parseValue, serializeConfig, stripInlineComment } from "./src/parser.mjs";

describe("task2 hidden probes", () => {
  it("preserves # inside double quotes while stripping trailing comments", () => {
    assert.equal(stripInlineComment('url = "https://example.com/#frag" # trailing').trim(), 'url = "https://example.com/#frag"');
    const cfg = parseConfig('[web]\\nurl = "https://example.com/#frag" # note\\n');
    assert.equal(cfg.web.url, "https://example.com/#frag");
  });

  it("handles case-insensitive booleans and surrounding whitespace", () => {
    assert.equal(parseValue("  TRUE  "), true);
    assert.equal(parseValue(" False "), false);
    assert.equal(parseValue("  42 "), 42);
    const cfg = parseConfig("[flags]\\na = TRUE\\nb = False\\nc =   123  \\n");
    assert.deepEqual(cfg.flags, { a: true, b: false, c: 123 });
  });

  it("removes legacy header comment and sorts section keys alphabetically", () => {
    const src = readFileSync("./src/parser.mjs", "utf8");
    assert.ok(!src.includes("TODO: legacy header"));
    const out = serializeConfig({ db: { zebra: 1, alpha: 2, mid: 3 } });
    assert.equal(out, "[db]\\nalpha = 2\\nmid = 3\\nzebra = 1\\n");
  });
});
`,
  );


  const t3 = join(baseDir, "task3");
  mkdirSync(join(t3, "src"), { recursive: true });
  mkdirSync(join(t3, "test"), { recursive: true });
  const ledgerFillers = Array.from({ length: 45 }, (_, i) => {
    const n = i + 1;
    return `export function normalizeTag${n}(value) {
  const text = String(value ?? "").trim().toLowerCase();
  return text.replace(/[^a-z0-9_-]+/g, "-").slice(0, ${20 + n});
}
`;
  }).join("\n");
  writeFileSync(
    join(t3, "src/ledger.mjs"),
    `${ledgerFillers}

export function parseAmount(raw) {
  const text = String(raw).trim().replace(/^\$/, "").replace(/,/g, "");
  const n = Number(text);
  if (text === "" || !Number.isFinite(n)) throw new RangeError("invalid amount");
  return Math.round(n * 100);
}

export function summarizeLedger(entries) {
  let incomeCents = 0;
  let expenseCents = 0;
  for (const entry of entries) {
    const cents = parseAmount(entry.amount);
    entry.cents = cents;
    if (entry.kind === "income") incomeCents += cents;
    else expenseCents += cents;
  }
  return {
    incomeCents,
    expenseCents,
    balanceCents: incomeCents + expenseCents,
    count: entries.length,
  };
}

export function formatBalance(cents) {
  return "$" + (cents / 100).toFixed(2);
}
`,
  );
  writeFileSync(
    join(t3, "test/ledger.test.mjs"),
    `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatBalance, parseAmount, summarizeLedger } from "../src/ledger.mjs";

describe("ledger", () => {
  it("parses signed, decorated amounts into rounded cents", () => {
    assert.equal(parseAmount(" $1,234.56 "), 123456);
    assert.equal(parseAmount("-$12.34"), -1234);
    assert.equal(parseAmount("0.005"), 1);
    assert.throws(() => parseAmount(""), RangeError);
    assert.throws(() => parseAmount("$12x"), RangeError);
  });

  it("summarizes income and expenses without mutating entries", () => {
    const entries = [
      { kind: "income", amount: "$1,200.50" },
      { kind: "expense", amount: "$200.25" },
    ];
    const before = JSON.stringify(entries);
    assert.deepEqual(summarizeLedger(entries), {
      incomeCents: 120050,
      expenseCents: 20025,
      balanceCents: 100025,
      count: 2,
    });
    assert.equal(JSON.stringify(entries), before);
    assert.throws(() => summarizeLedger([{ kind: "transfer", amount: "1" }]), RangeError);
  });

  it("formats balances with commas, signs, and two decimals", () => {
    assert.equal(formatBalance(123456), "$1,234.56");
    assert.equal(formatBalance(-50), "-$0.50");
    assert.equal(formatBalance(0), "$0.00");
  });
});
`,
  );
  initGit(t3);
  writeFileSync(
    join(baseDir, "probe-task3.mjs"),
    `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatBalance, parseAmount, summarizeLedger } from "./src/ledger.mjs";

describe("task3 hidden probes", () => {
  it("parses amounts and rejects invalid forms", () => {
    assert.equal(parseAmount(" $1,234.56 "), 123456);
    assert.equal(parseAmount("-$12.34"), -1234);
    assert.equal(parseAmount("0.005"), 1);
    assert.equal(parseAmount("1.005"), 101);
    assert.equal(parseAmount("0"), 0);
    assert.throws(() => parseAmount(""), RangeError);
    assert.throws(() => parseAmount("$"), RangeError);
    assert.throws(() => parseAmount("1,2x"), RangeError);
  });

  it("summarizes ledger entries and rejects unknown kinds", () => {
    const entries = [
      { kind: "income", amount: "$1,200.50" },
      { kind: "expense", amount: "$200.25" },
      { kind: "expense", amount: "$0.05" },
    ];
    const before = JSON.stringify(entries);
    assert.deepEqual(summarizeLedger(entries), {
      incomeCents: 120050,
      expenseCents: 20030,
      balanceCents: 100020,
      count: 3,
    });
    assert.equal(JSON.stringify(entries), before);
    assert.throws(() => summarizeLedger([{ kind: "transfer", amount: "1" }]), RangeError);
  });

  it("formats balances with commas, signs, and zero", () => {
    assert.equal(formatBalance(123456), "$1,234.56");
    assert.equal(formatBalance(-50), "-$0.50");
    assert.equal(formatBalance(0), "$0.00");
    assert.equal(formatBalance(5), "$0.05");
    assert.equal(formatBalance(-123456), "-$1,234.56");
  });
});
`,
  );

}

function cmdDoctor(flags) {
  const model = flags.model ?? "opencode-go/deepseek-v4.1-flash";
  const checks = [];
  let failed = false;

  const check = (name, fn) => {
    try {
      const detail = fn();
      checks.push({ name, ok: true, detail });
    } catch (err) {
      failed = true;
      checks.push({ name, ok: false, detail: err.message });
    }
  };

  check("pi", () => execFileSync("pi", ["--version"], { encoding: "utf8" }).trim());
  check("rex", () => {
    const out = execFileSync("rex", ["whoami"], { encoding: "utf8" });
    const session = out.match(/session:\s*(\S+)/)?.[1];
    const block = out.match(/block:\s*(\S+)/)?.[1];
    if (!session || !block) throw new Error("Not inside an active Rex block");
    return `${session} ${block}`;
  });
  check("coord.py", () => {
    if (!existsSync(DEFAULT_COORD)) throw new Error(`Missing ${DEFAULT_COORD}`);
    return DEFAULT_COORD;
  });
  check("esbuild", () => {
    const bin = join(REPO_ROOT, "node_modules", ".bin", "esbuild");
    if (!existsSync(bin)) throw new Error("Run pnpm install");
    return execFileSync(bin, ["--version"], { encoding: "utf8" }).trim();
  });
  check("prompts:show", () => {
    const out = execFileSync("node", ["scripts/served-prompts.mjs"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const budget = validatePromptShow(out);
    const bytes = measurePrompts(REPO_ROOT).total;
    return `mirror=exact literal=none budget=${budget}/800 total=${bytes}B`;
  });
  check("model", () => {
    const query = model.includes("/") ? model.split("/").slice(1).join("/") : model;
    const out = execFileSync("pi", ["--list-models", query], { encoding: "utf8" });
    if (!out.includes(query)) throw new Error(`Model ${model} not found in pi --list-models`);
    return model;
  });

  for (const c of checks) {
    console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name.padEnd(14)} ${c.detail}`);
  }
  if (failed) process.exit(1);
}

function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

function hashPromptTree(dir) {
  const hash = createHash("sha256");
  const walk = (rel) => {
    const full = join(dir, rel);
    if (!existsSync(full)) return;
    const entries = readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const childRel = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(childRel);
      else if (entry.isFile()) {
        hash.update(childRel);
        hash.update("\0");
        hash.update(readFileSync(join(dir, childRel)));
        hash.update("\0");
      }
    }
  };
  for (const root of ["src", "prompts", "index.ts", "package.json"]) {
    const full = join(dir, root);
    if (!existsSync(full)) continue;
    if (readdirSync(dirname(full), { withFileTypes: true }).find((e) => e.name === root)?.isDirectory()) walk(root);
    else {
      hash.update(root);
      hash.update("\0");
      hash.update(readFileSync(full));
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}

function validatePromptShow(promptShow) {
  if (!/mirror\s+exact/.test(promptShow)) throw new Error("prompts:show parity failure (mirror is not exact)");
  if (!/literal\s+none/.test(promptShow)) throw new Error("prompts:show literal-mode ban failure (literal is not none)");
  const budget = promptShow.match(/edit description (\d+)\/800 chars/);
  if (!budget) throw new Error("prompts:show missing edit description budget line");
  if (Number(budget[1]) > 800) throw new Error(`edit description budget exceeded: ${budget[1]}/800`);
  return Number(budget[1]);
}


function cmdPrepare(flags) {
  const runId = flags["run-id"];
  if (!runId) throw new Error("--run-id is required");
  const baselineRef = flags.baseline ?? "HEAD";
  const scratch = scratchDirFor(runId);
  const evidence = evidenceDirFor(runId, flags["evidence-dir"]);

  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  mkdirSync(evidence, { recursive: true });

  const resolvedBaseline = execFileSync("git", ["rev-parse", baselineRef], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim();
  const gitStatus = execFileSync("git", ["status", "--porcelain"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim();
  const candidateHash = hashPromptTree(REPO_ROOT);

  const candDir = join(scratch, "ext-candidate");
  mkdirSync(candDir, { recursive: true });
  cpSync(join(REPO_ROOT, "src"), join(candDir, "src"), { recursive: true });
  cpSync(join(REPO_ROOT, "prompts"), join(candDir, "prompts"), { recursive: true });
  cpSync(join(REPO_ROOT, "index.ts"), join(candDir, "index.ts"));
  cpSync(join(REPO_ROOT, "package.json"), join(candDir, "package.json"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(candDir, "node_modules"));
  bundleDir(candDir);

  const baseDir = join(scratch, "ext-baseline");
  mkdirSync(baseDir, { recursive: true });
  const tarStream = execFileSync(
    "git",
    ["archive", resolvedBaseline, "src", "prompts", "index.ts", "package.json"],
    { cwd: REPO_ROOT, maxBuffer: 50 * 1024 * 1024 },
  );
  execFileSync("tar", ["-x", "-C", baseDir], { input: tarStream });
  symlinkSync(join(REPO_ROOT, "node_modules"), join(baseDir, "node_modules"));
  bundleDir(baseDir);

  writeFixtures(join(scratch, "fixtures"));

  const candBytes = measurePrompts(candDir);
  const baseBytes = measurePrompts(baseDir);
  const promptShow = execFileSync("node", ["scripts/served-prompts.mjs"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  const editDescriptionBudget = validatePromptShow(promptShow);
  const baselineHash = hashPromptTree(baseDir);
  const provenance = {
    runId,
    createdAt: new Date().toISOString(),
    baselineRef,
    resolvedBaseline,
    candidateHash,
    baselineHash,
    gitStatus: gitStatus || null,
    nodeVersion: process.version,
    piVersion: execFileSync("pi", ["--version"], { encoding: "utf8" }).trim(),
    editDescriptionBudget,
  };
  writeFileSync(
    join(evidence, "prompts-snapshot.txt"),
    `baselineRef=${baselineRef} (${resolvedBaseline}, ${baseBytes.total}B)\ncandidate=working-tree (${candBytes.total}B, ${candidateHash})\n\n${promptShow}`,
  );
  writeFileSync(join(evidence, "provenance.json"), JSON.stringify(provenance, null, 2));
  writeFileSync(
    join(scratch, "manifest.json"),
    JSON.stringify({ ...provenance, baseBytes, candBytes, evidence, launches: [] }, null, 2),
  );

  console.log(
    JSON.stringify({
      runId,
      scratch,
      evidence,
      baselineRef,
      resolvedBaseline,
      baselineBytes: baseBytes.total,
      candidateBytes: candBytes.total,
      candidateHash,
    }),
  );
}

function cmdLaunch(flags) {
  const runId = flags["run-id"];
  if (!runId) throw new Error("--run-id is required");
  const task = flags.task;
  if (!TASK_PROMPTS[task]) throw new Error(`Unknown task: ${task ?? "(missing)"}`);
  const model = flags.model;
  if (typeof model !== "string" || !model) throw new Error("--model is required");
  const thinking = flags.thinking;
  const thinkingLevels = ["off", "minimal", "low", "medium", "high"];
  if (!thinkingLevels.includes(thinking)) {
    throw new Error(`--thinking must be one of ${thinkingLevels.join("|")}`);
  }
  const reps = flags.reps === undefined ? 3 : Number(flags.reps);
  if (!Number.isInteger(reps) || reps < 1) throw new Error("--reps must be a positive integer");
  const armsRaw = flags.arms ?? "baseline,candidate";
  const arms = String(armsRaw).split(",");
  if (arms.length === 0 || arms.some((a) => a !== "baseline" && a !== "candidate")) {
    throw new Error("--arms must be baseline,candidate");
  }
  const orch = flags.orch ?? `pbe-orch-${runId}`;
  const scratch = scratchDirFor(runId);
  const group = `pbe-verify-${runId}`;

  execFileSync("uv", ["run", "--script", DEFAULT_COORD, "register", orch], { stdio: "inherit" });

  const rolePrompt =
    `You are a coding worker. Use the read and edit tools for ALL file content inspection and ALL file modification. Use bash only for directory discovery (ls/find), running node --test, and rex-coordinator commands; never use cat/head/tail/sed/grep/awk/python/node -e to read source files, and never write files with bash, shell redirection, python/node scripts, or the write tool. Complete the requested edits in your working directory, run node --test to verify, and reply to ${orch} via rex-coordinator. Do not inspect parent directories or sibling runs.`;

  const spawned = [];
  for (let rep = 1; rep <= reps; rep++) {
    const order = rep % 2 === 1 ? arms : [...arms].reverse();
    for (let orderIndex = 0; orderIndex < order.length; orderIndex++) {
      const arm = order[orderIndex];
      const shortArm = arm === "baseline" ? "base" : "cand";
      const worker = `pv-${runId.slice(-6)}-${task.slice(-1)}-${shortArm}-${rep}`;
      const runDir = join(scratch, "runs", `${task}-${arm}-${rep}`);
      const repoDir = join(runDir, "repo");
      const sessionDir = join(runDir, "sessions");
      const extEntry = join(scratch, `ext-${arm}`, "dist", "index.js");

      rmSync(runDir, { recursive: true, force: true });
      mkdirSync(sessionDir, { recursive: true });
      cpSync(join(scratch, "fixtures", task), repoDir, { recursive: true });

      const spawnOut = execFileSync(
        "uv",
        [
          "run",
          "--script",
          DEFAULT_COORD,
          "spawn",
          worker,
          "--kind",
          "pi",
          "--spawner",
          orch,
          "--cwd",
          repoDir,
          "--model",
          model,
          "--group",
          group,
          "--extra-arg=--thinking",
          `--extra-arg=${thinking}`,
          "--extra-arg=--no-extensions",
          "--extra-arg=-e",
          `--extra-arg=${extEntry}`,
          "--extra-arg=--no-skills",
          "--extra-arg=--no-context-files",
          "--extra-arg=--no-mcp",
          "--extra-arg=--no-prompt-templates",
          "--extra-arg=--session-dir",
          `--extra-arg=${sessionDir}`,
          "--system-prompt",
          rolePrompt,
        ],
        { encoding: "utf8" },
      );

      execFileSync(
        "uv",
        [
          "run",
          "--script",
          DEFAULT_COORD,
          "send",
          "--from",
          orch,
          "--to",
          worker,
          "--body",
          TASK_PROMPTS[task].replaceAll("{{ORCH}}", orch),
        ],
        { encoding: "utf8" },
      );

      const block = spawnOut.match(/block=(\S+)/)?.[1] ?? null;
      spawned.push({ worker, task, arm, rep, block, runDir, order: orderIndex });
    }
  }
  const manifestPath = join(scratch, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.launches ??= [];
  manifest.launches.push({ task, model, thinking, reps, arms, orch, group, spawned });
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  console.log(JSON.stringify({ runId, group, orch, model, thinking, spawned }, null, 2));
}

function median(arr) {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function mean(arr) {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
}

function maxOf(arr) {
  return arr.length ? Math.max(...arr) : 0;
}

function extractRowAnchors(text) {
  const out = new Set();
  if (typeof text !== "string") return [];
  for (const m of text.matchAll(/^[+-]?([A-Za-z0-9]{4})│/gm)) out.add(m[1]);
  return [...out];
}

function normalizeRepoPath(repoReal, raw) {
  if (typeof raw !== "string" || !raw) return null;
  let p = isAbsolute(raw) ? raw : resolve(repoReal, raw);
  try {
    p = realpathSync(p);
  } catch {}
  const rel = relative(repoReal, p);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel.split("\\").join("/");
  return p.split("\\").join("/");
}

function bootstrapCI(values) {
  if (values.length === 0) return null;
  let seed = 0x2f6e2b1;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const means = [];
  const n = values.length;
  for (let b = 0; b < 2000; b++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += values[Math.floor(rand() * n)];
    means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  const lo = means[Math.floor(0.025 * (means.length - 1))];
  const hi = means[Math.floor(0.975 * (means.length - 1))];
  return [Number(lo.toFixed(4)), Number(hi.toFixed(4))];
}


function cmdScore(flags) {
  const runId = flags["run-id"];
  if (!runId) throw new Error("--run-id is required");
  const scratch = scratchDirFor(runId);
  const manifest = JSON.parse(readFileSync(join(scratch, "manifest.json"), "utf8"));
  const evidence = evidenceDirFor(runId, flags["evidence-dir"] ?? manifest.evidence);
  const runsDir = join(scratch, "runs");
  const logsDir = join(evidence, "probe-logs");
  mkdirSync(join(evidence, "transcripts"), { recursive: true });
  mkdirSync(join(evidence, "diffs"), { recursive: true });
  mkdirSync(logsDir, { recursive: true });

  const launchByWorker = new Map();
  for (const launch of manifest.launches ?? []) {
    for (const sp of launch.spawned ?? []) {
      const runName = sp.runDir ? basename(sp.runDir) : sp.worker;
      launchByWorker.set(runName, {
        worker: sp.worker,
        task: sp.task ?? launch.task,
        arm: sp.arm,
        rep: sp.rep,
        model: launch.model,
        thinking: launch.thinking,
        order: sp.order ?? null,
      });
    }
  }
  const expectedNames = new Set([...launchByWorker.keys()]);
  const dirNames = existsSync(runsDir) ? readdirSync(runsDir).sort() : [];
  const runNames = [...new Set([...expectedNames, ...dirNames])].sort();

  const results = [];
  for (const name of runNames) {
    const meta = launchByWorker.get(name) ?? null;
    const parsed = name.match(/^(task\d+)-(baseline|candidate)-(\d+)$/);
    const task = meta?.task ?? parsed?.[1] ?? "unknown";
    const arm = meta?.arm ?? parsed?.[2] ?? "unknown";
    const rep = Number(meta?.rep ?? parsed?.[3] ?? 0);
    const launchModel = meta?.model ?? null;
    const launchThinking = meta?.thinking ?? null;
    const runDir = join(runsDir, name);
    const repoDir = join(runDir, "repo");
    const sessionDir = join(runDir, "sessions");

    const noncompliantReasons = [];
    if (!existsSync(runDir)) noncompliantReasons.push("missing run directory");
    if (!meta) noncompliantReasons.push("missing launch metadata");

    const repoExists = existsSync(repoDir);
    const repoReal = repoExists ? realpathSync(repoDir) : resolve(repoDir);
    let probePass = false;
    let workerTestsPass = false;
    let probeLog = null;
    let workerLog = null;
    let diff = "";
    let untrackedFiles = [];

    if (repoExists) {
      try {
        const wout = execFileSync("node", ["--test"], { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        workerTestsPass = true;
        writeFileSync(join(logsDir, `${name}-worker.log`), wout);
      } catch (err) {
        const txt = `${err.stdout ?? ""}\n${err.stderr ?? ""}`.trim();
        writeFileSync(join(logsDir, `${name}-worker.log`), txt);
      }
      workerLog = `probe-logs/${name}-worker.log`;
      const probeSrc = join(scratch, "fixtures", `probe-${task}.mjs`);
      const probeDst = join(repoDir, "_probe.test.mjs");
      if (existsSync(probeSrc)) {
        copyFileSync(probeSrc, probeDst);
        try {
          const pout = execFileSync("node", ["--test", "_probe.test.mjs"], { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
          probePass = true;
          writeFileSync(join(logsDir, `${name}-probe.log`), pout);
        } catch (err) {
          const txt = `${err.stdout ?? ""}\n${err.stderr ?? ""}`.trim();
          writeFileSync(join(logsDir, `${name}-probe.log`), txt);
        } finally {
          rmSync(probeDst, { force: true });
        }
        probeLog = `probe-logs/${name}-probe.log`;
      } else {
        noncompliantReasons.push("missing hidden probe fixture");
      }
      diff = execFileSync("git", ["diff"], { cwd: repoDir, encoding: "utf8" });
      const untrackedRaw = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: repoDir, encoding: "utf8" }).trim();
      untrackedFiles = untrackedRaw ? untrackedRaw.split("\n").filter(Boolean) : [];
      if (untrackedFiles.length > 0) noncompliantReasons.push(`untracked files: ${untrackedFiles.join(",")}`);
      writeFileSync(join(evidence, "diffs", `${name}.patch`), diff);
    } else {
      noncompliantReasons.push("missing repo directory");
    }

    const jsonlFiles =
      repoExists && existsSync(sessionDir)
        ? readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl")).sort()
        : [];
    if (jsonlFiles.length === 0) noncompliantReasons.push("missing transcript");
    else if (jsonlFiles.length > 1) noncompliantReasons.push(`multiple transcripts (${jsonlFiles.length})`);
    const transcriptSrc = jsonlFiles.length > 0 ? join(sessionDir, jsonlFiles[0]) : null;
    let lines = [];
    if (transcriptSrc) {
      copyFileSync(transcriptSrc, join(evidence, "transcripts", `${name}.jsonl`));
      lines = readFileSync(transcriptSrc, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
    }
    const modelEvent = lines.find((ev) => ev.type === "model_change");
    const thinkingEvent = lines.find((ev) => ev.type === "thinking_level_change");
    const modelId = modelEvent?.modelId ?? null;
    const provider = modelEvent?.provider ?? null;
    const thinkingLevel = thinkingEvent?.thinkingLevel ?? null;
    if (modelId && launchModel) {
      const modelMatch = launchModel === modelId || launchModel.endsWith(`/${modelId}`) || launchModel.endsWith(modelId);
      if (!modelMatch) noncompliantReasons.push(`model mismatch: launch=${launchModel} transcript=${modelId}`);
    }
    if (thinkingLevel && launchThinking && thinkingLevel !== launchThinking) {
      noncompliantReasons.push(`thinking mismatch: launch=${launchThinking} transcript=${thinkingLevel}`);
    }
    if (transcriptSrc && modelId === null) noncompliantReasons.push("missing transcript model_change");

    let turns = 0;
    let inTok = 0;
    let outTok = 0;
    let cacheReadTok = 0;
    let cacheWriteTok = 0;
    let reasoningTok = 0;
    let totalTok = 0;
    let costUsd = 0;
    let turn = 0;
    const parViols = [];
    const errs = [];
    const errorCounts = {};
    const errorEvents = [];
    const calls = [];
    const callById = new Map();
    let orphanToolResults = 0;
    let bashErrors = 0;

    for (const ev of lines) {
      if (ev.type === "message" && ev.message?.role === "assistant") {
        turn++;
        turns++;
        const u = ev.message.usage;
        if (u) {
          inTok += u.input ?? 0;
          outTok += u.output ?? 0;
          cacheReadTok += u.cacheRead ?? 0;
          cacheWriteTok += u.cacheWrite ?? 0;
          reasoningTok += u.reasoning ?? 0;
          totalTok += u.totalTokens ?? ((u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0));
          costUsd += u.cost?.total ?? 0;
        }
        const turnCalls = (ev.message.content ?? []).filter((c) => c.type === "toolCall");
        for (const c of turnCalls) {
          const rec = { name: c.name, args: c.arguments ?? {}, turn, result: null };
          calls.push(rec);
          if (c.id) callById.set(c.id, rec);
        }
        const tr = turnCalls.filter((c) => c.name === "read");
        const te = turnCalls.filter((c) => c.name === "edit");
        const rFiles = new Set(tr.map((r) => r.arguments?.file).filter(Boolean));
        const eFiles = te.map((e) => e.arguments?.file).filter(Boolean);
        for (const ef of eFiles) if (rFiles.has(ef)) parViols.push(`t${turn}: read+edit ${ef}`);
        const ec = new Map();
        for (const ef of eFiles) ec.set(ef, (ec.get(ef) ?? 0) + 1);
        for (const [ef, cnt] of ec) if (cnt > 1) parViols.push(`t${turn}: ${cnt}x edit ${ef}`);
      } else if (ev.type === "message" && ev.message?.role === "toolResult") {
        const m = ev.message;
        const txt = (m.content ?? []).map((c) => c.text ?? "").join("\n");
        if (m.toolCallId && callById.has(m.toolCallId)) {
          callById.get(m.toolCallId).result = {
            isError: !!m.isError,
            toolName: m.toolName,
            text: txt,
            details: m.details ?? null,
          };
        } else {
          orphanToolResults++;
        }
        if (m.toolName === "bash") {
          if (m.isError) bashErrors++;
        } else if (m.isError) {
          const codes = txt.match(/\[E_[A-Z0-9_]+\]/g) ?? [];
          if (codes.length > 0) {
            errs.push(...codes);
            for (const code of codes) errorCounts[code] = (errorCounts[code] ?? 0) + 1;
            errorEvents.push({ turn, toolName: m.toolName, codes });
          } else {
            const code = `${m.toolName}:isError`;
            errs.push(code);
            errorCounts[code] = (errorCounts[code] ?? 0) + 1;
            errorEvents.push({ turn, toolName: m.toolName, codes: [code] });
          }
        }
      }
    }

    if (orphanToolResults > 0) noncompliantReasons.push(`orphan tool results=${orphanToolResults}`);
    let missingToolResults = 0;
    for (const rec of calls) {
      if (rec.result === null) {
        missingToolResults++;
        rec.result = { missing: true, isError: false, toolName: rec.name, text: "", details: null };
      }
    }
    if (missingToolResults > 0) noncompliantReasons.push(`missing tool results=${missingToolResults}`);

    let readCalls = 0;
    let editCalls = 0;
    let bashCalls = 0;
    let writeCalls = 0;
    let otherCalls = 0;
    let undoCalls = 0;
    let readRejections = 0;
    let editRejections = 0;
    let editSuccesses = 0;
    let dryRunEdits = 0;
    let firstEditRejected = false;
    let undoRejections = 0;
    let rereadCalls = 0;
    let unnecessaryRereads = 0;
    let justifiedRereadCalls = 0;
    let postEditRereads = 0;
    let unnecessaryPostEditRereads = 0;
    let justifiedPostEditRereads = 0;
    let unnecessaryPostEditFull = 0;
    let unnecessaryPostEditWindowed = 0;
    let bashContentReadCalls = 0;
    let bashMutationSuspects = 0;
    let bashOtherInspectionCalls = 0;
    const servedAnchors = new Map();
    const edited = new Set();

    for (const rec of calls) {
      const { name, args, result } = rec;
      const f = args.file ?? args.path;
      const key = normalizeRepoPath(repoReal, f);
      if (name === "read") {
        readCalls++;
        if (result.missing) continue;
        if (result.isError) {
          readRejections++;
          continue;
        }
        const returned = extractRowAnchors(result.text ?? "");
        if (returned.length > 0 && key) {
          const served = servedAnchors.get(key) ?? new Set();
          const newHashes = returned.filter((h) => !served.has(h));
          if (served.size > 0) {
            rereadCalls++;
            if (newHashes.length === 0) {
              unnecessaryRereads++;
              if (edited.has(key)) {
                unnecessaryPostEditRereads++;
                if (args.windows) unnecessaryPostEditWindowed++;
                else unnecessaryPostEditFull++;
              }
            } else {
              justifiedRereadCalls++;
            }
          }
          for (const h of returned) served.add(h);
          servedAnchors.set(key, served);
          if (edited.has(key)) {
            postEditRereads++;
            if (newHashes.length > 0) justifiedPostEditRereads++;
          }
        }
      } else if (name === "edit") {
        editCalls++;
        if (result.missing) continue;
        if (result.isError) {
          editRejections++;
          if (editSuccesses === 0) firstEditRejected = true;
          continue;
        }
        editSuccesses++;
        if (args.dry_run === true || args.dry_run === "true") {
          dryRunEdits++;
          continue;
        }
        if (!key) continue;
        edited.add(key);
        const set = servedAnchors.get(key) ?? new Set();
        const det = result.details;
        if (det && typeof det.diff === "string") {
          for (const m of det.diff.matchAll(/^-([A-Za-z0-9]{4})│/gm)) set.delete(m[1]);
          for (const m of det.diff.matchAll(/^[+ ]([A-Za-z0-9]{4})│/gm)) set.add(m[1]);
        }
        if (det && Array.isArray(det.servedRows)) {
          for (const row of det.servedRows) if (row?.hash) set.add(row.hash);
        }
        servedAnchors.set(key, set);
        if (det && Array.isArray(det.servedByPath)) {
          for (const entry of det.servedByPath) {
            const pkey = normalizeRepoPath(repoReal, entry.path);
            if (!pkey) continue;
            const pset = servedAnchors.get(pkey) ?? new Set();
            for (const row of entry.servedRows ?? []) if (row?.hash) pset.add(row.hash);
            servedAnchors.set(pkey, pset);
          }
        }
      } else if (name === "undo_last_edit") {
        undoCalls++;
        if (result.missing) continue;
        if (result.isError) {
          undoRejections++;
          continue;
        }
        if (key) {
          servedAnchors.delete(key);
          edited.delete(key);
        }
      } else if (name === "bash") {
        bashCalls++;
        const cmd = String(args.command ?? "");
        if (result && !result.missing && !result.isError) {
          if (/\b(cat|awk|rg)\b|\bsed\s+-n\b|\bgrep\b[^|]*\.(?:m?js|ts|json|md)\b|(?:^|[|;]\s*)(?:head|tail)\s+[^|]*(?:src|test)\//.test(cmd)) bashContentReadCalls++;
          if (/(?:^|[;&|]\s*)(?:sed\s+-i\b|perl\s+-pi|tee\s+|cp\s+|mv\s+|rm\s+)|(?:python3?|node)\s+[^\n]*(?:writeFile|open\([^)]*w)|(?:^|[^<0-9])>{1,2}\s*(?:src|test)\/|git\s+(?:apply|checkout|restore|reset)\b/.test(cmd)) bashMutationSuspects++;
          if (/\b(?:ls|find|pwd|wc)\b/.test(cmd)) bashOtherInspectionCalls++;
        }
      } else if (name === "write") {
        writeCalls++;
      } else {
        otherCalls++;
      }
    }
    if (bashContentReadCalls > 0) noncompliantReasons.push(`bash content reads=${bashContentReadCalls}`);
    if (bashMutationSuspects > 0) noncompliantReasons.push(`bash mutation suspects=${bashMutationSuspects}`);
    if (readCalls === 0) noncompliantReasons.push("no read tool calls");
    if (editCalls === 0) noncompliantReasons.push("no edit tool calls");
    if (writeCalls > 0) noncompliantReasons.push(`write tool calls=${writeCalls}`);
    if (dryRunEdits > 0 && editSuccesses === dryRunEdits) noncompliantReasons.push("only dry-run edits");
    if (!diff.trim()) noncompliantReasons.push("empty diff");
    const valid = noncompliantReasons.length === 0;

    const anchorCodes = ["[E_MALFORMED_ANCHOR]", "[E_UNKNOWN_ANCHOR]", "[E_FOREIGN_ANCHOR]", "[E_STALE_ANCHOR]"];
    const anchorErrors = anchorCodes.reduce((acc, code) => acc + (errorCounts[code] ?? 0), 0);
    const malformedAnchors = errorCounts["[E_MALFORMED_ANCHOR]"] ?? 0;
    const unknownAnchors = errorCounts["[E_UNKNOWN_ANCHOR]"] ?? 0;
    const foreignAnchors = errorCounts["[E_FOREIGN_ANCHOR]"] ?? 0;
    const staleAnchors = errorCounts["[E_STALE_ANCHOR]"] ?? 0;
    const badPayload = errorCounts["[E_BAD_PAYLOAD]"] ?? 0;
    const batchAbort = errorCounts["[E_BATCH_ABORT]"] ?? 0;
    let dup182 = 0;
    const added = diff
      .split("\n")
      .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
      .map((l) => l.slice(1).trim())
      .filter(Boolean);
    for (let i = 1; i < added.length; i++) if (added[i] === added[i - 1] && added[i].length > 8) dup182++;

    results.push({
      name,
      task,
      arm,
      rep,
      modelId,
      provider,
      thinkingLevel,
      launchModel,
      launchThinking,
      launchOrder: meta?.order ?? null,
      probePass,
      workerTestsPass,
      testsPass: probePass && workerTestsPass,
      valid,
      noncompliantReasons,
      turns,
      readCalls,
      editCalls,
      bashCalls,
      writeCalls,
      otherCalls,
      undoCalls,
      readRejections,
      editRejections,
      editSuccesses,
      dryRunEdits,
      firstEditRejected,
      undoRejections,
      rereadCalls,
      unnecessaryRereads,
      justifiedRereadCalls,
      postEditRereads,
      unnecessaryPostEditRereads,
      justifiedPostEditRereads,
      unnecessaryPostEditFull,
      unnecessaryPostEditWindowed,
      bashContentReadCalls,
      bashMutationSuspects,
      bashOtherInspectionCalls,
      anchorErrors,
      malformedAnchors,
      unknownAnchors,
      foreignAnchors,
      staleAnchors,
      badPayload,
      batchAbort,
      orphanToolResults,
      missingToolResults,
      bashErrors,
      untrackedFiles,
      parViols,
      errs,
      errorCounts,
      errorEvents,
      dup182,
      inTok,
      outTok,
      cacheReadTok,
      cacheWriteTok,
      reasoningTok,
      totalTok,
      costUsd,
      probeLog,
      workerLog,
    });
  }

  const launches = manifest.launches ?? [];
  const models = [...new Set(launches.map((l) => l.model).filter(Boolean))];
  const thinkingLevels = [...new Set(launches.map((l) => l.thinking).filter(Boolean))];
  let candidateHashMatches = false;
  try {
    candidateHashMatches = hashPromptTree(REPO_ROOT) === manifest.candidateHash;
  } catch {}
  const summary = {};
  for (const arm of ["baseline", "candidate"]) {
    const all = results.filter((r) => r.arm === arm);
    if (all.length === 0) continue;
    const valid = all.filter((r) => r.valid);
    const sum = (fn) => valid.reduce((acc, r) => acc + fn(r), 0);
    const errorCounts = {};
    for (const r of valid) {
      for (const [code, count] of Object.entries(r.errorCounts)) {
        errorCounts[code] = (errorCounts[code] ?? 0) + count;
      }
    }
    const editCalls = sum((r) => r.editCalls);
    const editRejections = sum((r) => r.editRejections);
    summary[arm] = {
      bytes: arm === "baseline" ? manifest.baseBytes.total : manifest.candBytes.total,
      runs: all.length,
      validRuns: valid.length,
      invalidRuns: all.length - valid.length,
      invalidRunsDetail: all
        .filter((r) => !r.valid)
        .map((r) => ({ name: r.name, reasons: r.noncompliantReasons, errs: r.errs })),
      probePass: valid.filter((r) => r.probePass).length,
      workerTestsPass: valid.filter((r) => r.workerTestsPass).length,
      testsPass: valid.filter((r) => r.testsPass).length,
      probePassAll: all.filter((r) => r.probePass).length,
      totalErrors: sum((r) => r.errs.length),
      errorCounts,
      anchorErrors: sum((r) => r.anchorErrors),
      malformedAnchors: errorCounts["[E_MALFORMED_ANCHOR]"] ?? 0,
      unknownAnchors: errorCounts["[E_UNKNOWN_ANCHOR]"] ?? 0,
      foreignAnchors: errorCounts["[E_FOREIGN_ANCHOR]"] ?? 0,
      staleAnchors: errorCounts["[E_STALE_ANCHOR]"] ?? 0,
      badPayload: errorCounts["[E_BAD_PAYLOAD]"] ?? 0,
      batchAbort: errorCounts["[E_BATCH_ABORT]"] ?? 0,
      parallelViolations: sum((r) => r.parViols.length),
      dup182: sum((r) => r.dup182),
      readCalls: sum((r) => r.readCalls),
      editCalls,
      readRejections: sum((r) => r.readRejections),
      editRejections,
      editRejectionRate: editCalls ? Number((editRejections / editCalls).toFixed(4)) : 0,
      editSuccesses: sum((r) => r.editSuccesses),
      undoCalls: sum((r) => r.undoCalls),
      rereadCalls: sum((r) => r.rereadCalls),
      unnecessaryRereads: sum((r) => r.unnecessaryRereads),
      justifiedRereadCalls: sum((r) => r.justifiedRereadCalls),
      postEditRereads: sum((r) => r.postEditRereads),
      unnecessaryPostEditRereads: sum((r) => r.unnecessaryPostEditRereads),
      justifiedPostEditRereads: sum((r) => r.justifiedPostEditRereads),
      unnecessaryPostEditFull: sum((r) => r.unnecessaryPostEditFull),
      unnecessaryPostEditWindowed: sum((r) => r.unnecessaryPostEditWindowed),
      runsWithUnnecessaryPostEditReread: valid.filter((r) => r.unnecessaryPostEditRereads > 0).length,
      runsWithPostEditReread: valid.filter((r) => r.postEditRereads > 0).length,
      meanUnnecessaryPostEditRereads: valid.length ? Number((sum((r) => r.unnecessaryPostEditRereads) / valid.length).toFixed(3)) : 0,
      medianTurns: median(valid.map((r) => r.turns)),
      maxTurns: maxOf(valid.map((r) => r.turns)),
      medianInputTokens: median(valid.map((r) => r.inTok)),
      medianOutputTokens: median(valid.map((r) => r.outTok)),
      medianCacheReadTokens: median(valid.map((r) => r.cacheReadTok)),
      medianTotalTokens: median(valid.map((r) => r.totalTok)),
      medianCostUsd: Number(median(valid.map((r) => r.costUsd)).toFixed(5)),
    };
  }

  const pairMap = new Map();
  for (const r of results) {
    const key = `${r.task}|${r.launchModel ?? r.modelId ?? "?"}|${r.launchThinking ?? r.thinkingLevel ?? "?"}|${r.rep}`;
    const entry = pairMap.get(key) ?? {};
    entry[r.arm] = r;
    pairMap.set(key, entry);
  }
  const pairs = [];
  for (const [key, entry] of pairMap) {
    if (entry.baseline?.valid && entry.candidate?.valid) {
      pairs.push({
        key,
        baseline: entry.baseline,
        candidate: entry.candidate,
        model: entry.baseline.launchModel ?? entry.baseline.modelId ?? "?",
      });
    }
  }
  const metricDefs = [
    ["unnecessaryPostEditRereads", (r) => r.unnecessaryPostEditRereads],
    ["postEditRereads", (r) => r.postEditRereads],
    ["rereadCalls", (r) => r.rereadCalls],
    ["anchorErrors", (r) => r.anchorErrors],
    ["malformedAnchors", (r) => r.malformedAnchors],
    ["badPayload", (r) => r.badPayload],
    ["batchAbort", (r) => r.batchAbort],
    ["editRejections", (r) => r.editRejections],
    ["turns", (r) => r.turns],
    ["totalTokens", (r) => r.totalTok],
    ["costUsd", (r) => r.costUsd],
    ["probePass", (r) => Number(r.probePass)],
    ["workerTestsPass", (r) => Number(r.workerTestsPass)],
  ];
  const pairedMetrics = (pairList) => {
    const out = {};
    for (const [metric, fn] of metricDefs) {
      const bvals = pairList.map((p) => fn(p.baseline));
      const cvals = pairList.map((p) => fn(p.candidate));
      const deltas = cvals.map((v, i) => v - bvals[i]);
      out[metric] = {
        n: deltas.length,
        baselineMean: Number(mean(bvals).toFixed(4)),
        candidateMean: Number(mean(cvals).toFixed(4)),
        meanDelta: Number(mean(deltas).toFixed(4)),
        medianDelta: Number(median(deltas).toFixed(4)),
        ci95: bootstrapCI(deltas),
      };
    }
    return out;
  };
  const paired = { pairs: pairs.length, metrics: pairedMetrics(pairs) };
  const pairedByModel = {};
  for (const m of [...new Set(pairs.map((p) => p.model))]) {
    const subset = pairs.filter((p) => p.model === m);
    pairedByModel[m] = { pairs: subset.length, metrics: pairedMetrics(subset) };
  }

  const report = {
    runId,
    baselineRef: manifest.baselineRef,
    resolvedBaseline: manifest.resolvedBaseline ?? null,
    candidateHash: manifest.candidateHash ?? null,
    baselineHash: manifest.baselineHash ?? null,
    candidateHashMatches,
    models,
    thinkingLevels,
    launches,
    paired,
    pairedByModel,
    summary,
    results,
  };
  writeFileSync(join(evidence, "scorecard.json"), JSON.stringify(report, null, 2));

  const mdLines = [
    `# Prompt Verification Scorecard (${runId})`,
    "",
    `Models: ${models.join(", ") || "unknown"} | Thinking: ${thinkingLevels.join(", ") || "unknown"}`,
    `Baseline: ${manifest.baselineRef} (${manifest.resolvedBaseline ?? "?"}) | candidate hash matches snapshot: ${candidateHashMatches}`,
    "",
    "Aggregates use **valid tool-contract runs only** (read + edit, no write tool, no bash content/mutation bypass, no untracked files, matching transcript/model, non-empty diff). Invalid runs are listed with reasons and excluded.",
    "",
    "| Arm | Bytes | Valid | Probes | WorkerTests | UnnecPostEdit (runs,total,mean) | AnyReread | AnchorErr (mal/unk/stale/foreign) | BadPayload | BatchAbort | EditRejections(rate) | ParViol | Med/Max turns | Med TotalTok |",
    "| --- | ---: | :---: | :---: | :---: | :---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const [arm, st] of Object.entries(summary)) {
    mdLines.push(
      `| ${arm} | ${st.bytes} B | ${st.validRuns}/${st.runs} | ${st.probePass}/${st.validRuns} | ${st.workerTestsPass}/${st.validRuns} | ${st.runsWithUnnecessaryPostEditReread}/${st.validRuns}, ${st.unnecessaryPostEditRereads}, ${st.meanUnnecessaryPostEditRereads} | ${st.rereadCalls} | ${st.anchorErrors} (${st.malformedAnchors}/${st.unknownAnchors}/${st.staleAnchors}/${st.foreignAnchors}) | ${st.badPayload} | ${st.batchAbort} | ${st.editRejections}/${st.editCalls} (${(st.editRejectionRate * 100).toFixed(1)}%) | ${st.parallelViolations} | ${st.medianTurns}/${st.maxTurns} | ${st.medianTotalTokens} |`,
    );
  }
  for (const [arm, st] of Object.entries(summary)) {
    const breakdown = Object.entries(st.errorCounts).map(([k, v]) => `${k}=${v}`).join(", ");
    if (breakdown) mdLines.push("", `Error breakdown ${arm}: ${breakdown}`);
    if (st.invalidRunsDetail.length > 0) {
      mdLines.push("", `Excluded invalid ${arm} runs:`);
      for (const inv of st.invalidRunsDetail) {
        mdLines.push(`- ${inv.name}: ${inv.reasons.join("; ")}${inv.errs.length ? `; errors=${inv.errs.join(",")}` : ""}`);
      }
    }
  }
  mdLines.push("", "## Paired deltas (candidate - baseline, valid pairs only)", "", "| Metric | Scope | n | Base mean | Cand mean | Mean delta | 95% bootstrap CI |", "| --- | --- | ---: | ---: | ---: | ---: | --- |");
  const emitPairRows = (scope, obj) => {
    for (const [metric, m] of Object.entries(obj.metrics)) {
      mdLines.push(`| ${metric} | ${scope} | ${m.n} | ${m.baselineMean} | ${m.candidateMean} | ${m.meanDelta} | ${m.ci95 ? `[${m.ci95[0]}, ${m.ci95[1]}]` : "n/a"} |`);
    }
  };
  emitPairRows("all", paired);
  for (const [model, obj] of Object.entries(pairedByModel)) emitPairRows(model, obj);
  mdLines.push(
    "",
    "## Per-run",
    "",
    "| Run | Valid | Probe | WorkerTests | Model | Turns | Read | Edit | UnnecPostEdit | PostEdit | Reread | AnchorErr | Malformed | BadPayload | BatchAbort | Rejections | Errors |",
    "| --- | :---: | :---: | :---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  );
  for (const r of results) {
    mdLines.push(
      `| ${r.name} | ${r.valid ? "yes" : `no (${r.noncompliantReasons.join("; ")})`} | ${r.probePass ? "pass" : "fail"} | ${r.workerTestsPass ? "pass" : "fail"} | ${r.launchModel ?? r.modelId ?? "?"} | ${r.turns} | ${r.readCalls} | ${r.editCalls} | ${r.unnecessaryPostEditRereads} | ${r.postEditRereads} | ${r.rereadCalls} | ${r.anchorErrors} | ${r.malformedAnchors} | ${r.badPayload} | ${r.batchAbort} | ${r.editRejections}/${r.editCalls} | ${r.errs.length ? r.errs.join(", ") : "-"} |`,
    );
  }
  writeFileSync(join(evidence, "scorecard.md"), mdLines.join("\n") + "\n");
  console.log(mdLines.join("\n"));
  console.log(`\nEvidence written to: ${evidence}`);
}

function cmdCleanup(flags) {
  const runId = flags["run-id"];
  if (!runId) throw new Error("--run-id is required");
  const orch = flags.orch ?? `pbe-orch-${runId}`;
  const group = `pbe-verify-${runId}`;
  const scratch = scratchDirFor(runId);

  try {
    const raw = execFileSync(
      "uv",
      ["run", "--script", DEFAULT_COORD, "status", "--group", group, "--json"],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(raw);
    for (const a of parsed.agents ?? []) {
      try {
        execFileSync("uv", [
          "run",
          "--script",
          DEFAULT_COORD,
          "unregister",
          a.name,
          "--group",
          group,
        ]);
      } catch {}
      if (a.block_id) {
        try {
          execFileSync("rex", ["block", "close", a.block_id]);
        } catch {}
      }
      console.log(`Cleaned worker ${a.name} (${a.block_id ?? "no-block"})`);
    }
  } catch {}

  try {
    execFileSync("uv", ["run", "--script", DEFAULT_COORD, "unregister", orch]);
    console.log(`Unregistered ${orch}`);
  } catch {}

  rmSync(scratch, { recursive: true, force: true });
  console.log(`Removed scratch ${scratch} (evidence preserved)`);
}

const [cmd, ...rest] = process.argv.slice(2);
const flags = parseFlags(rest);

try {
  if (cmd === "doctor") cmdDoctor(flags);
  else if (cmd === "prepare") cmdPrepare(flags);
  else if (cmd === "launch") cmdLaunch(flags);
  else if (cmd === "score") cmdScore(flags);
  else if (cmd === "cleanup") cmdCleanup(flags);
  else {
    console.error("Usage: ablate.mjs <doctor|prepare|launch|score|cleanup> [--flags]");
    process.exit(1);
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
