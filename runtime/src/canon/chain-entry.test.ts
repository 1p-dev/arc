/**
 * The chain-entry grammar: `provider/model[@profile][ [level] ]`.
 *
 * Every entry ever written has no brackets and must come back byte for byte;
 * the level is the last token; `default` means none; an unknown token is
 * reported rather than swallowed, because a swallowed token would let
 * `[loud]` persist and then run at the defaults with nobody the wiser.
 */
import { describe, expect, it } from "vitest";
import { EFFORT_LEVEL_ORDER } from "../catalog/curated-models.js";
import {
  CHAIN_ENTRY_HARNESSES,
  CHAIN_ENTRY_NATIVE_HARNESS,
  CHAIN_ENTRY_THINKING_LEVELS,
  chainEntryDedupeKey,
  formatChainEntry,
  isChainEntryHarness,
  isChainEntryThinkingLevel,
  parseChainEntry,
  splitTrailingThinkingLevel,
} from "./chain-entry.js";
import { HARNESS_IDS } from "./harnesses/types.js";

describe("splitTrailingThinkingLevel", () => {
  it("returns an entry with no brackets untouched", () => {
    for (const raw of ["anthropic/claude-opus-4-8", "openai/gpt-5.5@work", "ollama/llama3:8b", "bare-alias"]) {
      expect(splitTrailingThinkingLevel(raw)).toEqual({ ref: raw });
    }
  });

  it("splits the level off the end and keeps the account suffix on the ref", () => {
    expect(splitTrailingThinkingLevel("anthropic/claude-opus-4-8[high]")).toEqual({
      ref: "anthropic/claude-opus-4-8",
      thinking: "high",
    });
    expect(splitTrailingThinkingLevel("openai/gpt-5.5@work[off]")).toEqual({
      ref: "openai/gpt-5.5@work",
      thinking: "off",
    });
  });

  it("accepts every level in the vocabulary, case and whitespace insensitively", () => {
    for (const level of CHAIN_ENTRY_THINKING_LEVELS) {
      expect(splitTrailingThinkingLevel(`p/m[${level}]`)).toEqual({ ref: "p/m", thinking: level });
      expect(splitTrailingThinkingLevel(`  p/m [ ${level.toUpperCase()} ]  `)).toEqual({ ref: "p/m", thinking: level });
    }
  });

  it("treats [default] and empty brackets as no level", () => {
    expect(splitTrailingThinkingLevel("p/m[default]")).toEqual({ ref: "p/m" });
    expect(splitTrailingThinkingLevel("p/m[DEFAULT]")).toEqual({ ref: "p/m" });
    expect(splitTrailingThinkingLevel("p/m[]")).toEqual({ ref: "p/m" });
  });

  it("reports a token outside the vocabulary instead of swallowing it", () => {
    expect(splitTrailingThinkingLevel("p/m[loud]")).toEqual({ ref: "p/m", invalidThinking: "loud" });
    expect(splitTrailingThinkingLevel("p/m[on]")).toEqual({ ref: "p/m", invalidThinking: "on" });
  });

  it("only reads brackets at the very end", () => {
    // A level followed by anything is not a level suffix; the ref is returned
    // whole and the router's own parser decides what to make of it.
    expect(splitTrailingThinkingLevel("p/m[high]@work")).toEqual({ ref: "p/m[high]@work" });
    expect(splitTrailingThinkingLevel("p/m[high]x")).toEqual({ ref: "p/m[high]x" });
  });

  it("returns an empty ref for a level with nothing in front of it", () => {
    expect(splitTrailingThinkingLevel("[high]")).toEqual({ ref: "", thinking: "high" });
    expect(splitTrailingThinkingLevel("")).toEqual({ ref: "" });
  });
});

describe("formatChainEntry", () => {
  it("writes the bare ref for no level or default", () => {
    expect(formatChainEntry("p/m")).toBe("p/m");
    expect(formatChainEntry("p/m", null)).toBe("p/m");
    expect(formatChainEntry("p/m", "default")).toBe("p/m");
  });

  it("appends the level and never doubles an existing one", () => {
    expect(formatChainEntry("p/m", "high")).toBe("p/m[high]");
    expect(formatChainEntry("p/m[low]", "high")).toBe("p/m[high]");
    expect(formatChainEntry("p/m[low]")).toBe("p/m");
    expect(formatChainEntry("p/m@work[low]", "off")).toBe("p/m@work[off]");
  });

  it("round-trips through the parser", () => {
    for (const level of CHAIN_ENTRY_THINKING_LEVELS) {
      const written = formatChainEntry("anthropic/claude-opus-4-8@work", level);
      expect(splitTrailingThinkingLevel(written)).toEqual({ ref: "anthropic/claude-opus-4-8@work", thinking: level });
    }
  });
});

