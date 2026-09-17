import { describe, expect, it } from "vitest";
import { JUDGEMENT_LIMITS, isJudgementPrimitive, validateJudgementRequest } from "./judgement-contract.js";

const state = { email: { subject: "Export broken", body: "Please fix it today." } };

describe("the judgment contract", () => {
  it("accepts one question of each primitive over a named state", () => {
    expect(
      validateJudgementRequest(state, {
        kind: {
          type: "choice",
          instructions: "What kind of email is `email`?",
          criteria: { bug: "A defect", other: null },
        },
        urgency: { type: "score", instructions: "How urgent?", criteria: ["Can wait", "Today", "Within the hour"] },
        refund: { type: "noul", instructions: "Does the sender ask for money back?" },
      }),
    ).toEqual([]);
  });

  it("knows exactly three primitives", () => {
    expect(["choice", "score", "noul"].every(isJudgementPrimitive)).toBe(true);
    expect(isJudgementPrimitive("rank")).toBe(false);
  });

  it("names each problem by where it is, so a malformed call costs nothing and explains itself", () => {
    const problems = validateJudgementRequest("", {
      a: { type: "rank", instructions: "x" },
      b: { type: "choice", instructions: "pick", criteria: { only: "one option" } },
      c: { type: "score", instructions: "rate", criteria: ["a single level"] },
      d: { type: "noul", instructions: "  " },
      e: { type: "noul", instructions: "ok?", criteria: ["not an object"] },
      f: "not a question",
    });
    expect(problems.some((p) => p.startsWith("state:"))).toBe(true);
    expect(problems).toContain("questions.a.type: must be one of choice, score, noul");
    expect(problems.some((p) => p.startsWith("questions.b.criteria: a choice takes 2-255 options, got 1"))).toBe(true);
    expect(problems.some((p) => p.startsWith("questions.c.criteria: a score takes 2-10 levels, got 1"))).toBe(true);
    expect(problems).toContain("questions.d.instructions: say what to judge");
    expect(problems.some((p) => p.startsWith("questions.e.criteria: a noul takes"))).toBe(true);
    expect(problems).toContain("questions.f: must be an object with type and instructions");
  });

  it("refuses an empty question map and caps the fan-out of one call", () => {
    expect(validateJudgementRequest(state, {})).toContain("questions: ask at least one question");
    const many = Object.fromEntries(
      Array.from({ length: JUDGEMENT_LIMITS.maxQuestions + 1 }, (_, i) => [
        `q${i}`,
        { type: "noul", instructions: "ok?" },
      ]),
    );
    expect(validateJudgementRequest(state, many)).toContain(
      `questions: at most ${JUDGEMENT_LIMITS.maxQuestions} per call, got ${JUDGEMENT_LIMITS.maxQuestions + 1}`,
    );
  });
});
