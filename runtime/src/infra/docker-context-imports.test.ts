/**
 * No file that ships in a runtime image's build context imports one that does not.
 *
 * Both runtime Docker builds strip test files from their context by pattern
 * (`**\/*.test.ts`, `**\/*.test-helpers.ts` and the rest, in the root
 * `.dockerignore` and in `runtime/.dockerignore`) and then typecheck and bundle
 * what is left. A host build and a local typecheck read the whole tree, so a
 * shipped file that imports a stripped one passes everywhere except the image
 * build, where it is `TS2307: Cannot find module`. That happened on main
 * (instance-transfer's `restart.test-harness.ts` imported
 * `transfer.test-helpers.ts`, the builder's follow-up 8) and was guarded for
 * that one folder. This is the same guard for every source the runtime's
 * typecheck includes: `src/`, `test/` and `extensions/`.
 *
 * The ignore files are READ, never restated: their rules are applied in order,
 * last match wins, a `!` rule re-includes, and a rule that matches a directory
 * takes everything beneath it. A relative import is resolved the way the
 * compiler resolves it here (`.js` to `.ts` or `.tsx`, `.mjs` to `.mts`); a
 * target that does not exist is the compiler's to report, not this guard's.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const runtimeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const repoRoot = path.dirname(runtimeRoot);
const SOURCE_ROOTS = ["src", "test", "extensions"];
const SOURCE = /\.(?:ts|tsx|mts|cts)$/;

type Rule = { negated: boolean; regex: RegExp; raw: string };

/** One `.dockerignore` pattern as a regex over a context-relative path with `/` separators. */
function dockerignorePatternToRegex(pattern: string): RegExp {
  const body = pattern.replace(/^\/+/, "").replace(/\/+$/, "");
  let out = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "*" && body[i + 1] === "*") {
      // `**` spans any number of directories, including none: `a/**/b` matches `a/b`.
      i += 1;
      if (body[i + 1] === "/") {
        i += 1;
        out += "(?:.*/)?";
      } else {
        out += ".*";
      }
    } else if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "[") {
      const close = body.indexOf("]", i + 1);
      if (close === -1) {
        out += "\\[";
      } else {
        const inner = body
          .slice(i + 1, close)
          .replace(/^!/, "^")
          .replace(/\\/g, "\\\\");
        out += `[${inner}]`;
        i = close;
      }
    } else if ("\\^$.|+(){}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`);
}

function parseDockerignore(text: string): Rule[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      const negated = line.startsWith("!");
      const pattern = negated ? line.slice(1).trim() : line;
      return { negated, regex: dockerignorePatternToRegex(pattern), raw: line };
    });
}

/** Whether a context-relative path is left out of the context: the last rule that matches it, or a parent, decides. */
function isExcluded(rules: readonly Rule[], relative: string): boolean {
  const segments = relative.split("/");
  const candidates = segments.map((_, index) => segments.slice(0, index + 1).join("/"));
  let excluded = false;
  for (const rule of rules) {
    if (candidates.some((candidate) => rule.regex.test(candidate))) {
      excluded = !rule.negated;
    }
  }
  return excluded;
}

/** Every relative module specifier in a source: static and type imports, re-exports, `import()` and `require()`. */
function relativeSpecifiers(source: string): string[] {
  const found = new Set<string>();
  const patterns = [
    /\b(?:import|export)\s[^;]*?\bfrom\s*["'](\.{1,2}\/[^"']+)["']/g,
    /\bimport\s*["'](\.{1,2}\/[^"']+)["']/g,
    /\bimport\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      found.add(match[1]);
    }
  }
  return [...found];
}

/** The file a relative specifier names, as the compiler resolves it here, or null when none exists. */
function resolveSpecifier(fromFile: string, specifier: string): string | null {
  const target = path.resolve(path.dirname(fromFile), specifier);
  const swapped: Record<string, string[]> = {
    ".js": [".ts", ".tsx"],
    ".jsx": [".tsx"],
    ".mjs": [".mts"],
    ".cjs": [".cts"],
  };
  const extension = path.extname(target);
  const stem = target.slice(0, target.length - extension.length);
  const candidates = [
    ...(swapped[extension] ?? []).map((replacement) => stem + replacement),
    target,
    ...(extension ? [] : [".ts", ".tsx", "/index.ts"].map((suffix) => target + suffix)),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile()) ?? null;
}

