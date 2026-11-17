import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Provider-specific code lives only in the provider (Frank, 17 Nov 2026): no page tests a memory provider's id.
 * Every fact comes from the runtime's answer (`memory_accounts.list` declares, `selfRun`, `providerName`), which
 * `gateway/memoryAccountsApi.ts` reads, so that file is the one place that names the ids. The runtime's own check
 * is `runtime/src/memory-providers/provider-names.guard.test.ts`. Tests may use them as fixtures; comments may name them.
 */
const IDS = ["fold-cloud", "fold-community", "instance-index"];
const SRC = path.resolve(__dirname, "..");
const ALLOWED = new Set(["gateway/memoryAccountsApi.ts"]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "test" ? [] : sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

/** The code without its comments; a `//` inside a string cuts the rest of that line, which only hides text. */
const codeOf = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("memory provider ids in the UI", () => {
  it("are spelled only where the runtime's answer is read", () => {
    const files = sourceFiles(SRC);
    expect(files.length).toBeGreaterThan(500);
    const found: string[] = [];
    for (const file of files) {
      const relative = path.relative(SRC, file).split(path.sep).join("/");
      if (ALLOWED.has(relative)) continue;
      const code = codeOf(readFileSync(file, "utf8"));
      for (const id of IDS) if (new RegExp(`["'\`]${id}["'\`:/]`).test(code)) found.push(`${relative}: ${id}`);
    }
    expect(found).toEqual([]);
  });
});
