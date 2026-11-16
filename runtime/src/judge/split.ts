/**
 * The decision service's split (private-repo 1p/tasks/decision-request-splitting.md):
 * a request too large for one call to the decision model that answers is
 * planned into parts that each fit, asked side by side, and put back together.
 *
 * A choice question too large on its own has its options cut into the fewest
 * equal slices that each fit; every other question is a unit of its own. The
 * units are packed in order into as few calls as fit. The parts come back
 * together one of two ways, the caller's choice:
 *
 *   - final round (the default): each slice's choice, with its runner-up when
 *     that is close, goes to one more call between them, and that call's answer
 *     stands, as browser locate's rounds do. A slice's probabilities are among
 *     its own options only, so two slices' winners are compared by asking, not
 *     by their numbers.
 *   - merge: no further call. A question asked whole keeps its answer. A sliced
 *     choice question's answer is the choice of the slice surest of its own,
 *     and its probabilities are each slice's, scaled so they sum to one. The
 *     slices are near-equal in size, so no slice is surer for being smaller,
 *     but the comparison is still across separate calls.
 *
 * Pure: the service (service.ts) makes the calls.
 */

import type {
  ChoiceAnswer,
  ChoiceQuestion,
  JudgementAnswer,
  JudgementQuestions,
  JudgementState,
} from "../canon/judgement-contract.js";

export type JudgeSplitMode = "merge" | "final-round";

/** No more slices than this for one question: past it the request is too large to be worth asking. */
export const MAX_SLICES = 12;
/** A slice's runner-up goes to the final round when it is at least this likely, as browser locate's do. */
export const RUNNER_UP_FLOOR = 0.2;

type Request = { state: JudgementState; questions: JudgementQuestions };

/** One call of the split: its request, and for each of its question ids the original question and slice. */
export interface SplitPart {
  request: Request;
  origin: Record<string, { question: string; slice?: number }>;
}

export interface SplitPlan {
  parts: SplitPart[];
  /** The original ids of the choice questions cut into slices, with how many. */
  sliced: Record<string, number>;
}

/** The options in `slices` runs whose sizes differ by at most one. */
function sliceOptions(question: ChoiceQuestion, slices: number): ChoiceQuestion[] {
  const entries = Object.entries(question.criteria);
  const base = Math.floor(entries.length / slices);
  const larger = entries.length % slices;
  let from = 0;
  return Array.from({ length: slices }, (_, index) => {
    const size = base + (index < larger ? 1 : 0);
    const slice = { ...question, criteria: Object.fromEntries(entries.slice(from, from + size)) };
    from += size;
    return slice;
  });
}

/**
 * The parts a request is asked in, or null when it fits as it is. A unit that
 * cannot be made to fit (a score or yes-or-no question too large with the
 * state, or a choice's slices still too large at MAX_SLICES) still goes in a
 * part, and that part fails when asked, costing only what it holds.
 */
export function planSplit(request: Request, fits: (request: Request) => boolean): SplitPlan | null {
  if (fits(request)) {
    return null;
  }
  const units: Array<{ id: string; question: JudgementQuestions[string]; origin: SplitPart["origin"][string] }> = [];
  const sliced: Record<string, number> = {};
  for (const [id, question] of Object.entries(request.questions)) {
    const alone = { state: request.state, questions: { [id]: question } };
    if (question.type !== "choice" || fits(alone)) {
      units.push({ id, question, origin: { question: id } });
      continue;
    }
    let slices: ChoiceQuestion[] = [question];
    // A choice needs two options, so never more slices than leave each one two.
    const most = Math.min(MAX_SLICES, Math.floor(Object.keys(question.criteria).length / 2));
    for (let count = 2; count <= most; count++) {
      slices = sliceOptions(question, count);
      if (slices.every((slice) => fits({ state: request.state, questions: { [id]: slice } }))) {
        break;
      }
    }
    if (slices.length < 2) {
      units.push({ id, question, origin: { question: id } });
      continue;
    }
    sliced[id] = slices.length;
    slices.forEach((slice, index) =>
      units.push({ id: `${id}#${index + 1}`, question: slice, origin: { question: id, slice: index } }),
    );
  }
  const parts: SplitPart[] = [];
  for (const unit of units) {
    const current = parts[parts.length - 1];
    const widened = current && { ...current.request.questions, [unit.id]: unit.question };
    if (current && widened && fits({ state: request.state, questions: widened })) {
      current.request = { state: request.state, questions: widened };
      current.origin[unit.id] = unit.origin;
    } else {
      parts.push({
        request: { state: request.state, questions: { [unit.id]: unit.question } },
        origin: { [unit.id]: unit.origin },
      });
    }
  }
  return { parts, sliced };
}

