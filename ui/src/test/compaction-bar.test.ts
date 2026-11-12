import { describe, expect, it } from "vitest";
import {
  compactionBarState,
  compactionBarTitle,
  compactionBarTooltip,
  compactionSavingsLabel,
} from "@/lib/compaction-bar";
import { COMPACTION_STATUS_STATES } from "@/lib/compaction-episode";

/**
 * What the compaction card says, below React: the presentation each lifecycle
 * state shows, the words, and the saved-token figure. The ribbon's motion is
 * CSS and is pinned beside the card (compaction-episode-card.test.tsx).
 */

describe("phase to state", () => {
  it("maps every lifecycle state to one of the card's three states", () => {
    expect(compactionBarState("requested")).toBe("requested");
    expect(compactionBarState("running")).toBe("working");
    for (const state of ["completed", "cancelled", "failed", "skipped"] as const) {
      expect(compactionBarState(state)).toBe("result");
    }
    // Every state the transcript can carry has an answer; a new one must be placed.
    for (const state of COMPACTION_STATUS_STATES) expect(compactionBarState(state)).toBeTruthy();
  });

  it("has a title for every state and the design's words for the three main ones", () => {
    expect(compactionBarTitle({ state: "requested" })).toBe("Compaction requested");
    expect(compactionBarTitle({ state: "running" })).toBe("Compacting. Please wait.");
    expect(compactionBarTitle({ state: "completed" })).toBe("Context compacted");
    expect(compactionBarTitle({ state: "cancelled" })).toBe("Compaction stopped");
    expect(compactionBarTitle({ state: "failed" })).toBe("Compaction failed");
    expect(compactionBarTitle({ state: "skipped" })).toBe("Compaction was not needed");
  });

  it("shows the real saved-token figure, and only for a completed compaction", () => {
    const reduction = { sourcePrefixTokens: 394_423, replacementTokens: 6_573, savingsTokens: 387_850 };
    expect(compactionSavingsLabel({ state: "completed", completion: { reduction } })).toBe(
      "~387.9k tokens saved",
    );
    expect(compactionSavingsLabel({ state: "completed", completion: {} })).toBeUndefined();
    expect(compactionSavingsLabel({ state: "completed" })).toBeUndefined();
    // A failed compaction saved nothing, whatever its entry happens to carry.
    expect(compactionSavingsLabel({ state: "failed", completion: { reduction } })).toBeUndefined();
  });
});

describe("the result pill's tooltip", () => {
  it("quotes the exact figure for a completed compaction and says nothing for any other state", () => {
    const reduction = { sourcePrefixTokens: 394_423, replacementTokens: 6_573, savingsTokens: 387_850 };
    expect(compactionBarTooltip({ state: "completed", completion: { reduction } })).toContain("387,850");
    expect(compactionBarTooltip({ state: "completed" })).toBe("Conversation history was compacted here");
    expect(compactionBarTooltip({ state: "running", completion: { reduction } })).toBeUndefined();
  });
});
