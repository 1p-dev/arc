import { describe, expect, it } from "vitest";
import type { ChoiceAnswer } from "../../canon/judgement-contract.js";
import type { EffortSpec } from "../../catalog/curated-models.js";
import { AUTO_EFFORT_LOWER_MIN, AUTO_EFFORT_TOP_MIN, autoEffort } from "./effort.js";

/**
 * Auto's effort starts from routing's level for the model and only moves it:
 * down for a clearly basic request, up for a complex one, kept otherwise.
 */

const ladder: EffortSpec = { levels: ["low", "medium", "high", "max"], native: "medium", default: "medium" };

function answer(probabilities: Record<string, number>): ChoiceAnswer {
  const choice = Object.entries(probabilities).toSorted((a, b) => b[1] - a[1])[0][0];
  return { type: "choice", choice, probabilities, confidence: 0.8 };
}

describe("autoEffort", () => {
  it("keeps routing's level for ordinary work", () => {
    expect(autoEffort({ baseline: "high", answer: answer({ medium: 0.7, high: 0.3 }), spec: ladder })).toEqual({
      level: "high",
      baseline: "high",
      change: "kept",
    });
  });

  it("lowers it for a request that is clearly basic", () => {
    expect(autoEffort({ baseline: "high", answer: answer({ low: 0.9, medium: 0.1 }), spec: ladder })).toEqual({
      level: "low",
      baseline: "high",
      change: "lowered",
    });
  });

  it("keeps it for a request only probably basic", () => {
    const unsure = answer({ low: AUTO_EFFORT_LOWER_MIN - 0.05, medium: 1 - (AUTO_EFFORT_LOWER_MIN - 0.05) });
    expect(autoEffort({ baseline: "high", answer: unsure, spec: ladder })?.change).toBe("kept");
  });

  it("raises it for complex work, and never lowers it for complex work", () => {
    expect(autoEffort({ baseline: "medium", answer: answer({ high: 0.8, max: 0.2 }), spec: ladder })).toEqual({
      level: "high",
      baseline: "medium",
      change: "raised",
    });
    expect(autoEffort({ baseline: "max", answer: answer({ high: 0.9, max: 0.1 }), spec: ladder })?.level).toBe("max");
  });

  it("never raises a basic request: a level already below low stays", () => {
    const offLadder: EffortSpec = { levels: ["off", "low", "high"], native: "low", default: "low" };
    expect(autoEffort({ baseline: "off", answer: answer({ low: 1 }), spec: offLadder })?.level).toBe("off");
  });

  it("moves along the model's own ladder", () => {
    const twoLevels: EffortSpec = { levels: ["medium", "max"], native: "medium", default: "medium" };
    expect(autoEffort({ baseline: "medium", answer: answer({ high: 1 }), spec: twoLevels })?.change).not.toBe(
      "lowered",
    );
  });

  it("sets nothing for a model with one level, or with no answer", () => {
    const fixed: EffortSpec = { levels: ["medium"], native: "medium", default: "medium" };
    expect(autoEffort({ baseline: "medium", answer: answer({ high: 1 }), spec: fixed })).toBeUndefined();
    expect(autoEffort({ baseline: "medium", answer: undefined, spec: ladder })).toBeUndefined();
  });

  describe("the top level of a ladder with more than four rungs (D-1207)", () => {
    const five: EffortSpec = {
      levels: ["low", "medium", "high", "xhigh", "max", "adaptive"],
      native: "high",
      default: "high",
    };
    const unsureMax = answer({ max: AUTO_EFFORT_TOP_MIN - 0.05, high: 1 - (AUTO_EFFORT_TOP_MIN - 0.05) });

    it("raises to high, not max, when the decision model is not sure", () => {
      expect(autoEffort({ baseline: "medium", answer: unsureMax, spec: five })).toEqual({
        level: "high",
        baseline: "medium",
        change: "raised",
        heldBack: { top: "max", p: AUTO_EFFORT_TOP_MIN - 0.05 },
      });
    });

    it("keeps routing's high, saying max was held back", () => {
      expect(autoEffort({ baseline: "high", answer: unsureMax, spec: five })).toEqual({
        level: "high",
        baseline: "high",
        change: "kept",
        heldBack: { top: "max", p: AUTO_EFFORT_TOP_MIN - 0.05 },
      });
    });

    it("raises to max when it is sure", () => {
      const sure = answer({ max: AUTO_EFFORT_TOP_MIN, high: 1 - AUTO_EFFORT_TOP_MIN });
      expect(autoEffort({ baseline: "high", answer: sure, spec: five })).toEqual({
        level: "max",
        baseline: "high",
        change: "raised",
      });
    });

    it("never lowers a top level routing or the operator set", () => {
      expect(autoEffort({ baseline: "max", answer: unsureMax, spec: five })).toEqual({
        level: "max",
        baseline: "max",
        change: "kept",
      });
    });

    it("guards the top rung whatever it is called", () => {
      const toXhigh: EffortSpec = {
        levels: ["minimal", "low", "medium", "high", "xhigh"],
        native: "medium",
        default: "medium",
      };
      expect(autoEffort({ baseline: "medium", answer: unsureMax, spec: toXhigh })).toMatchObject({
        level: "high",
        heldBack: { top: "xhigh" },
      });
    });

    it("leaves a ladder of four rungs as it was: max on a plain max answer", () => {
      expect(autoEffort({ baseline: "high", answer: unsureMax, spec: ladder })).toEqual({
        level: "max",
        baseline: "high",
        change: "raised",
      });
      // off and adaptive are not rungs: this ladder has four.
      const withOff: EffortSpec = {
        levels: ["off", "low", "medium", "high", "max", "adaptive"],
        native: "medium",
        default: "medium",
      };
      expect(autoEffort({ baseline: "high", answer: unsureMax, spec: withOff })?.level).toBe("max");
    });
  });
});
