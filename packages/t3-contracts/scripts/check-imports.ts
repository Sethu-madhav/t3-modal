/**
 * Fails when code outside tests loads @t3tools/contracts as a value. The proxy imports its types
 * only, so nothing from `effect` reaches the t3modal binary (implementation.md §10.1).
 * Usage: bun packages/t3-contracts/scripts/check-imports.ts [dir...]
 * With no directories, it checks apps/ and packages/, except packages/t3-contracts itself.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const MODULE = String.raw`@t3tools/contracts(?:/[^"'\s]*)?`;

/** Static `import ... from` and `export ... from` statements naming the package. */
const FROM_STATEMENT = new RegExp(String.raw`\b(import|export)\b([^;"']*?)\bfrom\s*(["'])${MODULE}\3`, "g");
/** `import "pkg"`, `import("pkg")` and `require("pkg")`, which always load the module. */
const LOADS = new RegExp(String.raw`\bimport\s*(["'])${MODULE}\1|\b(?:import|require)\s*\(\s*(["'])${MODULE}\2\s*\)`, "g");

/** Each value import of the package in the source, as "line N: <that line>". */
export function valueImports(source: string): string[] {
  const code = blankComments(source);
  const lines = source.split("\n");
  const found = new Map<number, string>();
  const report = (index: number) => {
    const line = code.slice(0, index).split("\n").length;
    found.set(line, `line ${line}: ${lines[line - 1]!.trim()}`);
  };

  for (const match of code.matchAll(FROM_STATEMENT)) {
    // Only `import type ...` and `export type ...` are erased whole. `import { type A }` still loads the module.
    if (!/^\s+type\b/.test(match[2]!)) {
      report(match.index);
    }
  }
  for (const match of code.matchAll(LOADS)) {
    report(match.index);
  }
  return [...found.entries()].sort(([a], [b]) => a - b).map(([, text]) => text);
}

/** Replaces comments with spaces, keeping newlines so line numbers stay right. */
function blankComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`])\/\/[^\n]*/g, (comment, before: string) => before + " ".repeat(comment.length - before.length));
}

function sourceFiles(dir: string, skip: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (name === "node_modules" || resolve(path) === skip) {
      continue;
    }
    if (statSync(path).isDirectory()) {
      files.push(...sourceFiles(path, skip));
    } else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && !/\.test\.[a-z]+$/.test(name)) {
      files.push(path);
    }
  }
  return files;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "../../..");
  const dirs = process.argv.length > 2 ? process.argv.slice(2) : [join(root, "apps"), join(root, "packages")];
  const skip = resolve(root, "packages/t3-contracts");
  const problems: string[] = [];
  for (const dir of dirs) {
    for (const file of sourceFiles(resolve(dir), skip)) {
      for (const hit of valueImports(readFileSync(file, "utf8"))) {
        problems.push(`${relative(root, file)} ${hit}`);
      }
    }
  }
  if (problems.length > 0) {
    console.error("These load @t3tools/contracts as a value, which would put effect in the t3modal binary.");
    console.error('Use "import type" instead:');
    for (const problem of problems) console.error(`  ${problem}`);
    process.exit(1);
  }
}
