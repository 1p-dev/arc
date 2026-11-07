/**
 * How much one judgement request may carry, and whether a request fits.
 *
 * Jev 1.13 takes 32k tokens for the state plus the longest question and 64k
 * for the state plus every question, and refuses an oversized call rather
 * than cutting it (`typesafe-adapter.ts`). The budgets here sit about 6%
 * under, so a request that fits them is not refused. A caller that would not
 * fit splits its questions into parts (browser locate's rounds, the hydrated
 * search's groups); a judgement backend with other limits needs its own.
 * Tokens are counted in the answering model's tokenizer family
 * (`sessions/tokenizer-calibration.ts`), which charges CJK text at its own rate.
 */

import type { JudgementQuestions } from "../canon/judgement-contract.js";
import { estimateTokensFromText } from "../sessions/tokenizer-calibration.js";

export const JUDGE_QUESTION_BUDGET_TOKENS = 30_000;
export const JUDGE_TOTAL_BUDGET_TOKENS = 60_000;

/** Whether a request is inside both judgement budgets, counted in the model's tokenizer family. */
export function fitsJudgeBudget(
  request: { state: unknown; questions: JudgementQuestions },
  tokenizerFamily: string,
): boolean {
  const sizeOf = (value: unknown): number => estimateTokensFromText(JSON.stringify(value), tokenizerFamily);
  const stateSize = sizeOf(request.state);
  const questionSizes = Object.values(request.questions).map(sizeOf);
  const longest = Math.max(0, ...questionSizes);
  const total = questionSizes.reduce((sum, size) => sum + size, 0);
  return stateSize + longest <= JUDGE_QUESTION_BUDGET_TOKENS && stateSize + total <= JUDGE_TOTAL_BUDGET_TOKENS;
}
