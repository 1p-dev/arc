import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ADDON_DEPENDENT_TESTS,
  addonDependentTestExcludes,
  isOptionalAddonPresent,
  PLATFORM_ADDON_DEPENDENT_TESTS,
  type OptionalAddonId,
} from "../../test/helpers/optional-addons.js";
import { OPTIONAL_ADDON_IDS } from "../canon/optional-addons.js";

/**
 * The public tree has none of the optional add-on folders, so nothing outside them may need them: no shipped file
 * imports one, and every test that does is on the list the vitest configs skip while the folder is absent. This
 * walks the sources, so it holds on a full tree and on a public one.
 */
const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PLATFORM_ROOT = path.resolve(RUNTIME_ROOT, "..", "platform-tests");
const SKIPPED_DIRS = new Set(["node_modules", ".local", "dist", ".generated"]);
const SELF = "src/plugins/optional-addons.guard.test.ts";

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) {
    return out;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) {
        walk(path.join(dir, entry.name), out);
      }
    } else if (/\.(?:ts|tsx)$/u.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

/** Source lines minus whole-line comments, which may name a folder without using it. */
function codeOf(source: string): string {
  return source
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/u.test(line))
    .join("\n");
}

/**
 * The patterns that say a file needs add-on `id` (a path or id string, quoted with ', " or `):
 * - a module specifier naming its folder, in any form that loads or mocks it;
 * - a path built from `"extensions", "<id>"`, as the staging helpers and fs reads do;
 * - a call to a staging helper with the id;
 * - a bundled-plugin test helper listing the id;
 * - an assertion on the real bundled manifest's scope (`pluginIds` / `bundledIds`), which exists only with the folder.
 * The last one is a heuristic. The whole unit suite, run once on a tree without the folders, is the backstop.
 */
function patternsFor(id: string): RegExp[] {
  const q = "[\"'`]";
  return [
    new RegExp(
      `(?:\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\bimport\\s+|\\brequire\\s*\\(\\s*|\\bvi\\s*\\.\\s*(?:mock|doMock|unmock|importActual|importMock)\\s*\\(\\s*)${q}[^"'\`]*extensions/${id}(?:/|${q})`,
      "u",
    ),
    new RegExp(`${q}extensions${q}\\s*,\\s*${q}${id}${q}`, "u"),
    new RegExp(`\\bstage\\w*Extension\\s*\\(\\s*(?:\\{[^}]*\\bextId\\s*:\\s*)?${q}${id}${q}`, "u"),
    new RegExp(`useVitestBundledPlugins\\(\\[[^\\]]*${q}${id}${q}`, "u"),
    new RegExp(`\\b(?:pluginIds|bundledIds)\\s*:\\s*\\[[^\\]]*${q}${id}${q}`, "u"),
  ];
}

/** The add-ons a source file needs, by `patternsFor`. */
function addonsReferenced(source: string): Set<string> {
  const code = codeOf(source);
  const found = new Set<string>();
  for (const id of OPTIONAL_ADDON_IDS) {
    if (patternsFor(id).some((pattern) => pattern.test(code))) {
      found.add(id);
    }
  }
  return found;
}

/**
 * Test files the patterns match that still run without the folders, each with why. Add a file here only after running it
 * on a tree without them.
 */
const NEEDS_NO_FOLDER: Readonly<Record<string, string>> = {
  "src/gateway/server-methods/account-test.player-one-hosts.test.ts": "stubs the plugin scope it asserts on",
  "src/plugins/bundled-plugin-metadata.test.ts": "builds its own temporary extensions folder",
  "src/plugins/provider-runtime.test.ts": "stubs the plugin scope it asserts on",
};

const isTestFile = (file: string) => /\.test\.tsx?$/u.test(file);

