/**
 * Asking a round that does not fit one call to the decision model. Locate's
 * split (../locate/rounds.ts): the next-click question's options are cut into
 * parts that each fit, the parts are asked in parallel, and the parts' winners
 * meet in a final round. Nothing is dropped to make a request fit. The state
 * and value questions are asked once, on their own, beside the parts.
 *
 * Wikipedia's Main Page offered 267 options and was refused whole by the
 * contract's 255 (a live run, 2026-11-14), well under the token budget.
 */

import type {
  ChoiceAnswer,
  JudgementQuestions,
  JudgementResult,
  JudgementState,
} from "../../canon/judgement-contract.js";
import type { LocateAnswer } from "../locate/questions.js";
import { judgeSplit } from "../locate/rounds.js";
import { type GoalRound, restOfRound } from "./questions.js";

type Ask = (request: {
  state: JudgementState;
  questions: JudgementQuestions;
}) => Promise<Pick<JudgementResult, "answers" | "chat">>;

/**
 * A locate answer as the `next` choice the loop reads: the winner and the runners-up it kept, each with its
 * own probability. The "none" option is not among them (locate's ranking leaves it out), so the lead over
 * the runner-up can read larger than a whole request's would. It never changes what the loop does: the
 * winner needs 0.6, which leaves at most 0.4 for everything else, and a lead of 0.2 clears the 0.10 line.
 */
function choiceFromAnswer(answer: LocateAnswer): ChoiceAnswer {
  return {
    type: "choice",
    choice: answer.ref,
    probabilities: {
      ...Object.fromEntries(answer.ranked.map((entry) => [entry.ref, entry.p])),
      [answer.ref]: answer.p,
    },
    confidence: answer.p,
  };
}

/**
 * One round's answers, whatever its size. A request that fits is one call. Otherwise `calls` counts every
 * request made, and a chat model answering any of them is a chat answer (its probabilities are not
 * calibrated, and the loop refuses them).
 */
export async function askRound(
  round: GoalRound,
  deps: { ask: Ask; fits: (request: { state: unknown; questions: JudgementQuestions }) => boolean },
): Promise<Pick<JudgementResult, "answers" | "chat"> & { calls: number }> {
  if (deps.fits(round.request)) {
    return { ...(await deps.ask(round.request)), calls: 1 };
  }
  let chat = false;
  const ask: Ask = async (request) => {
    const result = await deps.ask(request);
    chat ||= result.chat === true;
    return result;
  };
  const [rest, next] = await Promise.all([
    ask(restOfRound(round.request)),
    judgeSplit({ shape: round.shape, optionsPerStep: [round.clicks], ask }),
  ]);
  const winner = next.answers[0];
  return {
    answers: { ...rest.answers, ...(winner ? { next: choiceFromAnswer(winner) } : {}) },
    ...(chat ? { chat: true as const } : {}),
    calls: 1 + next.calls,
  };
}
