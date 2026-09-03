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

  // The exhaustive table {971} asked for before v0.3.186: for every rung, it
  // decides when it is the highest one present, and it loses to EVERY rung
  // above it, one pair at a time. The progressive-delete walk above proves the
  // descent; this proves the other direction, which is the one a reordering
  // bug shows up in (a rung quietly moved above its neighbours still passes a
  // descent-only test as long as the order is internally consistent).
  describe("each rung decides only when everything above it is absent", () => {
    for (const [index, row] of ORDER.entries()) {
      const above = ORDER.slice(0, index);

      it(`${row.source} wins with nothing above it`, () => {
        const inputs: Partial<ThinkingPrecedenceInputs> = { catalogue: FULL.catalogue };
        // Everything BELOW is present too, so winning is about rank, not about
        // being the only value in the bag.
        for (const lower of ORDER.slice(index)) {
          inputs[lower.input] = FULL[lower.input];
        }
        expect(resolveThinkingPrecedence(inputs as ThinkingPrecedenceInputs)).toEqual({
          level: FULL[row.input],
          source: row.source,
        });
      });

      for (const higher of above) {
        it(`${row.source} loses to ${higher.source}`, () => {
          const inputs: Partial<ThinkingPrecedenceInputs> = {
            catalogue: FULL.catalogue,
            [row.input]: FULL[row.input],
            [higher.input]: FULL[higher.input],
          };
          expect(resolveThinkingPrecedence(inputs as ThinkingPrecedenceInputs)).toEqual({
            level: FULL[higher.input],
            source: higher.source,
          });
        });
      }
    }
  });

  it("treats off as a level, not as an empty slot", () => {
    expect(resolveThinkingPrecedence({ entry: "off", agentDefault: "high", catalogue: "high" })).toEqual({
      level: "off",
      source: "entry",
    });
  });
});
