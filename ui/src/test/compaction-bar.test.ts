import { describe, expect, it } from "vitest";
import {
  COMPACTION_CARD_STAGES,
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
    expect(compactionBarTitle({ state: "running" })).toBe("Compacting");
    expect(compactionBarTitle({ state: "completed" })).toBe("Context compacted");
    expect(compactionBarTitle({ state: "cancelled" })).toBe("Compaction stopped");
    expect(compactionBarTitle({ state: "failed" })).toBe("Compaction failed");
    expect(compactionBarTitle({ state: "skipped" })).toBe("Compaction not needed");
  });

  it("labels the card's stages briefly, each with a label of its own, and leaves the result to the pill", () => {
    // Every state but the completed one is drawn as a chip on the row; a new state must be placed here.
    expect([...COMPACTION_CARD_STAGES].sort()).toEqual(
      COMPACTION_STATUS_STATES.filter((state) => state !== "completed").sort(),
    );
    const labels = COMPACTION_CARD_STAGES.map((stage) => compactionBarTitle({ state: stage }));
    expect(new Set(labels).size, "two stages share a label").toBe(labels.length);
    // Short: the chip is padded evenly and sits over the bar, so a long label would hide it.
    for (const label of labels) expect(label.length, label).toBeLessThanOrEqual(22);
    expect(labels.join(" ")).not.toMatch(/please wait/i);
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