describe("optional bundled add-ons", () => {
  const runtimeFiles = [...walk(path.join(RUNTIME_ROOT, "src")), ...walk(path.join(RUNTIME_ROOT, "test"))];
  const platformFiles = walk(PLATFORM_ROOT);

  it("are not imported by a shipped file", () => {
    const offenders = runtimeFiles
      .filter((file) => !isTestFile(file) && !path.relative(RUNTIME_ROOT, file).startsWith(`test${path.sep}`))
      .filter((file) => addonsReferenced(fs.readFileSync(file, "utf8")).size > 0)
      .map((file) => path.relative(RUNTIME_ROOT, file));
    // Test helpers under src/ (`*.e2e-mocks.ts`, `*.test-helpers.ts`) load an add-on through `loadOptionalAddonPlugin`.
    expect(offenders).toEqual([]);
  });

  it("are imported only by tests the vitest configs skip while the folder is absent", () => {
    const missing: string[] = [];
    for (const [root, files, listed] of [
      [RUNTIME_ROOT, runtimeFiles, ADDON_DEPENDENT_TESTS],
      [PLATFORM_ROOT, platformFiles, PLATFORM_ADDON_DEPENDENT_TESTS],
    ] as const) {
      for (const file of files.filter(isTestFile)) {
        const relative = path.relative(root, file).split(path.sep).join("/");
        if (relative === SELF || NEEDS_NO_FOLDER[relative]) {
          continue;
        }
        const needs = addonsReferenced(fs.readFileSync(file, "utf8"));
        const listedNeeds: readonly string[] = listed[relative] ?? [];
        for (const id of needs) {
          if (!listedNeeds.includes(id)) {
            missing.push(`${relative} needs ${id}`);
          }
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("are listed only for files that exist and use them", () => {
    const stale: string[] = [];
    for (const [root, listed] of [
      [RUNTIME_ROOT, ADDON_DEPENDENT_TESTS],
      [PLATFORM_ROOT, PLATFORM_ADDON_DEPENDENT_TESTS],
    ] as const) {
      for (const [relative, needs] of Object.entries(listed)) {
        const file = path.join(root, relative);
        if (!fs.existsSync(file)) {
          stale.push(`${relative} does not exist`);
        }
        for (const id of needs) {
          if (!OPTIONAL_ADDON_IDS.includes(id)) {
            stale.push(`${relative} names ${id}, which is not an optional add-on`);
          }
        }
      }
    }
    expect(stale).toEqual([]);
  });

  it("skip exactly the tests whose add-on is absent", () => {
    const tests = { "a.test.ts": ["player-one-trial"], "b.test.ts": ["anthropic-subscription"] } as const;
    const root = fs.mkdtempSync(path.join(RUNTIME_ROOT, ".optional-addons-"));
    try {
      fs.mkdirSync(path.join(root, "extensions", "anthropic-subscription"), { recursive: true });
      fs.writeFileSync(path.join(root, "extensions", "anthropic-subscription", "index.ts"), "");
      expect(isOptionalAddonPresent("anthropic-subscription", root)).toBe(true);
      expect(isOptionalAddonPresent("player-one-trial", root)).toBe(false);
      expect(addonDependentTestExcludes(tests, root)).toEqual(["a.test.ts"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("have a canon list the test helper's ids follow", () => {
    const ids: readonly OptionalAddonId[] = ["anthropic-subscription", "player-one-provider", "player-one-trial"];
    expect([...OPTIONAL_ADDON_IDS].toSorted()).toEqual([...ids].toSorted());
  });

  it("are named in the helper's loader and the ambient declarations for every canon id", () => {
    const helper = fs.readFileSync(path.join(RUNTIME_ROOT, "test", "helpers", "optional-addons.ts"), "utf8");
    const declarations = fs.readFileSync(path.join(RUNTIME_ROOT, "src", "types", "optional-addons.d.ts"), "utf8");
    for (const id of OPTIONAL_ADDON_IDS) {
      expect(helper, `${id} in loadOptionalAddonPlugins`).toContain(`loadOptionalAddonPlugin<T>("${id}")`);
      expect(declarations, `${id} in the ambient declarations`).toContain(`declare module "*/${id}/index.js";`);
    }
  });

  it("see every way a test can need an add-on", () => {
    const id = "anthropic-subscription";
    const spellings: Record<string, string> = {
      "static import": `import plugin from "../../extensions/${id}/index.js";`,
      "type import": `import type { X } from "../../extensions/${id}/types.js";`,
      "export from": `export { X } from "../../extensions/${id}/index.js";`,
      "dynamic import": `await import("../../extensions/${id}/usage.js");`,
      "dynamic import over lines": `await import(\n  "../../extensions/${id}/usage.js",\n);`,
      "side-effect import": `import "../../extensions/${id}/setup.js";`,
      "bare folder import": `import plugin from "../../extensions/${id}";`,
      "template-literal import": "await import(`../../extensions/" + id + "/index.js`);",
      require: `const plugin = require("../../extensions/${id}/index.js");`,
      "vi.mock": `vi.mock("../../extensions/${id}/index.js", () => ({}));`,
      "vi.doMock": `vi.doMock("../../extensions/${id}/index.js");`,
      "vi.importActual": `await vi.importActual("../../extensions/${id}/index.js");`,
      "vi.importMock": `await vi.importMock("../../extensions/${id}/index.js");`,
      "path.join with the folder": `fs.readdirSync(path.join(ROOT, "extensions", "${id}"));`,
      "path.join with a template literal": "path.join(ROOT, `extensions`, `" + id + "`)",
      "stage helper, id first": `stageRealExtension("${id}", target);`,
      "stage helper, params object": `stageRealExtension({ extId: "${id}", targetRoot: bundledRoot });`,
      "bundled-plugin helper": `useVitestBundledPlugins(["anthropic", "${id}"]);`,
      "bundled manifest scope": `expect(scope).toEqual({ pluginIds: ["anthropic", "${id}"], bundledIds: ["anthropic", "${id}"] });`,
    };
    const missed = Object.entries(spellings)
      .filter(([, source]) => !addonsReferenced(source).has(id))
      .map(([name]) => name);
    expect(missed).toEqual([]);

    const notNeeds: Record<string, string> = {
      "a public extension": `import plugin from "../../extensions/anthropic/index.js";`,
      "a longer folder name": `import plugin from "../../extensions/${id}-extra/index.js";`,
      "a comment": `// stageRealExtension("${id}", target);\n * import x from "../extensions/${id}/index.js";`,
      "the id as plain text": `expect(row.provider).toBe("${id}");`,
    };
    const falsePositives = Object.entries(notNeeds)
      .filter(([, source]) => addonsReferenced(source).has(id))
      .map(([name]) => name);
    expect(falsePositives).toEqual([]);
  });
});
