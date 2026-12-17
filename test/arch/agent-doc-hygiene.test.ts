import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Keeps agent-facing docs (`AGENTS.md` and `docs/agents/*.md`) free of dead
 * references and enforces pnpm-only lockfile hygiene.
 */
function agentDocFiles(): string[] {
  const files = ["AGENTS.md"];
  if (existsSync("docs/agents")) {
    for (const entry of readdirSync("docs/agents", { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md")) {
        files.push(join("docs", "agents", entry.name));
      }
    }
  }
  return files;
}

function findStaleContextRefs(text: string): string[] {
  return /\bCONTEXT\.md\b/.test(text) ? ["CONTEXT.md (use GLOSSARY.md)"] : [];
}

function findBrokenDocRefs(text: string): string[] {
  const broken: string[] = [];
  for (const match of text.matchAll(
    /`(docs\/[\w./-]+\.(?:md|yaml)|GLOSSARY\.md|CONTRIBUTING\.md)`/g,
  )) {
    const target = match[1];
    if (target !== undefined && !existsSync(target) && !broken.includes(target)) {
      broken.push(target);
    }
  }
  return broken;
}

describe("agent-facing doc hygiene", () => {
  it("keeps package-lock.json absent (use pnpm-lock.yaml)", () => {
    expect(existsSync("package-lock.json")).toBe(false);
    expect(existsSync("pnpm-lock.yaml")).toBe(true);
  });

  it("names no stale CONTEXT.md references in AGENTS.md or docs/agents/*.md", () => {
    const hits: string[] = [];
    for (const file of agentDocFiles()) {
      for (const issue of findStaleContextRefs(readFileSync(file, "utf-8"))) {
        hits.push(`${file}: ${issue}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("keeps every backticked doc path in AGENTS.md and docs/agents/*.md resolving on disk", () => {
    const broken: string[] = [];
    for (const file of agentDocFiles()) {
      for (const target of findBrokenDocRefs(readFileSync(file, "utf-8"))) {
        broken.push(`${file} -> ${target}`);
      }
    }
    expect(broken).toEqual([]);
  });

  it("positive controls: predicates fail on real violations", () => {
    expect(findStaleContextRefs("See `CONTEXT.md` for terms.")).toEqual([
      "CONTEXT.md (use GLOSSARY.md)",
    ]);
    expect(findBrokenDocRefs("See `docs/agents/nonexistent-file.md`.")).toEqual([
      "docs/agents/nonexistent-file.md",
    ]);
  });
});
