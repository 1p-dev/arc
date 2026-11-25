import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * `headline.ts` imports nothing. The web app imports this one file by a relative path out of `ui/`, and the UI image
 * copies only that file into its build (`Dockerfile.ui`), so an import of its own, even of a sibling in `shared/`,
 * would be a module the UI build cannot find.
 */

const SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), "headline.ts");

/** Every module a file names: static imports and re-exports, side-effect imports, `import()` and `require()`. */
function specifiersOf(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
  const patterns = [
    /\b(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gu,
    /\bimport\s*["']([^"']+)["']/gu,
    /\bimport\s*\(\s*["']([^"']+)["']/gu,
    /\brequire\s*\(\s*["']([^"']+)["']/gu,
  ];
  return patterns.flatMap((pattern) => Array.from(code.matchAll(pattern), (match) => match[1] ?? "")).toSorted();
}

describe("shared/headline.ts", () => {
  it("imports nothing, so the one file the UI image copies is enough", () => {
    expect(specifiersOf(fs.readFileSync(SOURCE, "utf8"))).toEqual([]);
  });

  it("the scan sees each way a file can name another", () => {
    const sample = [
      `import { a } from "./a.js";`,
      `import type { B } from "../b.js";`,
      `export * from '../../c.js';`,
      `import "./d.js";`,
      `const e = await import("./e.js");`,
      `const f = require("node:fs");`,
      `// import { g } from "./g.js";`,
      `/* import { h } from "./h.js"; */`,
    ].join("\n");
    expect(specifiersOf(sample)).toEqual(["../../c.js", "../b.js", "./a.js", "./d.js", "./e.js", "node:fs"]);
  });
});
