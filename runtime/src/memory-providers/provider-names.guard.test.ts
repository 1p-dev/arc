import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MEMORY_PROVIDER_IDS } from "./types.js";

/**
 * A memory provider's code lives in its own folder and nowhere else
 * (private-repo/1p/plans/memory-space-providers/sections/06-the-provider-system.md,
 * "A check fails the build when code outside the providers names one"; Frank,
 * 17 November 2026: provider-specific code only in the provider). Code
 * outside `memory-providers/<id>/` asks the registry and reads what a provider
 * declares, so no string in it spells a provider's id. Comments may.
 */

const PROVIDERS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.dirname(PROVIDERS_DIR);

/** Files outside a provider's folder that may spell some ids, each with why. */
const ALLOWED: Readonly<Record<string, { ids: readonly string[]; why: string }>> = {
  "memory-providers/types.ts": { ids: MEMORY_PROVIDER_IDS, why: "the one list of provider ids" },
  "search/sources/kinds/instance-index.ts": {
    ids: ["instance-index"],
    why: "the search source kind of the same name: its own id, not the provider's",
  },
};

/** The file's code without its comments. A `//` inside a string cuts the rest of that line too, which only hides text. */
function codeOf(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(full);
    }
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts")
      ? [full]
      : [];
  });
}

describe("memory provider code", () => {
  it("is named only inside the provider's own folder", () => {
    const files = sourceFiles(SRC_DIR);
    expect(files.length).toBeGreaterThan(1000);
    const found: string[] = [];
    for (const file of files) {
      const relative = path.relative(SRC_DIR, file).split(path.sep).join("/");
      const allowed = ALLOWED[relative]?.ids ?? [];
      const code = codeOf(fs.readFileSync(file, "utf8"));
      for (const id of MEMORY_PROVIDER_IDS) {
        if (relative.startsWith(`memory-providers/${id}/`) || allowed.includes(id)) {
          continue;
        }
        if (new RegExp(`["'\`]${id.replace(/[-.]/g, "\\$&")}["'\`:/]`).test(code)) {
          found.push(`${relative}: ${id}`);
        }
      }
    }
    expect(found).toEqual([]);
  });

  it("keeps each allowed exception to a file that exists", () => {
    for (const relative of Object.keys(ALLOWED)) {
      expect(fs.existsSync(path.join(SRC_DIR, relative)), relative).toBe(true);
    }
  });
});
