import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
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

const REGEX_PRECEDING_TOKENS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.OpenParenToken,
  ts.SyntaxKind.OpenBracketToken,
  ts.SyntaxKind.OpenBraceToken,
  ts.SyntaxKind.CommaToken,
  ts.SyntaxKind.SemicolonToken,
  ts.SyntaxKind.ColonToken,
  ts.SyntaxKind.QuestionToken,
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.ExclamationToken,
  ts.SyntaxKind.TildeToken,
  ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.CaretToken,
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsGreaterThanToken,
  ts.SyntaxKind.ReturnKeyword,
  ts.SyntaxKind.CaseKeyword,
  ts.SyntaxKind.ThrowKeyword,
  ts.SyntaxKind.InKeyword,
  ts.SyntaxKind.OfKeyword,
  ts.SyntaxKind.TypeOfKeyword,
  ts.SyntaxKind.VoidKeyword,
  ts.SyntaxKind.DeleteKeyword,
  ts.SyntaxKind.AwaitKeyword,
  ts.SyntaxKind.YieldKeyword,
  ts.SyntaxKind.ElseKeyword,
  ts.SyntaxKind.DoKeyword,
  ts.SyntaxKind.NewKeyword,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
]);

/**
 * Source without its comments, stripped with the TypeScript scanner so strings, template literals, and regexes
 * containing `/*` or `//` never fool the comment stripper.
 */
function codeOf(source: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, source);
  const chunks: string[] = [];
  const templateBraceDepths: number[] = [];
  let prevSignificant: ts.SyntaxKind | null = null;

  for (;;) {
    let token = scanner.scan();
    if (token === ts.SyntaxKind.EndOfFileToken) {
      break;
    }
    if (token === ts.SyntaxKind.SingleLineCommentTrivia) {
      continue;
    }
    if (token === ts.SyntaxKind.MultiLineCommentTrivia) {
      chunks.push(" ");
      continue;
    }
    if (
      token === ts.SyntaxKind.SlashToken &&
      (prevSignificant === null || REGEX_PRECEDING_TOKENS.has(prevSignificant))
    ) {
      token = scanner.reScanSlashToken();
    } else if (token === ts.SyntaxKind.TemplateHead) {
      templateBraceDepths.push(0);
    } else if (token === ts.SyntaxKind.OpenBraceToken && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1] += 1;
    } else if (token === ts.SyntaxKind.CloseBraceToken && templateBraceDepths.length > 0) {
      const top = templateBraceDepths[templateBraceDepths.length - 1];
      if (top > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
      } else {
        token = scanner.reScanTemplateToken(false);
        if (token === ts.SyntaxKind.TemplateTail) {
          templateBraceDepths.pop();
        }
      }
    }
    chunks.push(source.slice(scanner.getTokenPos(), scanner.getTextPos()));
    if (token !== ts.SyntaxKind.WhitespaceTrivia && token !== ts.SyntaxKind.NewLineTrivia) {
      prevSignificant = token;
    }
  }
  return chunks.join("");
}

type AddonPattern = {
  name: "specifier" | "path" | "any-string" | "template" | "stage" | "helper" | "scope";
  test: RegExp;
};

/**
 * The patterns that say a file needs add-on `id` (a path or id string, quoted with ', " or `):
 * - `specifier`: a module specifier naming its folder, in any form that loads or mocks it;
 * - `path`: a path built from `"extensions", "<id>"`, as the staging helpers and fs reads do;
 * - `any-string`: any other string holding `extensions/<id>` as a path (`path.join`, `path.resolve`, `new URL`, a map
 *   key a file reads), the catch-all;
 * - `template`: a template literal that builds `extensions/${...}` in a file that also quotes the id;
 * - `stage`: a call to a staging helper with the id;
 * - `helper`: a bundled-plugin test helper listing the id;
 * - `scope`: an assertion on the real bundled manifest's scope (`pluginIds` / `bundledIds`), which exists only with the
 *   folder. This one is a heuristic. The whole unit suite, run on a tree without the folders, is the backstop.
 */
