/**
 * How much one judgement request may carry, and whether a request fits.
 *
 * A decision model's limits are its catalogue row's (`judgementLimits`): tokens
 * for the state plus the longest question, and for the state plus every
 * question, as its vendor states them. A vendor may refuse an oversized call
 * rather than cut it (TypeSafe's Jev does), so a request is planned against
 * budgets a sixteenth under the limits, and one that fits them is not refused.
 * A row that states no limits, and a decisions endpoint's model, which has no
 * row, is held to the tightest limits a decision model is known to have: Jev
 * 1.13's, 32k and 64k. A caller that would not fit splits its questions into
 * parts (browser locate's rounds, the hydrated search's groups), or leaves it
 * to the decision service, which splits a request too large for the model that
 * answers (split.ts). Tokens are counted in the answering model's tokenizer
 * family (`sessions/tokenizer-calibration.ts`), which charges CJK text at its
 * own rate.
 */

import { JUDGEMENT_LIMITS, type JudgementQuestions } from "../canon/judgement-contract.js";
// A type only: browser locate and the hydrated search read this module, and need no catalogue.
import type { JudgementLimits } from "../catalog/catalogue-format.js";
import { estimateTokensFromText } from "../sessions/tokenizer-calibration.js";

/** What one call to a decision model may carry: the state plus the longest question, and the state plus every question. */
export interface JudgeBudget {
  question: number;
  total: number;
}

/** The tightest limits a decision model is known to have (Jev 1.13's, verified 2026-09-17): the default. */
const TIGHTEST_KNOWN_LIMITS: JudgementLimits = { maxQuestionInputTokens: 32_000, maxRequestInputTokens: 64_000 };

/** A budget sits this share of its limit under it, so a request that fits is not refused for its size. */
const MARGIN = 1 / 16;

/** The budget planned against a model's limits. */
export function budgetFromLimits(limits: JudgementLimits): JudgeBudget {
  return {
    question: Math.floor(limits.maxQuestionInputTokens * (1 - MARGIN)),
    total: Math.floor(limits.maxRequestInputTokens * (1 - MARGIN)),
  };
}

/** The budget for the tightest known limits, for callers that plan before a model is chosen. */
export const DEFAULT_JUDGE_BUDGET: JudgeBudget = budgetFromLimits(TIGHTEST_KNOWN_LIMITS);
export const JUDGE_QUESTION_BUDGET_TOKENS = DEFAULT_JUDGE_BUDGET.question; // secret-scan-ok: a token count, not a secret
export const JUDGE_TOTAL_BUDGET_TOKENS = DEFAULT_JUDGE_BUDGET.total; // secret-scan-ok: a token count, not a secret

/**
 * The budget a call to a decision model is planned against (the decision
 * service's split), from its row's limits (`curatedJudgementLimits`), or the
 * tightest known when it states none.
 */
export function judgeBudgetFor(limits: JudgementLimits | undefined): JudgeBudget {
  return budgetFromLimits(limits ?? TIGHTEST_KNOWN_LIMITS);
}

/** Whether every choice question takes no more options than one call may carry (the contract's 255). */
function optionsWithinCap(questions: JudgementQuestions): boolean {
  return Object.values(questions).every(
    (question) =>
      question.type !== "choice" || Object.keys(question.criteria).length <= JUDGEMENT_LIMITS.maxChoiceOptions,
  );
}

/**
 * Whether a request is inside a decision model's budgets, counted in the model's tokenizer family, and
 * within the contract's option cap: a page of 267 options is under the token budget and is still refused
 * whole, so a request that is not both is split.
 */
export function fitsJudgeBudget(
  request: { state: unknown; questions: JudgementQuestions },
  tokenizerFamily: string,
  budget: JudgeBudget = DEFAULT_JUDGE_BUDGET,
): boolean {
  const sizeOf = (value: unknown): number => estimateTokensFromText(JSON.stringify(value), tokenizerFamily);
  const stateSize = sizeOf(request.state);
  const questionSizes = Object.values(request.questions).map(sizeOf);
  const longest = Math.max(0, ...questionSizes);
  const total = questionSizes.reduce((sum, size) => sum + size, 0);
  return (
    stateSize + longest <= budget.question && stateSize + total <= budget.total && optionsWithinCap(request.questions)
  );
}
