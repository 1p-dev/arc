import { describe, expect, it } from "vitest";
import type { EffortSpec } from "./catalogue-format.js";
import { capEffortSpec } from "./effort-ladder.js";

const ADAPTIVE_CLAUDE: EffortSpec = {
  levels: ["low", "medium", "high", "xhigh", "max", "adaptive"],
  native: "adaptive",
  default: "xhigh",
  adaptive: true,
};

describe("capEffortSpec", () => {
  it("drops the levels above the ceiling and the self-calibrated mode, snapping default and native", () => {
    const capped = capEffortSpec(ADAPTIVE_CLAUDE, "high");
    expect(capped.levels).toEqual(["low", "medium", "high"]);
    expect(capped.default).toBe("high");
    expect(capped.native).toBe("high");
    expect(capped.adaptive).toBeUndefined();
    // The input is never changed.
    expect(ADAPTIVE_CLAUDE.levels).toHaveLength(6);
  });

  it("keeps off below a ceiling, and never adds a level the row lacks", () => {
    const gemini: EffortSpec = { levels: ["off", "low", "medium", "high"], native: "high", default: "medium" };
    expect(capEffortSpec(gemini, "xhigh")).toBe(gemini);
    expect(capEffortSpec(gemini, "medium").levels).toEqual(["off", "low", "medium"]);
    expect(capEffortSpec(gemini, "medium").native).toBe("medium");
  });

  it("drops off for a channel that cannot switch thinking off, with or without a ceiling", () => {
    const flash: EffortSpec = {
      levels: ["off", "minimal", "low", "medium", "high", "adaptive"],
      native: "adaptive",
      default: "off",
      adaptive: true,
    };
    const noOff = capEffortSpec(flash, undefined, { withoutOff: true });
    expect(noOff.levels).toEqual(["minimal", "low", "medium", "high", "adaptive"]);
    expect(noOff.default).toBe("minimal");
    expect(noOff.adaptive).toBe(true);
    expect(capEffortSpec(flash, "high", { withoutOff: true }).levels).toEqual(["minimal", "low", "medium", "high"]);
    const offOnly: EffortSpec = { levels: ["off"], native: "off", default: "off" };
    expect(capEffortSpec(offOnly, undefined, { withoutOff: true })).toBe(offOnly);
  });

  it("returns the spec unchanged for a ceiling that is not a rung or would leave none", () => {
    expect(capEffortSpec(ADAPTIVE_CLAUDE, "off")).toBe(ADAPTIVE_CLAUDE);
    expect(capEffortSpec(ADAPTIVE_CLAUDE, "adaptive")).toBe(ADAPTIVE_CLAUDE);
    expect(capEffortSpec(ADAPTIVE_CLAUDE, "minimal")).toBe(ADAPTIVE_CLAUDE);
  });
});
