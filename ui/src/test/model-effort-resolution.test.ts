import { describe, expect, it } from "vitest";
import {
  chatEffortFor,
  effortKeptOnSwitch,
  effortOnSwitch,
  effortName,
  effortShape,
  topEffortLevel,
  triggerEffortText,
} from "@/lib/effort";
import type { ModelEffortSpec } from "@/monitors/hooks";

/**
 * The composer picker's effort rules (private-repo/1p/plans/ui-shell/ B53, B55): the four
 * shapes read off the catalogue row, the trigger's words for each, the level a
 * chat shows on a model, and what a model switch keeps.
 */
const spec = (levels: string[], def: string, extra: Partial<ModelEffortSpec> = {}): ModelEffortSpec => ({
  levels,
  native: def,
  default: def,
  ...extra,
});

const BAR = spec(["low", "medium", "high", "xhigh", "max"], "high");
const BAR_WITH_OFF = spec(["off", "low", "medium", "high"], "medium");
const BAR_ADAPTIVE = spec(["low", "medium", "high", "xhigh", "max", "adaptive"], "high");
const TWO_WITHOUT_OFF = spec(["high", "max"], "max");
const SWITCH = spec(["off", "high"], "high");
const SWITCH_ADAPTIVE = spec(["off", "adaptive"], "adaptive");
const FIXED = spec(["adaptive"], "adaptive", { note: "Always thinks." });
const NONE = spec(["off"], "off");

describe("the four effort shapes (B55)", () => {
  it("reads each shape off the levels", () => {
    expect(effortShape(NONE)).toBe("none");
    expect(effortShape(spec([], "off"))).toBe("none");
    expect(effortShape(FIXED)).toBe("fixed");
    expect(effortShape(spec(["high"], "high"))).toBe("fixed");
    expect(effortShape(SWITCH)).toBe("switch");
    expect(effortShape(SWITCH_ADAPTIVE)).toBe("switch");
    expect(effortShape(BAR)).toBe("bar");
    expect(effortShape(BAR_WITH_OFF)).toBe("bar");
    expect(effortShape(BAR_ADAPTIVE)).toBe("bar");
    // B55 leaves two levels without off open; they are a two-stop bar.
    expect(effortShape(TWO_WITHOUT_OFF)).toBe("bar");
    // An uncurated row has no spec: no control either.
    expect(effortShape(undefined)).toBe("unknown");
  });

  it("names levels the way the mock does", () => {
    expect(effortName("adaptive")).toBe("Auto");
    expect(effortName("xhigh")).toBe("Extra");
    expect(effortName("medium")).toBe("Medium");
    expect(effortName("off")).toBe("Off");
  });

  it("takes the top effort past adaptive and off", () => {
    expect(topEffortLevel(BAR_ADAPTIVE)).toBe("max");
    expect(topEffortLevel(SWITCH)).toBe("high");
    expect(topEffortLevel(SWITCH_ADAPTIVE)).toBe("adaptive");
    expect(topEffortLevel(FIXED)).toBe("adaptive");
    expect(topEffortLevel(NONE)).toBeNull();
    expect(topEffortLevel(undefined)).toBeNull();
  });
});

describe("the trigger's effort words in every shape", () => {
  it("shows nothing for a model without levels, so the trigger is the name alone", () => {
    expect(triggerEffortText(NONE, null)).toBeNull();
    expect(triggerEffortText(undefined, "high")).toBeNull();
  });

  it("shows the one level of a fixed model", () => {
    expect(triggerEffortText(FIXED, "adaptive")).toBe("Auto");
    expect(triggerEffortText(spec(["high"], "high"), null)).toBe("High");
  });

  it("says Thinking off or the on level for the switch", () => {
    expect(triggerEffortText(SWITCH_ADAPTIVE, "off")).toBe("Thinking off");
    expect(triggerEffortText(SWITCH_ADAPTIVE, "adaptive")).toBe("Auto");
    expect(triggerEffortText(SWITCH, "high")).toBe("High");
  });

  it("shows the chosen level on a bar", () => {
    expect(triggerEffortText(BAR, "xhigh")).toBe("Extra");
    expect(triggerEffortText(BAR_WITH_OFF, "off")).toBe("Off");
  });
});

