import { describe, expect, test } from "bun:test";
import { valueImports } from "./check-imports.ts";

describe("contracts import check", () => {
  test("type-only imports and exports pass", () => {
    const source = [
      'import type { A } from "@t3tools/contracts";',
      "import type {\n  B,\n  C,\n} from '@t3tools/contracts';",
      'export type { D } from "@t3tools/contracts";',
      'import { readFileSync } from "node:fs";',
      'import { x } from "@t3tools/contracts-other";',
      '// import { E } from "@t3tools/contracts" in a comment',
    ].join("\n");

    expect(valueImports(source)).toEqual([]);
  });

  test.each([
    ["a named value import", 'import { A } from "@t3tools/contracts";'],
    ["a multi-line value import", 'import {\n  A,\n  B,\n} from "@t3tools/contracts";'],
    ["an inline type inside braces, which still loads the module", 'import { type A } from "@t3tools/contracts";'],
    ["a namespace import", 'import * as C from "@t3tools/contracts";'],
    ["a default import", 'import C from "@t3tools/contracts";'],
    ["a default import named types", 'import types from "@t3tools/contracts";'],
    ["a side-effect import", 'import "@t3tools/contracts";'],
    ["a value re-export", 'export { A } from "@t3tools/contracts";'],
    ["a star re-export", 'export * from "@t3tools/contracts";'],
    ["a dynamic import", 'const c = await import("@t3tools/contracts");'],
    ["a require", 'const c = require("@t3tools/contracts");'],
    ["a subpath", "import { S } from '@t3tools/contracts/settings';"],
  ])("flags %s", (_label, source) => {
    expect(valueImports(source)).toHaveLength(1);
  });

  test("reports each value import with its line number", () => {
    const source = ['import type { A } from "@t3tools/contracts";', "", 'import { B } from "@t3tools/contracts";'].join("\n");

    expect(valueImports(source)).toEqual(['line 3: import { B } from "@t3tools/contracts";']);
  });

  test("reports several value imports in line order", () => {
    const source = ['import "@t3tools/contracts";', 'import { B } from "@t3tools/contracts";'].join("\n");

    expect(valueImports(source)).toEqual([
      'line 1: import "@t3tools/contracts";',
      'line 2: import { B } from "@t3tools/contracts";',
    ]);
  });
});
