import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Keeps test/setup.ts from instantiating runtime modules before mocks exist.
 *
 * setup.ts runs BEFORE each test file registers its vi.mock factories. A value
 * import here therefore evaluates that module's whole dependency graph unmocked,
 * and every call site inside it keeps a real binding for the lifetime of the
 * worker. The test's mocks then apply to nothing: no error, no warning, the
 * suite just quietly stops testing what it claims to.
 *
 * That is not hypothetical. Five runtime imports sat here for the cache-reset
 * hooks, and the chain
 *   models-config -> providers -> auth-profiles -> vault -> auth store
 * left every mock-counting assertion in the auth suites dead. The reset helpers
 * are imported lazily inside the hooks now, which run after the mocks exist.
 * Removing the whole vault graph from setup also cut per-file setup time from
 * about 2s to 0.4s.
 *
 * `import type` is fine: it erases at compile time and pulls in nothing.
 */

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const setupPath = path.join(repoRoot, "test", "setup.ts");

/**
 * Value imports from src/ that are safe because the module itself has only
 * type-level dependencies, so evaluating it instantiates no runtime graph.
 * Adding an entry means proving that property, not just that the tests pass --
 * the failure mode is silent.
 */
const ALLOWED_RUNTIME_SRC_IMPORTS = new Set(["../src/channels/plugins/threading-helpers.js"]);

/** Strip comments and strings so import-like text inside them is not matched. */
function stripCommentsAndStrings(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1")
    .replace(/`(?:\\[\s\S]|[^\\`])*`/g, "``");
}

function collectValueImportSpecifiers(source: string): string[] {
  const cleaned = stripCommentsAndStrings(source);
  const specifiers: string[] = [];
  // Static import statements only. Dynamic import() inside a hook is the very
  // pattern this guard exists to encourage, so it must not be flagged.
  const importRe = /(^|\n)\s*import\s+([\s\S]*?)\s*from\s*["']([^"']+)["']/g;
  for (const match of cleaned.matchAll(importRe)) {
    const clause = match[2] ?? "";
    const specifier = match[3] ?? "";
    // `import type { X }` and `import { type X }` erase entirely.
    if (/^type\b/.test(clause.trim())) {
      continue;
    }
    const bindings = clause.replace(/^[^{]*\{/, "").replace(/\}[^}]*$/, "");
    const hasValueBinding =
      !clause.includes("{") ||
      bindings
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
        .some((entry) => !/^type\s/.test(entry));
    if (hasValueBinding) {
      specifiers.push(specifier);
    }
  }
  return specifiers;
}

describe("test/setup.ts import graph", () => {
  const source = fs.readFileSync(setupPath, "utf8");

  it("imports no runtime module from src/ outside the reviewed allowlist", () => {
    const offenders = collectValueImportSpecifiers(source)
      .filter((specifier) => specifier.includes("../src/"))
      .filter((specifier) => !ALLOWED_RUNTIME_SRC_IMPORTS.has(specifier))
      .toSorted();
    expect(offenders).toEqual([]);
  });

  it("keeps the reset helpers behind dynamic imports inside hooks", () => {
    // The helpers must be reached with await import(...) at hook time. A static
    // import would defeat the whole arrangement without failing anything.
    for (const helper of [
      "../src/agents/context.js",
      "../src/infra/file-lock.js",
      "../src/agents/models-config.js",
      "../src/agents/session-write-lock.js",
      "../src/config/sessions/store.js",
    ]) {
      expect(source).toContain(`import("${helper}")`);
    }
    expect(collectValueImportSpecifiers(source)).not.toContain("../src/agents/models-config.js");
  });

  it("tolerates a reset helper being mocked away without an export", () => {
    // Vitest's mocked-module namespace throws on ACCESS of a missing export, not
    // just on call, so optional chaining is not enough: the access has to sit
    // inside the try. Getting this wrong turned compact.hooks 35/35 red.
    expect(source).toMatch(/try\s*\{[\s\S]*await load\(\)[\s\S]*\}\s*catch/);
  });

  it("still parses the imports it is meant to police", () => {
    // Guard against the matcher silently breaking and passing vacuously.
    const specifiers = collectValueImportSpecifiers(source);
    expect(specifiers).toContain("vitest");
    expect(specifiers).toContain("./test-env.js");
  });
});
