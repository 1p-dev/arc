// The chain-entry grammar (`provider/model[@profile][ [level] ]`) has two
// implementations in packages with no import path between them: the canon
// owner here, read by the router and the write boundary, and the UI copy in
// ui/src/lib/chainEntry.ts, read by the chain editor that writes the entries.
// If the two ever parse one entry differently, the editor shows one level and
// the runner dispatches another, so this pin runs BOTH over the same corpus
// and compares the split and the format, plus the vocabulary itself. The UI
// module is loaded by a computed path so the runtime's type-check never follows
// it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { CHAIN_ENTRY_THINKING_LEVELS, formatChainEntry, splitTrailingThinkingLevel } from "./chain-entry.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "chainEntry.ts");

type UiModule = {
  CHAIN_ENTRY_THINKING_LEVELS: readonly string[];
  splitTrailingThinkingLevel: (raw: string) => { ref: string; thinking?: string; invalidThinking?: string };
  formatChainEntry: (ref: string, thinking?: string | null) => string;
};

let ui: UiModule;

/** Every shape the grammar distinguishes, including the ones it must leave alone. */
const CORPUS = [
  "anthropic/claude-opus-4-8",
  "anthropic/claude-opus-4-8[high]",
  "anthropic/claude-sonnet-5[medium]",
  "openai/gpt-5.5@work",
  "openai/gpt-5.5@work[off]",
  "ollama/llama3:8b[low]",
  "p/m[default]",
  "p/m[DEFAULT]",
  "p/m[]",
  "p/m[loud]",
  "p/m[on]",
  "p/m[high]@work",
  "p/m[high]x",
  "  p/m [ High ]  ",
  "[high]",
  "",
  "bare-alias[adaptive]",
];

beforeAll(async () => {
  ui = (await import(/* @vite-ignore */ uiModule)) as UiModule;
});

describe("the runtime grammar and the UI copy agree", () => {
  it("loads the UI copy (control: the parity check has something to compare)", () => {
    expect(typeof ui.splitTrailingThinkingLevel).toBe("function");
    expect(ui.splitTrailingThinkingLevel("p/m[high]")).toEqual({ ref: "p/m", thinking: "high" });
  });

  it("names the same vocabulary in the same order", () => {
    expect([...ui.CHAIN_ENTRY_THINKING_LEVELS]).toEqual([...CHAIN_ENTRY_THINKING_LEVELS]);
  });

  it.each(CORPUS)("splits %j the same way", (raw) => {
    expect(ui.splitTrailingThinkingLevel(raw)).toEqual(splitTrailingThinkingLevel(raw));
  });

  it("formats every level onto every ref the same way", () => {
    for (const ref of ["p/m", "p/m@work", "p/m[low]", "ollama/llama3:8b"]) {
      expect(ui.formatChainEntry(ref)).toBe(formatChainEntry(ref));
      expect(ui.formatChainEntry(ref, "default")).toBe(formatChainEntry(ref, "default"));
      for (const level of CHAIN_ENTRY_THINKING_LEVELS) {
        expect(ui.formatChainEntry(ref, level)).toBe(formatChainEntry(ref, level));
      }
    }
  });
});
