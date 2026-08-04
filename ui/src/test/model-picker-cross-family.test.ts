import { describe, expect, it } from "vitest";
import { getModelFitStatus } from "@/components/ModelPickerModal";

// Anthropic changed tokeniser at Opus 4.7, so the same thread measures roughly
// 44% larger on the newer side. A size comparison across that boundary is
// meaningless, and the picker must say so rather than blocking a model that
// would hold the conversation comfortably.

const HAIKU_4_5 = { contextWindow: 200_000, tokenizerFamily: "anthropic-pre-4.7" };
const SONNET_4_6 = { contextWindow: 200_000, tokenizerFamily: "anthropic-pre-4.7" };
const SONNET_5 = { contextWindow: 1_000_000, tokenizerFamily: "anthropic-4.7+" };

describe("getModelFitStatus across tokeniser families", () => {
  it("reports cross-family instead of too-small when the boundary is crossed", () => {
    // The live incident, as the picker sees it: a thread sized on Sonnet 5
    // looks far too big for Haiku's window, but Haiku counts it much smaller.
    expect(getModelFitStatus(HAIKU_4_5, 288_090, 1_000_000, "anthropic-4.7+")).toBe("cross-family");
  });

  it("reports cross-family in the other direction too", () => {
    expect(getModelFitStatus(SONNET_5, 190_000, 200_000, "anthropic-pre-4.7")).toBe("cross-family");
  });

  it("keeps the numeric verdict within one family", () => {
    // Leniency is scoped to the boundary, not to every downsize.
    expect(getModelFitStatus(HAIKU_4_5, 40_000, 200_000, "anthropic-pre-4.7")).toBe("fits");
    expect(getModelFitStatus(SONNET_4_6, 199_000, 1_000_000, "anthropic-pre-4.7")).toBe("too-small");
  });

  it("falls back to the numeric verdict when either family is unknown", () => {
    // Uncurated rows carry no family. Absent evidence must not manufacture a
    // cross-family warning on every row.
    expect(getModelFitStatus({ contextWindow: 128_000 }, 180_000, 200_000, "anthropic-4.7+")).toBe(
      "too-small",
    );
    const SMALL_PRE_47 = { contextWindow: 128_000, tokenizerFamily: "anthropic-pre-4.7" };
    expect(getModelFitStatus(SMALL_PRE_47, 180_000, 200_000, undefined)).toBe("too-small");
  });

  it("still short-circuits on a fresh thread", () => {
    // Nothing measured yet, so there is nothing to warn about.
    expect(getModelFitStatus(HAIKU_4_5, 0, 1_000_000, "anthropic-4.7+")).toBe("fits");
    expect(getModelFitStatus(HAIKU_4_5, undefined, 1_000_000, "anthropic-4.7+")).toBe("fits");
  });

  it("does not treat a same-family switch as cross-family", () => {
    expect(getModelFitStatus(SONNET_5, 288_090, 1_000_000, "anthropic-4.7+")).not.toBe(
      "cross-family",
    );
  });
});
