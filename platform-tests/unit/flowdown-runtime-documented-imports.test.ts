/**
 * Every `flowdown-runtime` import a skill, template, example or doc shows must
 * be a subpath the runtime package's `exports` map lists.
 *
 * Compiler workers copy these imports verbatim. On 2026-10-16 the shakedown on
 * mai had a flowdown-compiler worker follow the compiler-artifact skill's
 * `import ... from "flowdown-runtime/lib/conversation.mjs"`, which throws
 * ERR_PACKAGE_PATH_NOT_EXPORTED: the package exports `./conversation`, not its
 * file paths. Nothing compared the documented specifiers with the map.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO = path.resolve(__dirname, "..", "..");
const PACKAGE_DIR = path.join(REPO, "runtime/assets/flowdown/runtime/js");

/** Where documented imports live: shipped skills and templates, the Flowdown
 *  tree (runtime, examples, catalogue), the docs, and the compiler sources. */
const ROOTS = ["runtime/assets", "docs", "runtime/src/flowdown", "runtime/src/agents/tools/flowdown"];
const EXTENSIONS = new Set([".md", ".mjs", ".js", ".cjs", ".ts", ".mts"]);
const SKIP_DIRS = new Set(["node_modules", "dist", ".git"]);

type ExportTarget = string | { default?: string; import?: string; types?: string };

const packageJson = JSON.parse(readFileSync(path.join(PACKAGE_DIR, "package.json"), "utf8")) as {
  exports: Record<string, ExportTarget>;
};
const exportsMap = packageJson.exports;

/** `from "x"`, `import "x"`, `import("x")` and `require("x")`. Prose that only
 *  names a specifier in backticks is not an import and is left alone. */
const IMPORT_RE = /\b(?:from|import|require)\s*\(?\s*(["'])(flowdown-runtime(?:\/[^"'\s]*)?)\1/g;

function importedSpecifiers(text: string): string[] {
  return [...text.matchAll(IMPORT_RE)].map((m) => m[2]);
}

function isExported(specifier: string): boolean {
  const key = specifier === "flowdown-runtime" ? "." : `.${specifier.slice("flowdown-runtime".length)}`;
  return Object.keys(exportsMap).some((pattern) => {
    if (!pattern.includes("*")) {
      return pattern === key;
    }
    const [head, tail] = pattern.split("*");
    return key.startsWith(head) && key.endsWith(tail) && key.length >= head.length + tail.length;
  });
}

function walk(rel: string, out: string[]): void {
  const abs = path.join(REPO, rel);
  if (!existsSync(abs)) {
    return;
  }
  for (const entry of readdirSync(abs)) {
    if (SKIP_DIRS.has(entry)) {
      continue;
    }
    const childRel = `${rel}/${entry}`;
    if (statSync(path.join(REPO, childRel)).isDirectory()) {
      walk(childRel, out);
    } else if (EXTENSIONS.has(path.extname(entry))) {
      out.push(childRel);
    }
  }
}

function documentedImports(): Array<{ file: string; specifier: string }> {
  const files: string[] = [];
  for (const root of ROOTS) {
    walk(root, files);
  }
  return files.flatMap((file) =>
    importedSpecifiers(readFileSync(path.join(REPO, file), "utf8")).map((specifier) => ({ file, specifier })),
  );
}

describe("documented flowdown-runtime imports", () => {
  it("recognises an unexported file path as unexported", () => {
    const sample = [
      'import { AgentConversation } from "flowdown-runtime/lib/conversation.mjs";',
      "const { normaliseInbound } = await import('flowdown-runtime/inbound');",
    ].join("\n");
    expect(importedSpecifiers(sample)).toEqual(["flowdown-runtime/lib/conversation.mjs", "flowdown-runtime/inbound"]);
    expect(isExported("flowdown-runtime/lib/conversation.mjs")).toBe(false);
    expect(isExported("flowdown-runtime/inbound")).toBe(true);
    expect(isExported("flowdown-runtime")).toBe(true);
  });

  it("names only subpaths the runtime package exports", () => {
    const found = documentedImports();
    const unexported = found.filter((f) => !isExported(f.specifier)).map((f) => `${f.file}: ${f.specifier}`);
    expect(unexported).toEqual([]);

    // Not vacuous: the scan reaches the compiler skill and a reference example.
    expect(found).toContainEqual({
      file: "runtime/assets/skill-data/flowdown-compiler-artifact/SKILL.md",
      specifier: "flowdown-runtime/conversation",
    });
    expect(found.some((f) => f.specifier === "flowdown-runtime/scenario-runner")).toBe(true);
  });

  it("points every exported subpath at a file the package ships", () => {
    const missing = Object.entries(exportsMap)
      .filter(([key]) => !key.includes("*"))
      .flatMap(([key, target]) => {
        const files = typeof target === "string" ? [target] : [target.default ?? target.import, target.types];
        return files
          .filter((f): f is string => typeof f === "string")
          .filter((f) => !existsSync(path.join(PACKAGE_DIR, f)))
          .map((f) => `${key} -> ${f}`);
      });
    expect(missing).toEqual([]);
  });
});
