import { describe, expect, it } from "vitest";
import type { EffortSpec } from "./catalogue-format.js";
import { hasRouterEffortLimits, limitEffortSpecForRouterId, pinEffortSpec } from "./effort-ladder.js";

// Router plan v2, B-4: a router id that pins its effort in the id itself (CLIProxyAPI's `model(level)`) runs at that
// level alone, so it offers one fixed level (the picker's `fixed` shape, ui/src/lib/effort.ts).

const OPUS: EffortSpec = {
  levels: ["off", "low", "medium", "high", "xhigh", "max", "adaptive"],
  native: "adaptive",
  default: "high",
  adaptive: true,
};

describe("a router id's pinned level", () => {
  it("holds the ladder to that one level, as its native and default", () => {
    expect(pinEffortSpec(OPUS, "high")).toEqual({ levels: ["high"], native: "high", default: "high" });
  });

  it("snaps a level the model lacks onto its ladder, as the router clamps it", () => {
    const gemini: EffortSpec = { levels: ["low", "medium", "high"], native: "high", default: "medium" };
    expect(pinEffortSpec(gemini, "max").levels).toEqual(["high"]);
  });

  it("wins over a ceiling and Off, and is read only when it is a level", () => {
    expect(
      limitEffortSpecForRouterId(OPUS, { pinnedEffort: "medium", effortCeiling: "high", effortWithoutOff: true })
        .levels,
    ).toEqual(["medium"]);
    expect(limitEffortSpecForRouterId(OPUS, { pinnedEffort: "turbo" })).toBe(OPUS);
    expect(hasRouterEffortLimits({ pinnedEffort: "turbo" })).toBe(false);
    expect(hasRouterEffortLimits({ pinnedEffort: "low" })).toBe(true);
  });

  it("leaves a ceiling-only id cut as before", () => {
    expect(limitEffortSpecForRouterId(OPUS, { effortCeiling: "high" }).levels).toEqual([
      "off",
      "low",
      "medium",
      "high",
    ]);
    expect(limitEffortSpecForRouterId(OPUS, undefined)).toBe(OPUS);
  });
});
