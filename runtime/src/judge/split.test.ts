import { describe, expect, it } from "vitest";
import type { ChoiceAnswer, JudgementQuestions } from "../canon/judgement-contract.js";
import { finalRoundRequest, mergeSplit, planSplit } from "./split.js";

/**
 * A request too large for one call is planned into parts that fit: a choice
 * question too large alone is cut into the fewest slices of its options that
 * fit, every other question is a unit, and units pack into as few calls as fit.
 * Here a request fits while it holds at most four options and two questions.
 */

const fits = (request: { questions: JudgementQuestions }) => {
  const questions = Object.values(request.questions);
  const options = questions.reduce(
    (sum, question) => sum + (question.type === "choice" ? Object.keys(question.criteria).length : 1),
    0,
  );
  return questions.length <= 2 && options <= 4;
};

const options = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`o${i + 1}`, `option ${i + 1}`]));
const model = { type: "choice" as const, instructions: "Which model?", criteria: options(10) };

function choice(picked: string, probabilities: Record<string, number>): ChoiceAnswer {
  return { type: "choice", choice: picked, probabilities, confidence: 0.5 };
}

describe("planSplit", () => {
  it("leaves a request that fits alone", () => {
    expect(planSplit({ state: "s", questions: { model: { ...model, criteria: options(3) } } }, fits)).toBeNull();
  });

  it("cuts a choice too large alone into the fewest slices that fit", () => {
    const plan = planSplit({ state: "s", questions: { model } }, fits)!;
    expect(plan.sliced).toEqual({ model: 3 });
    expect(plan.parts.map((part) => Object.keys(part.request.questions))).toEqual([
      ["model#1"],
      ["model#2"],
      ["model#3"],
    ]);
    expect(Object.keys((plan.parts[0].request.questions["model#1"] as typeof model).criteria)).toEqual([
      "o1",
      "o2",
      "o3",
      "o4",
    ]);
  });

  it("cuts slices whose sizes differ by at most one", () => {
    const plan = planSplit({ state: "s", questions: { model } }, fits)!;
    const sizes = plan.parts.map(
      (part) => Object.keys((Object.values(part.request.questions)[0] as typeof model).criteria).length,
    );
    expect(sizes).toEqual([4, 3, 3]);
  });

  it("never cuts a slice down to one option: a choice needs two", () => {
    const pairs = (request: { questions: JudgementQuestions }) =>
      Object.values(request.questions).every(
        (question) => question.type !== "choice" || Object.keys(question.criteria).length <= 2,
      );
    for (const count of [3, 5, 7]) {
      const plan = planSplit({ state: "s", questions: { model: { ...model, criteria: options(count) } } }, pairs)!;
      for (const part of plan.parts) {
        for (const question of Object.values(part.request.questions)) {
          expect(Object.keys((question as typeof model).criteria).length).toBeGreaterThanOrEqual(2);
        }
      }
    }
  });

  it("packs whole questions into as few calls as fit", () => {
    const yesNo = (id: string) => ({ type: "noul" as const, instructions: id });
    const plan = planSplit({ state: "s", questions: { a: yesNo("a"), b: yesNo("b"), c: yesNo("c") } }, fits)!;
    expect(plan.parts.map((part) => Object.keys(part.request.questions))).toEqual([["a", "b"], ["c"]]);
  });
});

describe("mergeSplit", () => {
  const plan = planSplit({ state: "s", questions: { model } }, fits)!;

  it("takes the choice of the slice surest of its own, with every slice's probabilities scaled to sum to one", () => {
    const merged = mergeSplit(plan, [
      { "model#1": choice("o2", { o1: 0.2, o2: 0.6, o3: 0.1, o4: 0.1 }) },
      { "model#2": choice("o7", { o5: 0.05, o6: 0.05, o7: 0.9, o8: 0 }) },
      { "model#3": choice("o9", { o9: 0.5, o10: 0.5 }) },
    ]);
    const answer = merged.model as ChoiceAnswer;
    expect(answer.choice).toBe("o7");
    expect(Object.values(answer.probabilities).reduce((sum, p) => sum + p, 0)).toBeCloseTo(1);
    expect(answer.probabilities.o7).toBeCloseTo(0.3);
  });

  it("drops a failed slice and answers from the rest", () => {
    const merged = mergeSplit(plan, [null, { "model#2": choice("o6", { o5: 0.1, o6: 0.9 }) }, null]);
    expect((merged.model as ChoiceAnswer).choice).toBe("o6");
  });

  it("leaves out a question no part answered", () => {
    expect(mergeSplit(plan, [null, null, null])).toEqual({});
  });
});

describe("finalRoundRequest", () => {
  const plan = planSplit({ state: "s", questions: { model } }, fits)!;

  it("asks between each slice's choice and its close runner-up", () => {
    const final = finalRoundRequest({ state: "s", questions: { model } }, plan, [
      { "model#1": choice("o2", { o1: 0.25, o2: 0.6, o3: 0.1, o4: 0.05 }) },
      { "model#2": choice("o7", { o5: 0.05, o6: 0.05, o7: 0.9, o8: 0 }) },
      null,
    ])!;
    expect(Object.keys((final.questions.model as typeof model).criteria).toSorted()).toEqual(["o1", "o2", "o7"]);
  });

  it("asks nothing when one finalist is left", () => {
    expect(
      finalRoundRequest({ state: "s", questions: { model } }, plan, [
        { "model#1": choice("o2", { o1: 0.1, o2: 0.9 }) },
        null,
        null,
      ]),
    ).toBeNull();
  });
});