function patternsFor(id: string): AddonPattern[] {
  const q = "[\"'`]";
  return [
    {
      name: "specifier",
      test: new RegExp(
        `(?:\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\bimport\\s+|\\brequire\\s*\\(\\s*|\\bvi\\s*\\.\\s*(?:mock|doMock|unmock|importActual|importMock)\\s*\\(\\s*)${q}[^"'\`]*extensions/${id}(?:/|${q})`,
        "u",
      ),
    },
    { name: "path", test: new RegExp(`${q}extensions${q}\\s*,\\s*${q}${id}${q}`, "u") },
    { name: "any-string", test: new RegExp(`${q}[^"'\`\\n]*\\bextensions/${id}(?:/|${q})`, "u") },
    {
      name: "template",
      test: new RegExp(
        `\`[^\`]*\\bextensions/\\$\\{[\\s\\S]*${q}${id}${q}|${q}${id}${q}[\\s\\S]*\`[^\`]*\\bextensions/\\$\\{`,
        "u",
      ),
    },
    {
      name: "stage",
      test: new RegExp(`\\bstage\\w*Extension\\s*\\(\\s*(?:\\{[^}]*\\bextId\\s*:\\s*)?${q}${id}${q}`, "u"),
    },
    { name: "helper", test: new RegExp(`useVitestBundledPlugins\\(\\[[^\\]]*${q}${id}${q}`, "u") },
    { name: "scope", test: new RegExp(`\\b(?:pluginIds|bundledIds)\\s*:\\s*\\[[^\\]]*${q}${id}${q}`, "u") },
  ];
}

/**
 * Test files a pattern matches that still run without the folders, each exempt from that one pattern only, with why.
 * Add a file here only after running it on a tree without them.
 */
const EXEMPT: Readonly<Record<string, Partial<Record<AddonPattern["name"], string>>>> = {
  "src/gateway/server-methods/account-test.player-one-hosts.test.ts": { scope: "stubs the plugin scope it asserts on" },
  "src/plugins/bundled-plugin-metadata.test.ts": {
    path: "builds its own temporary extensions folder",
    scope: "builds its own temporary extensions folder",
  },
  "src/plugins/provider-runtime.test.ts": { scope: "stubs the plugin scope it asserts on" },
  "src/agents/providers/player-one-plan-refusal.test.ts": { "any-string": "names the folder in a test title only" },
  "unit/identity-scan.test.ts": { "any-string": "checks the scan's private-path rule, which names the folder" },
};

/** The add-ons a source file needs, by `patternsFor`, leaving out the patterns `exempt` names. */
function addonsReferenced(source: string, exempt: Partial<Record<AddonPattern["name"], string>> = {}): Set<string> {
  if (!OPTIONAL_ADDON_IDS.some((id) => source.includes(id))) {
    return new Set();
  }
  const code = codeOf(source);
  const found = new Set<string>();
  for (const id of OPTIONAL_ADDON_IDS) {
    if (patternsFor(id).some((pattern) => !exempt[pattern.name] && pattern.test.test(code))) {
      found.add(id);
    }
  }
  return found;
}

/** The add-ons a source file names in a module specifier, which no per-test gate can excuse. */
function importsStatically(source: string): Set<string> {
  if (!OPTIONAL_ADDON_IDS.some((id) => source.includes(id))) {
    return new Set();
  }
  const code = codeOf(source);
  return new Set(
    OPTIONAL_ADDON_IDS.filter((id) =>
      patternsFor(id).some((pattern) => pattern.name === "specifier" && pattern.test.test(code)),
    ),
  );
}

/**
 * Whether a test file gates its own tests on `id` (`it.skipIf(!isOptionalAddonPresent("<id>"))` and the like). A gate
 * excuses every pattern but `specifier`: a static import loads with the file, before any test can skip.
 */
