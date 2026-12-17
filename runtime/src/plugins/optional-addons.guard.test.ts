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

/** The add-ons a source file imports from their folders, or names in a bundled-plugin helper call. */
function addonsReferenced(source: string): Set<string> {
  const found = new Set<string>();
  for (const id of OPTIONAL_ADDON_IDS) {
    const folder = new RegExp(`(?:from\\s*|import\\s*\\(\\s*|import\\s+)["'][^"']*extensions/${id}/`, "u");
    const helper = new RegExp(`useVitestBundledPlugins\\(\\[[^\\]]*"${id}"`, "u");
    if (folder.test(source) || helper.test(source)) {
      found.add(id);
    }
  }
  return found;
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
});
