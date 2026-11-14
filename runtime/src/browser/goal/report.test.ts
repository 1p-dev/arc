import { describe, expect, it } from "vitest";
import type { GoalOutcome } from "./loop.js";
import { goalReportLines } from "./report.js";

const OUTCOME: GoalOutcome = {
  stop: "done",
  steps: ['clicked button "Next", page changed', "stopped: done"],
  rounds: 2,
  calls: 3,
  actions: 1,
  pageChanges: 1,
  ms: 1432,
  url: "https://shop.example/",
  partial: false,
  recoveries: 0,
  askMs: [297, 248, 196],
};

describe("what the goal result says about speed", () => {
  it("gives the whole call and each decision-model answer", () => {
    expect(goalReportLines(OUTCOME)).toContain(
      "Took 1.4 s in all; the decision model answered in: 297 ms, 248 ms, 196 ms.",
    );
  });
});
