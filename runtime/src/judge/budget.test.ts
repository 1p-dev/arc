import { describe, expect, it } from "vitest";
import type { JudgementQuestions } from "../canon/judgement-contract.js";
import { curatedJudgementLimits } from "../catalog/curated-models.js";
import {
  budgetFromLimits,
  DEFAULT_JUDGE_BUDGET,
  JUDGE_QUESTION_BUDGET_TOKENS,
  JUDGE_TOTAL_BUDGET_TOKENS,
  judgeBudgetFor,
} from "./budget.js";
import { fitsJudgeBudget } from "./budget.js";
import { judgementChain } from "./judgement-providers.js";

/**
 * A decision call is planned against its model's own limits, from its
 * catalogue row, a sixteenth under them; a model whose row states none, or
 * that has no row, against the tightest known (Jev's). No budget is keyed by
 * provider, so a provider added later never takes another's limits by accident.
 */
describe("the judge's budget for one call", () => {
  it("sits a sixteenth under a model's limits", () => {
    expect(budgetFromLimits({ maxQuestionInputTokens: 32_000, maxRequestInputTokens: 64_000 })).toEqual({
      question: 30_000,
      total: 60_000,
    });
    expect(budgetFromLimits({ maxQuestionInputTokens: 100_000, maxRequestInputTokens: 1_000_000 })).toEqual({
      question: 93_750,
      total: 937_500,
    });
  });

  it("holds a model with no stated limits, or no row, to Jev's: the 30k and 60k callers plan before a model is chosen", () => {
    expect(DEFAULT_JUDGE_BUDGET).toEqual({ question: 30_000, total: 60_000 });
    expect([JUDGE_QUESTION_BUDGET_TOKENS, JUDGE_TOTAL_BUDGET_TOKENS]).toEqual([30_000, 60_000]);
    expect(judgeBudgetFor(undefined)).toEqual(DEFAULT_JUDGE_BUDGET);
    expect(judgeBudgetFor(curatedJudgementLimits("acme-decide", "decider-1"))).toEqual(DEFAULT_JUDGE_BUDGET);
  });

  it("gives every model in today's chain the budget it had when budgets were keyed by provider", () => {
    for (const ref of judgementChain({ endpoints: () => [] })) {
      const slash = ref.indexOf("/");
      expect(judgeBudgetFor(curatedJudgementLimits(ref.slice(0, slash), ref.slice(slash + 1))), ref).toEqual({
        question: 30_000,
        total: 60_000,
      });
    }
  });

  it("reads TypeSafe's from its row", () => {
    expect(curatedJudgementLimits("typesafe", "jev-1.13.0")).toEqual({
      maxQuestionInputTokens: 32_000,
      maxRequestInputTokens: 64_000,
    });
  });
});

describe("whether a request fits one call", () => {
  const choiceOf = (options: number): JudgementQuestions => ({
    next: {
      type: "choice",
      instructions: "Which?",
      criteria: Object.fromEntries(Array.from({ length: options }, (_, index) => [`e${index}`, "link"])),
    },
  });

  it("allows the contract's 255 options and no more, however few tokens they take", () => {
    expect(fitsJudgeBudget({ state: { page: "x" }, questions: choiceOf(255) }, "typesafe")).toBe(true);
    expect(fitsJudgeBudget({ state: { page: "x" }, questions: choiceOf(256) }, "typesafe")).toBe(false);
  });
});
