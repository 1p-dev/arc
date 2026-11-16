import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { bundledCatalogue } from "../catalog/catalogue-holder.js";

/**
 * The judge keeps no list of providers of its own (plan one-provider-connection,
 * phase 3): a provider's adapter is its wire's, made from its catalogue file, so
 * no code in `src/judge` names a catalogue provider. The wires are named as
 * wire formats (`typesafe-decisions`, `google-decisions`), never as a provider;
 * comments may name providers freely.
 */

const JUDGE_DIR = path.dirname(fileURLToPath(import.meta.url));

/** The file's code without its comments. A `//` inside a string cuts the rest of that line too, which only hides text. */
function codeOf(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

describe("the judge's code", () => {
  it("names no catalogue provider in a string", () => {
    const providers = bundledCatalogue().providers.map((provider) => provider.id);
    expect(providers.length).toBeGreaterThan(5);
    const files = fs.readdirSync(JUDGE_DIR).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
    expect(files).toContain("service.ts");
    const found: string[] = [];
    for (const file of files) {
      const code = codeOf(fs.readFileSync(path.join(JUDGE_DIR, file), "utf8"));
      for (const provider of providers) {
        if (new RegExp(`["'\`]${provider.replace(/[-.]/g, "\\$&")}["'\`/]`).test(code)) {
          found.push(`${file}: ${provider}`);
        }
      }
    }
    expect(found).toEqual([]);
  });
});