describe("the level a chat shows on a model", () => {
  it("is the gateway's resolved level, snapped, while it describes this model (#721)", () => {
    expect(
      chatEffortFor({ spec: BAR, activeEffort: "high", activeEffortIsOverride: false, effortDescribesModel: true, configuredEffort: "low" }),
    ).toBe("high");
    // Snapped onto what this model can express.
    expect(
      chatEffortFor({ spec: spec(["low", "medium", "high"], "medium"), activeEffort: "max", activeEffortIsOverride: false, effortDescribesModel: true }),
    ).toBe("high");
  });

  it("keeps a level the chat chose across a switch when the new model has it", () => {
    expect(
      chatEffortFor({ spec: BAR, activeEffort: "max", activeEffortIsOverride: true, effortDescribesModel: false, configuredEffort: "medium" }),
    ).toBe("max");
  });

  it("lands on the new model's own level otherwise: the route's, then its configured default, then the catalogue's", () => {
    // Chosen, but the new model cannot express it.
    expect(
      chatEffortFor({ spec: SWITCH, activeEffort: "max", activeEffortIsOverride: true, effortDescribesModel: false }),
    ).toBe("high");
    // Inherited: follows each model's own default.
    expect(
      chatEffortFor({ spec: BAR, activeEffort: "max", activeEffortIsOverride: false, effortDescribesModel: false, configuredEffort: "medium" }),
    ).toBe("medium");
    expect(
      chatEffortFor({ spec: BAR, activeEffort: null, activeEffortIsOverride: null, effortDescribesModel: true, routeLevel: "xhigh", configuredEffort: "medium" }),
    ).toBe("xhigh");
    expect(
      chatEffortFor({ spec: BAR, activeEffort: null, activeEffortIsOverride: null, effortDescribesModel: true }),
    ).toBe("high");
  });

  it("is the one level of a fixed model and nothing for a model without levels", () => {
    expect(chatEffortFor({ spec: FIXED, activeEffort: "low", activeEffortIsOverride: true, effortDescribesModel: true })).toBe("adaptive");
    expect(chatEffortFor({ spec: NONE, activeEffort: "low", activeEffortIsOverride: true, effortDescribesModel: true })).toBeNull();
  });
});

describe("what a model switch keeps (B53)", () => {
  it("keeps a chosen level the new model has", () => {
    expect(effortKeptOnSwitch("high", true, BAR)).toBe("high");
    expect(effortKeptOnSwitch("off", true, SWITCH)).toBe("off");
  });

  it("keeps nothing when the new model lacks the level, has no control, or the level was inherited", () => {
    expect(effortKeptOnSwitch("xhigh", true, SWITCH)).toBeNull();
    expect(effortKeptOnSwitch("adaptive", true, FIXED)).toBeNull();
    expect(effortKeptOnSwitch("high", true, NONE)).toBeNull();
    expect(effortKeptOnSwitch("high", false, BAR)).toBeNull();
    expect(effortKeptOnSwitch("high", null, BAR)).toBeNull();
    expect(effortKeptOnSwitch(null, true, BAR)).toBeNull();
  });

  it("says what the switch request does with a chosen level: send it, take it off, or leave it", () => {
    expect(effortOnSwitch("high", true, BAR)).toBe("high");
    // The new model lacks it, or the chat chose none: take any waiting level off.
    expect(effortOnSwitch("xhigh", true, SWITCH)).toBeNull();
    expect(effortOnSwitch("high", false, BAR)).toBeNull();
    // Unknown levels: leave the request as it is.
    expect(effortOnSwitch("high", true, undefined)).toBeUndefined();
  });
});