function sourcesUnder(root: string): string[] {
  const out: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && SOURCE.test(entry.name)) {
        out.push(full);
      }
    }
  }
  return out;
}

const toPosix = (value: string) => value.split(path.sep).join("/");

const CONTEXTS = [
  { name: "root .dockerignore", root: repoRoot, ignore: path.join(repoRoot, ".dockerignore") },
  { name: "runtime/.dockerignore", root: runtimeRoot, ignore: path.join(runtimeRoot, ".dockerignore") },
];

describe("the Docker ignore patterns", () => {
  it("read the way a build reads them (control)", () => {
    const rules = parseDockerignore(
      ["**/*.test.ts", "runtime/**/*.test-helpers.ts", "assets/*", "!assets/keep/", "!assets/keep/**", "dist"].join(
        "\n",
      ),
    );
    expect(isExcluded(rules, "src/a/b.test.ts")).toBe(true);
    expect(isExcluded(rules, "b.test.ts")).toBe(true);
    expect(isExcluded(rules, "src/a/b.ts")).toBe(false);
    expect(isExcluded(rules, "runtime/src/x/restart-harness.test-helpers.ts")).toBe(true);
    expect(isExcluded(rules, "runtime/src/x/chunk-test-helpers.ts")).toBe(false);
    expect(isExcluded(rules, "assets/drop/file.md")).toBe(true);
    expect(isExcluded(rules, "assets/keep/file.md")).toBe(false);
    expect(isExcluded(rules, "dist/index.js")).toBe(true);
    expect(isExcluded(rules, "src/dist.ts")).toBe(false);
  });

  it("find the specifiers a source imports (control)", () => {
    const source = [
      'import { a } from "./a.js";',
      'import type { B } from "../b.js";',
      'export { c } from "./c.js";',
      'export * from "./d.js";',
      'import "./side-effect.js";',
      'const e = await import("./e.js");',
      'const f = require("./f.js");',
      'import x from "node:fs";',
      "import {\n  g,\n  h,\n} from './g.js';",
    ].join("\n");
    expect(relativeSpecifiers(source).toSorted()).toEqual(
      ["../b.js", "./a.js", "./c.js", "./d.js", "./e.js", "./f.js", "./g.js", "./side-effect.js"].toSorted(),
    );
  });
});

describe("the runtime's build contexts", () => {
  const sources = SOURCE_ROOTS.flatMap((root) =>
    fs.existsSync(path.join(runtimeRoot, root)) ? sourcesUnder(path.join(runtimeRoot, root)) : [],
  );

  it("walk a real tree (control: the census is not empty and holds the harness this guard began with)", () => {
    expect(sources.length).toBeGreaterThan(1000);
    expect(
      sources.some((file) => file.endsWith(path.join("instance-transfer", "restart-harness.test-helpers.ts"))),
    ).toBe(true);
  });

  it.each(CONTEXTS)("never import a stripped file from a shipped one: $name", ({ root, ignore }) => {
    const rules = parseDockerignore(fs.readFileSync(ignore, "utf8"));
    const excluded = (file: string) => {
      const relative = toPosix(path.relative(root, file));
      return relative.startsWith("../") || isExcluded(rules, relative);
    };
    // The pattern this guard exists for must bite in this context, or the rules were misread.
    expect(excluded(path.join(runtimeRoot, "src", "instance-transfer", "transfer.test-helpers.ts"))).toBe(true);
    expect(excluded(path.join(runtimeRoot, "src", "instance-transfer", "component.ts"))).toBe(false);

    const violations: string[] = [];
    let checked = 0;
    for (const file of sources) {
      if (excluded(file)) {
        continue;
      }
      checked += 1;
      for (const specifier of relativeSpecifiers(fs.readFileSync(file, "utf8"))) {
        const target = resolveSpecifier(file, specifier);
        if (target && excluded(target)) {
          violations.push(`${toPosix(path.relative(runtimeRoot, file))} imports ${specifier}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(1000);
    expect(violations).toEqual([]);
  });
});
