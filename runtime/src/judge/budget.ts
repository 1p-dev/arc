/**
 * How much one judgement request may carry, and whether a request fits.
 *
 * Jev 1.13 takes 32k tokens for the state plus the longest question and 64k
 * for the state plus every question, and refuses an oversized call rather
 * than cutting it (`typesafe-adapter.ts`). The budgets here sit about 6%
 * under, so a request that fits them is not refused. A caller that would not
 * fit splits its questions into parts (browser locate's rounds, the hydrated
 * search's groups), or leaves it to the decision service, which splits a
 * request too large for the model that answers (split.ts).
 * Tokens are counted in the answering model's tokenizer family
 * (`sessions/tokenizer-calibration.ts`), which charges CJK text at its own rate.
 */

import type { JudgementQuestions } from "../canon/judgement-contract.js";
import { estimateTokensFromText } from "../sessions/tokenizer-calibration.js";

export const JUDGE_QUESTION_BUDGET_TOKENS = 30_000;
export const JUDGE_TOTAL_BUDGET_TOKENS = 60_000;

/** What one call to a decision model may carry: the state plus the longest question, and the state plus every question. */
export interface JudgeBudget {
  question: number;
  total: number;
}

/** Jev's limits (TypeSafe's, and Jev's through a gateway), held about 6% under. */
export const JEV_JUDGE_BUDGET: JudgeBudget = {
  question: JUDGE_QUESTION_BUDGET_TOKENS,
  total: JUDGE_TOTAL_BUDGET_TOKENS,
};

/**
 * Each decision model provider's limits, where they are known. A provider
 * not listed is held to Jev's, the tightest known, so a request that fits
 * here is not refused for its size by any of them.
 */
const PROVIDER_JUDGE_BUDGETS: Readonly<Record<string, JudgeBudget>> = {
  typesafe: JEV_JUDGE_BUDGET,
};

/** The limits a call to this decision model provider is planned against (the decision service's split). */
export function judgeBudgetFor(provider: string): JudgeBudget {
  return PROVIDER_JUDGE_BUDGETS[provider] ?? JEV_JUDGE_BUDGET;
}

/** Whether a request is inside a decision model's budgets, counted in the model's tokenizer family. */
export function fitsJudgeBudget(
  request: { state: unknown; questions: JudgementQuestions },
  tokenizerFamily: string,
  budget: JudgeBudget = JEV_JUDGE_BUDGET,
): boolean {
  const sizeOf = (value: unknown): number => estimateTokensFromText(JSON.stringify(value), tokenizerFamily);
  const stateSize = sizeOf(request.state);
  const questionSizes = Object.values(request.questions).map(sizeOf);
  const longest = Math.max(0, ...questionSizes);
  const total = questionSizes.reduce((sum, size) => sum + size, 0);
  return stateSize + longest <= budget.question && stateSize + total <= budget.total;
}