function mergeSlices(pieces: readonly ChoiceAnswer[]): ChoiceAnswer {
  const surest = pieces.reduce((best, piece) =>
    (piece.probabilities[piece.choice] ?? 0) > (best.probabilities[best.choice] ?? 0) ? piece : best,
  );
  const probabilities: Record<string, number> = {};
  for (const piece of pieces) {
    for (const [option, probability] of Object.entries(piece.probabilities)) {
      probabilities[option] = probability / pieces.length;
    }
  }
  return { type: "choice", choice: surest.choice, probabilities, confidence: surest.confidence };
}

/**
 * The parts' answers put back together under the original ids. A question
 * none of whose parts answered is left out, for the service to report. Each
 * entry of `answers` is a part's answers, or null for a part that failed.
 */
export function mergeSplit(
  plan: SplitPlan,
  answers: ReadonlyArray<Record<string, JudgementAnswer> | null>,
): Record<string, JudgementAnswer> {
  const merged: Record<string, JudgementAnswer> = {};
  const slices: Record<string, ChoiceAnswer[]> = {};
  plan.parts.forEach((part, index) => {
    const partAnswers = answers[index];
    if (!partAnswers) {
      return;
    }
    for (const [id, origin] of Object.entries(part.origin)) {
      const answer = partAnswers[id];
      if (!answer) {
        continue;
      }
      if (origin.slice === undefined) {
        merged[origin.question] = answer;
      } else if (answer.type === "choice") {
        (slices[origin.question] ??= []).push(answer);
      }
    }
  });
  for (const [id, pieces] of Object.entries(slices)) {
    merged[id] = pieces.length === 1 ? pieces[0] : mergeSlices(pieces);
  }
  return merged;
}

/**
 * The final round: for each sliced choice question with more than one
 * finalist (each slice's choice, and its runner-up at RUNNER_UP_FLOOR or
 * above), the question again with only its finalists. Null when every sliced
 * question is already settled.
 */
export function finalRoundRequest(
  request: Request,
  plan: SplitPlan,
  answers: ReadonlyArray<Record<string, JudgementAnswer> | null>,
): Request | null {
  const finalists: Record<string, Set<string>> = {};
  plan.parts.forEach((part, index) => {
    const partAnswers = answers[index];
    for (const [id, origin] of Object.entries(part.origin)) {
      const answer = partAnswers?.[id];
      if (origin.slice === undefined || answer?.type !== "choice") {
        continue;
      }
      const picks = (finalists[origin.question] ??= new Set());
      picks.add(answer.choice);
      const runnerUp = Object.entries(answer.probabilities)
        .filter(([option]) => option !== answer.choice)
        .toSorted((a, b) => b[1] - a[1])[0];
      if (runnerUp && runnerUp[1] >= RUNNER_UP_FLOOR) {
        picks.add(runnerUp[0]);
      }
    }
  });
  const questions: JudgementQuestions = {};
  for (const [id, picks] of Object.entries(finalists)) {
    const original = request.questions[id];
    if (picks.size < 2 || original?.type !== "choice") {
      continue;
    }
    questions[id] = {
      ...original,
      criteria: Object.fromEntries(Object.entries(original.criteria).filter(([option]) => picks.has(option))),
    };
  }
  return Object.keys(questions).length > 0 ? { state: request.state, questions } : null;
}
