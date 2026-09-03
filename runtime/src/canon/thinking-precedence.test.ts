/**
 * The precedence table from planning/models/routing-thinking-level.md,
 * section 3, one row per tier. Each row fills every slot below the one under
 * test with a different level, so a wrong order fails on the value and names
 * the tier that won.
 */
import { describe, expect, it } from "vitest";
import {
  resolveThinkingPrecedence,
  THINKING_SOURCES,
  type ThinkingPrecedenceInputs,
  type ThinkingSource,
} from "./thinking-precedence.js";

/** Every slot filled, each with a level that names its own tier. */
const FULL: Required<ThinkingPrecedenceInputs> = {
  once: "max",
  explicit: "xhigh",
  telephony: "off",
  session: "high",
  entry: "medium",
  agentDefault: "low",
  modelDefault: "minimal",
  globalDefault: "adaptive",
  catalogue: "high",
};

const ORDER: Array<{ source: ThinkingSource; input: keyof ThinkingPrecedenceInputs }> = [
  { source: "once", input: "once" },
  { source: "explicit", input: "explicit" },
  { source: "telephony", input: "telephony" },
  { source: "session", input: "session" },
  { source: "entry", input: "entry" },
  { source: "agent-default", input: "agentDefault" },
  { source: "model-default", input: "modelDefault" },
  { source: "global-default", input: "globalDefault" },
  { source: "catalogue", input: "catalogue" },
];

describe("resolveThinkingPrecedence", () => {
  it("consults the sources in the ruled order", () => {
    expect(THINKING_SOURCES).toEqual(ORDER.map((row) => row.source));
  });

  it("lets each tier win over everything below it", () => {
    const inputs: Partial<ThinkingPrecedenceInputs> = { ...FULL };
    for (const row of ORDER) {
      const result = resolveThinkingPrecedence(inputs as ThinkingPrecedenceInputs);
      expect(result).toEqual({ level: FULL[row.input], source: row.source });
      delete inputs[row.input];
    }
  });

  it("falls through an empty slot to the next one", () => {
    // A session with no level of its own: the entry decides.
    expect(resolveThinkingPrecedence({ entry: "medium", modelDefault: "high", catalogue: "high" })).toEqual({
      level: "medium",
      source: "entry",
    });
    // A model absent from every chain, on an instance with no Effort-tab
    // settings: the catalogue decides.
    expect(resolveThinkingPrecedence({ catalogue: "low" })).toEqual({ level: "low", source: "catalogue" });
  });

  it("keeps the chat's own level above the entry (R3) and telephony above the chat (O1)", () => {
    expect(resolveThinkingPrecedence({ session: "high", entry: "low", catalogue: "high" })).toEqual({
      level: "high",
      source: "session",
    });
    expect(resolveThinkingPrecedence({ telephony: "off", session: "high", entry: "low", catalogue: "high" })).toEqual({
      level: "off",
      source: "telephony",
    });
  });

  it("puts the per-agent default below the entry and above the per-model default (O2)", () => {
    expect(resolveThinkingPrecedence({ agentDefault: "low", modelDefault: "high", catalogue: "high" })).toEqual({
      level: "low",
      source: "agent-default",
    });
    expect(resolveThinkingPrecedence({ entry: "medium", agentDefault: "low", catalogue: "high" })).toEqual({
      level: "medium",
      source: "entry",
    });
  });

  it("treats off as a level, not as an empty slot", () => {
    expect(resolveThinkingPrecedence({ entry: "off", agentDefault: "high", catalogue: "high" })).toEqual({
      level: "off",
      source: "entry",
    });
  });
});
