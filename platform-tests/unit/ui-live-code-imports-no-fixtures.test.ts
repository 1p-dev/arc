/**
 * No fixture or mockup reaches what the UI renders live.
 *
 * The UI keeps captured router answers, fake lists and gallery stand-ins for its tests and its dev galleries
 * (`ui/src/test/**`, `ui/dev-cards/**`), such as `ui/src/test/fixtures/cliproxy-models-list-2026-11-30.json`: a
 * CLIProxyAPI model list with Opus 4 to 4.8 in it. A screenshot of a gallery built on it was once taken for the live
 * router card. They stay out of the app's own code: no file under `ui/src` that is not a test may import a module
 * under `ui/src/test/`, `ui/dev-cards/`, or any `fixtures`, `__fixtures__` or `__mocks__` folder.
 *
 * This reads the source text only; it builds nothing.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const uiRoot = path.join(repoRoot, "ui");
const uiSrc = path.join(uiRoot, "src");

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/u;
const TEST_FILE = /\.(?:test|spec|e2e)\.[cm]?[jt]sx?$/u;
const FIXTURE_DIR_SEGMENTS = new Set(["fixtures", "__fixtures__", "__mocks__"]);

/** The source with block and line comments blanked, so a path named in a comment is no import. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/(^|[^:\\'"`])\/\/[^\n]*/gmu, "$1");
}

/** Every import specifier in a source text: static, re-export, side-effect, dynamic and `import.meta.glob`. */
function importSpecifiers(rawSource: string): string[] {
  const source = withoutComments(rawSource);
  const patterns = [
    /\b(?:import|export)\s[^'"`;]*?\sfrom\s*['"]([^'"]+)['"]/gu,
    /\bimport\s*['"]([^'"]+)['"]/gu,
    /\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/gu,
    /\bimport\.meta\.glob\s*\(\s*['"`]([^'"`]+)['"`]/gu,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/gu,
  ];
  const out: string[] = [];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (typeof match[1] === "string") {
        out.push(match[1]);
      }
    }
  }
  return out;
}

/** The repository path a UI specifier names, or undefined for a package import. */
function resolveUiSpecifier(fromFile: string, specifier: string): string | undefined {
  const bare = specifier.split("?")[0] ?? specifier;
  if (bare.startsWith("@/")) {
    return path.join(uiSrc, bare.slice(2));
  }
  if (bare.startsWith("./") || bare.startsWith("../")) {
    return path.resolve(path.dirname(fromFile), bare);
  }
  if (bare.startsWith("/")) {
    return path.join(uiRoot, bare);
  }
  return undefined;
}

/** Why a resolved path is a fixture or mockup, or undefined when it is ordinary app code. */
function fixtureReason(target: string): string | undefined {
  const relative = path.relative(uiRoot, target).split(path.sep).join("/");
  if (relative === "src/test" || relative.startsWith("src/test/")) {
    return "the UI's test helpers and fixtures (ui/src/test)";
  }
  if (relative === "dev-cards" || relative.startsWith("dev-cards/")) {
    return "the dev galleries (ui/dev-cards)";
  }
  const segment = relative.split("/").find((part) => FIXTURE_DIR_SEGMENTS.has(part));
  return segment ? `a ${segment} folder` : undefined;
}

function liveUiFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full === path.join(uiSrc, "test") || FIXTURE_DIR_SEGMENTS.has(entry.name)) {
        continue;
      }
      out.push(...liveUiFiles(full));
    } else if (entry.isFile() && SOURCE_FILE.test(entry.name) && !TEST_FILE.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("UI live code and fixtures", () => {
  it("imports no fixture, test helper or dev-gallery module from any live UI file", () => {
    const files = liveUiFiles(uiSrc);
    expect(files.length, "no live UI files found; the walk is broken").toBeGreaterThan(100);
    const offences: string[] = [];
    for (const file of files) {
      const source = fs.readFileSync(file, "utf8");
      for (const specifier of importSpecifiers(source)) {
        const target = resolveUiSpecifier(file, specifier);
        const reason = target ? fixtureReason(target) : undefined;
        if (reason) {
          offences.push(`${path.relative(repoRoot, file)} imports "${specifier}", ${reason}`);
        }
      }
    }
    expect(offences).toEqual([]);
  });

  it("catches each way of naming a fixture", () => {
    const from = path.join(uiSrc, "components", "routers", "RouterCard.tsx");
    const planted = [
      'import list from "../../test/fixtures/cliproxy-models-list-2026-11-30.json";',
      'import { routerModels } from "@/test/helpers/router-models";',
      'export { stub } from "../../../dev-cards/gallery-model-picker-runtime";',
      'const lazy = () => import("@/test/fixtures/model-purposes.json");',
      'const all = import.meta.glob("/src/test/fixtures/*.json");',
      'import "./__mocks__/gateway";',
      'import raw from "./fixtures/models.json?raw";',
    ];
    for (const line of planted) {
      const reasons = importSpecifiers(line).map((specifier) => {
        const target = resolveUiSpecifier(from, specifier);
        return target ? fixtureReason(target) : undefined;
      });
      expect(reasons.length, line).toBeGreaterThan(0);
      expect(reasons.every((reason) => reason !== undefined), line).toBe(true);
    }
  });

  it("lets ordinary app imports and packages through", () => {
    const from = path.join(uiSrc, "components", "routers", "RouterCard.tsx");
    const fine = [
      'import { useQuery } from "@tanstack/react-query";',
      'import { Button } from "@/components/ui/button";',
      'import { modelProviders } from "../modelProviders";',
      'import type { RouterModel } from "@/gateway/routerPanelApi";',
      'const testIds = "src/test/fixtures is only text here";',
      '// Built like import x from "@/test/fixtures/models.json", but from the live gateway.',
      '/* The gallery does import("../../dev-cards/gallery-model-picker-runtime"); this file does not. */',
      '/**\n * `import "./__mocks__/gateway"` in a JSDoc line\n */',
    ];
    for (const line of fine) {
      const reasons = importSpecifiers(line).map((specifier) => {
        const target = resolveUiSpecifier(from, specifier);
        return target ? fixtureReason(target) : undefined;
      });
      expect(reasons.every((reason) => reason === undefined), line).toBe(true);
    }
  });
});