function gatesOn(source: string, id: string): boolean {
  if (!source.includes(`isOptionalAddonPresent("${id}")`)) {
    return false;
  }
  return codeOf(source).includes(`isOptionalAddonPresent("${id}")`);
}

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
        if (relative === SELF) {
          continue;
        }
        const source = fs.readFileSync(file, "utf8");
        const needs = addonsReferenced(source, EXEMPT[relative]);
        const imports = importsStatically(source);
        const listedNeeds: readonly string[] = listed[relative] ?? [];
        for (const id of needs) {
          if (!listedNeeds.includes(id) && (imports.has(id) || !gatesOn(source, id))) {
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
      "path.join with a slash path": `fs.readFileSync(path.join(ROOT, "extensions/${id}/1p.plugin.json"));`,
      "path.resolve to the index": `path.resolve(__dirname, "../../extensions/${id}/index.ts");`,
      "new URL": `new URL("../../extensions/${id}/manifest.json", import.meta.url);`,
      "a map key read with fs": `const CENSUS = { "extensions/${id}/index.ts": { branches: 1 } };`,
      "a template literal with an id variable": `const addon = "${id}";\nfs.existsSync(path.join(ROOT, \`extensions/\${addon}/index.ts\`));`,
      "an import after a block comment": `/* the add-on */ import plugin from "../../extensions/${id}/index.js";`,
      "an import between glob strings": `const a = "src/*.ts";\nimport plugin from "../../extensions/${id}/index.js";\nconst b = "lib/*/";`,
      "an import after a string containing space-slash-star": `const a = "a /*.ts";\nimport plugin from "../../extensions/${id}/index.js";\nconst b = "*/";`,
      "an import after a template literal tail containing space-slash-star": `const a = \`x \${y} /*\`;\nimport plugin from "../../extensions/${id}/index.js";\nconst b = \`*/\`;`,
    };
    const missed = Object.entries(spellings)
      .filter(([, source]) => !addonsReferenced(source).has(id))
      .map(([name]) => name);
    expect(missed).toEqual([]);

    const notNeeds: Record<string, string> = {
      "a public extension": `import plugin from "../../extensions/anthropic/index.js";`,
      "a longer folder name": `import plugin from "../../extensions/${id}-extra/index.js";`,
      "a line comment": `// stageRealExtension("${id}", target);`,
      "a trailing line comment": `const x = 1; // stageRealExtension("${id}", target);`,
      "a block comment": `/**\n * import x from "../extensions/${id}/index.js";\n */`,
      "the id as plain text": `expect(row.provider).toBe("${id}");`,
    };
    const falsePositives = Object.entries(notNeeds)
      .filter(([, source]) => addonsReferenced(source).has(id))
      .map(([name]) => name);
    expect(falsePositives).toEqual([]);

    // An exemption covers its own pattern only: a file exempt from the scope heuristic is still caught by an import.
    const scopeExempt = { scope: "stubs the plugin scope" } as const;
    expect(addonsReferenced(`expect(s).toEqual({ pluginIds: ["${id}"] });`, scopeExempt).has(id)).toBe(false);
    expect(addonsReferenced(`import p from "../../extensions/${id}/index.js";`, scopeExempt).has(id)).toBe(true);
  });

  it("let a file gate its own tests on the add-on instead of being listed, but never a static import", () => {
    const gated = `it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))("x", () => {});`;
    const staticImport = `import plugin from "../../extensions/anthropic-subscription/index.js";\n${gated}`;
    expect(importsStatically(staticImport).has("anthropic-subscription")).toBe(true);
    expect(importsStatically(`await loadOptionalAddonPlugin("anthropic-subscription");\n${gated}`).size).toBe(0);
    expect(
      gatesOn(`it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))("x", () => {});`, "anthropic-subscription"),
    ).toBe(true);
    expect(
      gatesOn(`it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))("x", () => {});`, "player-one-trial"),
    ).toBe(false);
    expect(gatesOn(`// isOptionalAddonPresent("anthropic-subscription")`, "anthropic-subscription")).toBe(false);
  });
});