describe("the vocabulary", () => {
  it("is the catalogue's ordinals plus adaptive, and nothing of its own", () => {
    expect(CHAIN_ENTRY_THINKING_LEVELS).toEqual([...EFFORT_LEVEL_ORDER, "adaptive"]);
    expect(isChainEntryThinkingLevel("off")).toBe(true);
    expect(isChainEntryThinkingLevel("adaptive")).toBe(true);
    expect(isChainEntryThinkingLevel("default")).toBe(false);
    expect(isChainEntryThinkingLevel("on")).toBe(false);
  });

  it("derives the harness preference vocabulary from native arc plus canonical HARNESS_IDS", () => {
    expect(CHAIN_ENTRY_NATIVE_HARNESS).toBe("arc");
    expect(CHAIN_ENTRY_HARNESSES).toEqual(["arc", ...HARNESS_IDS]);
    expect(isChainEntryHarness("arc")).toBe(true);
    for (const id of HARNESS_IDS) {
      expect(isChainEntryHarness(id)).toBe(true);
    }
    expect(isChainEntryHarness("auto")).toBe(false);
    expect(isChainEntryHarness("bogus")).toBe(false);
  });
});

describe("harness preference grammar", () => {
  it("parses harness-only and level+harness entries in either order, case-insensitively", () => {
    expect(parseChainEntry).toBe(splitTrailingThinkingLevel);
    for (const harness of CHAIN_ENTRY_HARNESSES) {
      expect(splitTrailingThinkingLevel(`anthropic/claude-opus-4-8[harness=${harness}]`)).toEqual({
        ref: "anthropic/claude-opus-4-8",
        harness,
      });
      expect(splitTrailingThinkingLevel(`anthropic/claude-opus-4-8[high,harness=${harness}]`)).toEqual({
        ref: "anthropic/claude-opus-4-8",
        thinking: "high",
        harness,
      });
      expect(
        splitTrailingThinkingLevel(`  openai/gpt-5.5@work [ HARNESS = ${harness.toUpperCase()} , MEDIUM ]  `),
      ).toEqual({
        ref: "openai/gpt-5.5@work",
        thinking: "medium",
        harness,
      });
    }
    expect(
      splitTrailingThinkingLevel(
        "google-antigravity/gemini-3-pro@google-antigravity:via:cliproxy:a8[high,harness=antigravity]",
      ),
    ).toEqual({
      ref: "google-antigravity/gemini-3-pro@google-antigravity:via:cliproxy:a8",
      thinking: "high",
      harness: "antigravity",
    });
    expect(splitTrailingThinkingLevel("ollama/llama3:8b[low,harness=opencode]")).toEqual({
      ref: "ollama/llama3:8b",
      thinking: "low",
      harness: "opencode",
    });
  });

  it("treats [harness=auto] as absent (Auto) on input, including alongside a thinking level", () => {
    expect(splitTrailingThinkingLevel("p/m[harness=auto]")).toEqual({ ref: "p/m" });
    expect(splitTrailingThinkingLevel("p/m[HARNESS=AUTO]")).toEqual({ ref: "p/m" });
    expect(splitTrailingThinkingLevel("p/m[default,harness=auto]")).toEqual({ ref: "p/m" });
    expect(splitTrailingThinkingLevel("p/m[high,harness=auto]")).toEqual({ ref: "p/m", thinking: "high" });
    expect(splitTrailingThinkingLevel("p/m[harness=auto,high]")).toEqual({ ref: "p/m", thinking: "high" });
  });

  it("reports unknown, empty, duplicate, unknown-key, and double-bracket harness tokens fail-closed while keeping ref", () => {
    expect(splitTrailingThinkingLevel("p/m[harness=bogus]")).toEqual({
      ref: "p/m",
      invalidThinking: "harness=bogus",
      invalidHarness: "bogus",
    });
    expect(splitTrailingThinkingLevel("p/m[high,harness=bogus]")).toEqual({
      ref: "p/m",
      invalidThinking: "harness=bogus",
      invalidHarness: "bogus",
    });
    expect(splitTrailingThinkingLevel("p/m[harness=]")).toEqual({
      ref: "p/m",
      invalidThinking: "harness=",
      invalidHarness: "",
    });
    expect(splitTrailingThinkingLevel("p/m[harness=claude,harness=codex]")).toEqual({
      ref: "p/m",
      invalidThinking: "harness=claude,harness=codex",
      invalidHarness: "harness=claude,harness=codex",
    });
    expect(splitTrailingThinkingLevel("p/m[harness=auto,harness=claude]")).toEqual({
      ref: "p/m",
      invalidThinking: "harness=auto,harness=claude",
      invalidHarness: "harness=auto,harness=claude",
    });
    expect(splitTrailingThinkingLevel("p/m[foo=bar]")).toEqual({
      ref: "p/m",
      invalidThinking: "foo=bar",
      invalidHarness: "foo=bar",
    });
    expect(splitTrailingThinkingLevel("p/m[high,]")).toEqual({
      ref: "p/m",
      invalidThinking: "high,",
    });
    expect(splitTrailingThinkingLevel("p/m[high,low]")).toEqual({
      ref: "p/m",
      invalidThinking: "high,low",
    });
    expect(splitTrailingThinkingLevel("p/m[high][harness=claude]")).toEqual({
      ref: "p/m[high]",
      invalidThinking: "harness=claude",
      invalidHarness: "harness=claude",
    });
    expect(splitTrailingThinkingLevel("p/m[default][harness=claude]")).toEqual({
      ref: "p/m[default]",
      invalidThinking: "harness=claude",
      invalidHarness: "harness=claude",
    });
    expect(splitTrailingThinkingLevel("p/m[harness=claude][high]")).toEqual({
      ref: "p/m[harness=claude]",
      invalidThinking: "high",
      invalidHarness: "harness=claude",
    });
  });

  it("keeps non-attribute variant brackets in model names while rejecting split attribute brackets", () => {
    expect(splitTrailingThinkingLevel("provider/model[1m][high]")).toEqual({
      ref: "provider/model[1m]",
      thinking: "high",
    });
    expect(splitTrailingThinkingLevel("provider/model[1m][high,harness=claude]")).toEqual({
      ref: "provider/model[1m]",
      thinking: "high",
      harness: "claude",
    });
    expect(splitTrailingThinkingLevel("provider/model[1m][harness=claude]")).toEqual({
      ref: "provider/model[1m]",
      harness: "claude",
    });
    expect(splitTrailingThinkingLevel("provider/model[1m][harness=bogus]")).toEqual({
      ref: "provider/model[1m]",
      invalidThinking: "harness=bogus",
      invalidHarness: "bogus",
    });
    expect(formatChainEntry("provider/model[1m]", "high")).toBe("provider/model[1m][high]");
    expect(formatChainEntry("provider/model[1m][high]", "low")).toBe("provider/model[1m][low]");
    expect(formatChainEntry("provider/model[1m]", "high", "claude")).toBe("provider/model[1m][high,harness=claude]");
    expect(formatChainEntry("provider/model[1m][high,harness=claude]", "low")).toBe(
      "provider/model[1m][low,harness=claude]",
    );
  });

  it("formats canonical order level-then-harness, omits auto/default, preserves ref harness when 3rd arg omitted, and refuses bad harness", () => {
    expect(formatChainEntry("p/m", null, "claude")).toBe("p/m[harness=claude]");
    expect(formatChainEntry("p/m", "high", "arc")).toBe("p/m[high,harness=arc]");
    expect(formatChainEntry("p/m", "default", "auto")).toBe("p/m");
    expect(formatChainEntry("p/m", "high", "auto")).toBe("p/m[high]");
    expect(formatChainEntry("p/m[harness=claude,high]", "medium", "codex")).toBe("p/m[medium,harness=codex]");
    // Omitting the 3rd arg keeps the ref's own harness instead of silently dropping it.
    expect(formatChainEntry("p/m[low,harness=claude]", "high")).toBe("p/m[high,harness=claude]");
    expect(formatChainEntry("p/m[low,harness=claude]")).toBe("p/m[harness=claude]");
    // Passing null or "auto" explicitly clears the harness back to Auto.
    expect(formatChainEntry("p/m[high,harness=claude]", "high", null)).toBe("p/m[high]");
    expect(formatChainEntry("p/m[high,harness=claude]", "high", "auto")).toBe("p/m[high]");
    expect(formatChainEntry("p/m[harness=claude]", null, null)).toBe("p/m");
    // Fail closed if an unknown or empty harness reaches the writer.
    expect(() => formatChainEntry("p/m", "high", "bogus" as never)).toThrow(RangeError);
    expect(() => formatChainEntry("p/m", "high", "" as never)).toThrow(RangeError);
  });

  it("round-trips every valid harness and level combination through the parser and formatter", () => {
    for (const harness of CHAIN_ENTRY_HARNESSES) {
      const harnessOnly = formatChainEntry("anthropic/claude-opus-4-8@work", null, harness);
      expect(splitTrailingThinkingLevel(harnessOnly)).toEqual({
        ref: "anthropic/claude-opus-4-8@work",
        harness,
      });
      for (const level of CHAIN_ENTRY_THINKING_LEVELS) {
        const both = formatChainEntry("anthropic/claude-opus-4-8@work", level, harness);
        expect(splitTrailingThinkingLevel(both)).toEqual({
          ref: "anthropic/claude-opus-4-8@work",
          thinking: level,
          harness,
        });
      }
    }
  });

  it("distinguishes different harnesses in dedupe keys while collapsing equivalent spellings", () => {
    expect(chainEntryDedupeKey("anthropic/claude-opus-4-8[high,harness=claude]")).not.toBe(
      chainEntryDedupeKey("anthropic/claude-opus-4-8[high,harness=arc]"),
    );
    expect(chainEntryDedupeKey("anthropic/claude-opus-4-8[harness=claude]")).not.toBe(
      chainEntryDedupeKey("anthropic/claude-opus-4-8"),
    );
    expect(chainEntryDedupeKey("anthropic/claude-opus-4-8[high,harness=claude]")).toBe(
      chainEntryDedupeKey("anthropic/claude-opus-4-8[ HARNESS=CLAUDE , LOW ]"),
    );
    expect(chainEntryDedupeKey("anthropic/claude-opus-4-8[harness=auto]")).toBe(
      chainEntryDedupeKey("anthropic/claude-opus-4-8"),
    );
  });
});
