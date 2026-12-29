/**
 * Reproducible closure-pattern scan over `src/**` (dev-only).
 *
 * Parses every `.ts` file under `src/` with `@babel/parser` and counts function nodes by
 * nesting depth: module-level functions (no function ancestor) vs nested closures (a
 * function ancestor exists, so the inner function value is created per outer call).
 * Definitions are AST-node counts, not runtime allocations. Usage:
 * `node scripts/scan-closures.mjs`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "@babel/parser";

const root = new URL("../", import.meta.url).pathname;
const srcDir = join(root, "src");

function collectTsFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectTsFiles(path));
    else if (entry.name.endsWith(".ts")) files.push(path);
  }
  return files.sort();
}

const FUNCTION_KINDS = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassMethod",
  "ObjectMethod",
]);

const counts = new Map();
let files = 0;

function visit(node, depth) {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) visit(item, depth);
    return;
  }
  let childDepth = depth;
  if (typeof node.type === "string" && FUNCTION_KINDS.has(node.type)) {
    const key = `${node.type}@${depth === 0 ? "module" : "nested"}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    childDepth = depth + 1;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
    if (value !== null && typeof value === "object") visit(value, childDepth);
  }
}

for (const file of collectTsFiles(srcDir)) {
  files += 1;
  const ast = parse(readFileSync(file, "utf-8"), {
    sourceType: "module",
    plugins: ["typescript"],
  });
  visit(ast, 0);
}

let total = 0;
let nestedClosures = 0;
for (const [key, value] of [...counts.entries()].sort()) {
  console.log(`${key}: ${value}`);
  total += value;
  if (key.endsWith("@nested") && !key.startsWith("FunctionDeclaration")) nestedClosures += value;
}
console.log(`files: ${files}`);
console.log(`total function nodes: ${total}`);
console.log(`nested closures (nested arrow/function-expression/method nodes): ${nestedClosures}`);
