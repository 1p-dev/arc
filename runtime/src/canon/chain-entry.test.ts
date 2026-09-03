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
  CHAIN_ENTRY_THINKING_LEVELS,
  formatChainEntry,
  isChainEntryThinkingLevel,
  splitTrailingThinkingLevel,
} from "./chain-entry.js";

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
});
