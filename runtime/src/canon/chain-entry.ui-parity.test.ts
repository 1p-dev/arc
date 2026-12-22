// The chain-entry grammar (`provider/model[@profile][ [level,harness=<id>] ]`)
// has two implementations in packages with no import path between them: the
// canon owner here, read by the router and the write boundary, and the UI copy
// in ui/src/lib/chainEntry.ts, read by the chain editor that writes the
// entries. If the two ever parse or format one entry differently, the editor
// shows one thing and the runner dispatches another, so this pin runs BOTH
// over the same corpus and compares split, format, diagnostics, dedupe keys,
// and vocabularies. The UI module is loaded by a computed path so the
// runtime's type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  CHAIN_ENTRY_HARNESSES,
  CHAIN_ENTRY_THINKING_LEVELS,
  chainEntryDedupeKey,
  describeChainEntryError,
  formatChainEntry,
  splitTrailingThinkingLevel,
} from "./chain-entry.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "chainEntry.ts");

type UiModule = {
  CHAIN_ENTRY_THINKING_LEVELS: readonly string[];
  CHAIN_ENTRY_HARNESSES: readonly string[];
  splitTrailingThinkingLevel: (raw: string) => {
    ref: string;
    thinking?: string;
    harness?: string;
    invalidThinking?: string;
    invalidHarness?: string;
  };
  formatChainEntry: (ref: string, thinking?: string | null, harness?: string | null) => string;
  describeChainEntryError: (raw: string) => string | undefined;
  chainEntryDedupeKey: (raw: string) => string;
};

let ui: UiModule;

/** Every shape the grammar distinguishes, including the ones it must leave alone or refuse. */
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
  "[harness=claude]",
  "",
  "bare-alias[adaptive]",
  // Harness preference & combined forms
  "anthropic/claude-opus-4-8[harness=claude]",
  "anthropic/claude-opus-4-8[high,harness=arc]",
  "anthropic/claude-opus-4-8[harness=claude,high]",
  "anthropic/claude-opus-4-8[default,harness=codex]",
  "openai/gpt-5.5@work[harness=auto]",
  "openai/gpt-5.5@work[high,harness=AUTO]",
  "google-antigravity/gemini-4-neon@google-antigravity:via:cliproxy:a8[high,harness=antigravity]",
  "kimi/kimi-k2[harness=kimi]",
  "opencode/any[harness=opencode]",
  "github-copilot/gpt-5[harness=copilot]",
  // Model names with non-attribute variant brackets
  "provider/model[1m]",
  "provider/model[1m][high]",
  "provider/model[1m][harness=claude]",
  "provider/model[1m][high,harness=claude]",
  // Malformed brackets (must fail closed identically)
  "provider/model[high][harness=claude]",
  "provider/model[harness=claude][high]",
  "provider/model[default][harness=arc]",
  "provider/model[harness=]",
  "provider/model[harness=bogus]",
  "provider/model[harness=claude,harness=codex]",
  "provider/model[high,foo=bar]",
  "provider/model[high,]",
  "provider/model[,harness=claude]",
  "provider/model[low,high]",
];

beforeAll(async () => {
  ui = (await import(/* @vite-ignore */ uiModule)) as UiModule;
});

describe("the runtime grammar and the UI copy agree", () => {
  it("loads the UI copy (control: the parity check has something to compare)", () => {
    expect(typeof ui.splitTrailingThinkingLevel).toBe("function");
    expect(ui.splitTrailingThinkingLevel("p/m[high]")).toEqual({ ref: "p/m", thinking: "high" });
  });

  it("names the same vocabularies in the same order", () => {
    expect([...ui.CHAIN_ENTRY_THINKING_LEVELS]).toEqual([...CHAIN_ENTRY_THINKING_LEVELS]);
    expect([...ui.CHAIN_ENTRY_HARNESSES]).toEqual([...CHAIN_ENTRY_HARNESSES]);
  });

  it.each(CORPUS)("splits %j the same way", (raw) => {
    expect(ui.splitTrailingThinkingLevel(raw)).toEqual(splitTrailingThinkingLevel(raw));
  });

  it.each(CORPUS)("describes errors for %j the same way", (raw) => {
    expect(ui.describeChainEntryError(raw)).toEqual(describeChainEntryError(raw));
  });

  it.each(CORPUS)("computes dedupe key for %j the same way", (raw) => {
    expect(ui.chainEntryDedupeKey(raw)).toEqual(chainEntryDedupeKey(raw));
  });

  it("formats every level and harness onto every ref the same way", () => {
    const refs = [
      "p/m",
      "p/m@work",
      "p/m[low]",
      "p/m[low,harness=claude]",
      "provider/model[1m]",
      "provider/model[1m][low,harness=arc]",
      "ollama/llama3:8b",
    ];
    for (const ref of refs) {
      expect(ui.formatChainEntry(ref)).toBe(formatChainEntry(ref));
      expect(ui.formatChainEntry(ref, "default")).toBe(formatChainEntry(ref, "default"));
      expect(ui.formatChainEntry(ref, null, null)).toBe(formatChainEntry(ref, null, null));
      expect(ui.formatChainEntry(ref, null, "auto")).toBe(formatChainEntry(ref, null, "auto"));
      for (const level of CHAIN_ENTRY_THINKING_LEVELS) {
        // 2-argument call preserves any existing harness on ref
        expect(ui.formatChainEntry(ref, level)).toBe(formatChainEntry(ref, level));
        expect(ui.formatChainEntry(ref, level, null)).toBe(formatChainEntry(ref, level, null));
        expect(ui.formatChainEntry(ref, level, "auto")).toBe(formatChainEntry(ref, level, "auto"));
        for (const harness of CHAIN_ENTRY_HARNESSES) {
          expect(ui.formatChainEntry(ref, level, harness)).toBe(formatChainEntry(ref, level, harness));
        }
      }
      for (const harness of CHAIN_ENTRY_HARNESSES) {
        expect(ui.formatChainEntry(ref, null, harness)).toBe(formatChainEntry(ref, null, harness));
      }
    }
  });

  it("throws RangeError identically on invalid harness in formatChainEntry", () => {
    expect(() => ui.formatChainEntry("p/m", "high", "bogus")).toThrow(RangeError);
    expect(() => formatChainEntry("p/m", "high", "bogus" as never)).toThrow(RangeError);
    expect(() => ui.formatChainEntry("p/m", null, "")).toThrow(RangeError);
  });
});
