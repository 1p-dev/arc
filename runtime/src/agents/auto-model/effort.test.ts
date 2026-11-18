import { describe, expect, it } from "vitest";
import type { ChoiceAnswer } from "../../canon/judgement-contract.js";
import type { EffortSpec } from "../../catalog/curated-models.js";
import { AUTO_EFFORT_LOWER_MIN, autoEffort } from "./effort.js";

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

  it("never runs below a floor, raising a basic answer to it", () => {
    expect(autoEffort({ baseline: "low", answer: answer({ low: 1 }), spec: ladder, floor: "medium" })).toEqual({
      level: "medium",
      baseline: "low",
      change: "raised",
    });
    expect(autoEffort({ baseline: "high", answer: answer({ low: 1 }), spec: ladder, floor: "medium" })).toEqual({
      level: "medium",
      baseline: "high",
      change: "lowered",
    });
    expect(autoEffort({ baseline: "medium", answer: answer({ medium: 1 }), spec: ladder, floor: "high" })?.level).toBe(
      "high",
    );
    expect(autoEffort({ baseline: "medium", answer: answer({ max: 1 }), spec: ladder, floor: "high" })?.level).toBe(
      "max",
    );
  });

  it("applies a floor even with no effort answer", () => {
    expect(autoEffort({ baseline: "low", answer: undefined, spec: ladder, floor: "high" })?.level).toBe("high");
  });
});
