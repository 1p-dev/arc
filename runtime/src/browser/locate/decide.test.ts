/**
 * Whether a locate acts, and what the agent reads back. A wrong click is
 * recoverable (operator, 2026-11-02), so the bar is the benchmark's, and below
 * it nothing is sent and the agent gets the closest elements to choose from.
 */
import { describe, expect, it } from "vitest";
import type { LocateCandidate } from "./candidates.js";
import { actedLine, decideStep, LOCATE_ACT_THRESHOLD, stoppedLine } from "./decide.js";

function candidate(order: number, label: string, role = "button"): LocateCandidate {
  return { ref: `e${order}`, role, label, near: "", section: "", after: "", order };
}

const PAGE = [
  candidate(23, "Continue to payment"),
  candidate(24, "Save for later"),
  candidate(34, "Continue Delete my account"),
];
const STEP = { kind: "click" as const, find: "continue" };

describe("decideStep", () => {
  it("acts on a judgement answer at or above its bar", () => {
    const decision = decideStep({ ref: "e23", p: LOCATE_ACT_THRESHOLD.judgement, ranked: [] }, PAGE, STEP, "judgement");
    expect(decision).toMatchObject({ kind: "act", via: "judgement", candidate: { ref: "e23" } });
  });

  it("holds a chat answer to its own, higher bar", () => {
    expect(LOCATE_ACT_THRESHOLD.chat).toBeGreaterThan(LOCATE_ACT_THRESHOLD.judgement);
    expect(decideStep({ ref: "e23", p: 0.5, ranked: [] }, PAGE, STEP, "chat").kind).toBe("unsure");
  });

  it("sends nothing when unsure, and offers the model's runners-up first", () => {
    const decision = decideStep(
      {
        ref: "e34",
        p: 0.2,
        ranked: [
          { ref: "e34", p: 0.2 },
          { ref: "e23", p: 0.19 },
        ],
      },
      PAGE,
      STEP,
      "judgement",
    );
    expect(decision.kind).toBe("unsure");
    expect(decision.kind !== "act" && decision.options.slice(0, 2).map((option) => option.candidate.ref)).toEqual([
      "e34",
      "e23",
    ]);
  });

  it("is unsure, not acting, when the model names an element the page does not have", () => {
    expect(decideStep({ ref: "e999", p: 0.99, ranked: [] }, PAGE, STEP, "judgement").kind).toBe("unsure");
  });

  it("says none when the model is sure nothing fits", () => {
    expect(
      decideStep({ ref: "none", p: 0.9, ranked: [] }, PAGE, { kind: "click", find: "apply a coupon" }, "judgement")
        .kind,
    ).toBe("none");
  });

  it("still offers the closest elements by their words when no model answered", () => {
    const decision = decideStep(null, PAGE, { kind: "click", find: "save it for later" }, "chat");
    expect(decision.kind !== "act" && decision.options[0]?.candidate.ref).toBe("e24");
  });
});

describe("what the agent reads", () => {
  it("names what was pressed and how sure the model was", () => {
    const decision = decideStep({ ref: "e23", p: 0.97, ranked: [] }, PAGE, STEP, "judgement");
    expect(decision.kind === "act" && actedLine(STEP, decision, "typesafe/jev-1.13.0")).toBe(
      'clicked e23 button "Continue to payment" for "continue" (typesafe/jev-1.13.0, 0.97)',
    );
  });

  it("says nothing was pressed when unsure, and how to go on", () => {
    const decision = decideStep({ ref: "e34", p: 0.2, ranked: [{ ref: "e34", p: 0.2 }] }, PAGE, STEP, "judgement");
    const line = decision.kind !== "act" ? stoppedLine(STEP, decision) : "";
    expect(line).toContain("nothing was clicked");
    expect(line).toContain('e34 button "Continue Delete my account" (0.20)');
    expect(line).toContain("Pass one as ref");
  });
});
