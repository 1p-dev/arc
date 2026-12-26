import type { JudgementQuestions } from "../canon/judgement-contract.js";

/**
 * The smallest real question a decision model can be asked: one yes-or-no whose answer is plainly yes. The Test button
 * (`probe.ts`) and the recheck of an account that ran out of credits (`billing-recheck.ts`) both ask it.
 */
export const PROBE_STATE = "Paris is the capital of France.";

export const PROBE_QUESTIONS: JudgementQuestions = {
  probe: {
    type: "noul",
    instructions: "Is the statement true?",
    criteria: { true: "The statement is true.", false: "The statement is false." },
  },
};

export const PROBE_DEADLINE_MS = 15_000;
