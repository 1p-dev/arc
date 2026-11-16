/**
 * Splitting a locate that does not fit one judgement request. The options
 * are cut into parts that each fit, every part is asked in parallel, and the
 * parts' winners meet in a short final round. No element is dropped to make a
 * request fit (operator, 2026-11-02): a Japanese Wikipedia page's 254 options
 * came to 31k tokens against Jev's 32k limit, and halving the list instead
 * lost the right element. Pure; the calls are `locate.runtime.ts`.
 *
 * The rounds do not know what they ask: a `RoundShape` says how a request is
 * built for some options and whether it fits. Locate's own shape asks one
 * question per step; the goal loop's asks its next-click question (a page of
 * 267 options was refused whole, 2026-11-14) with its own task state.
 */

import type { JudgementResult } from "../../canon/judgement-contract.js";
import type { LocateCandidate } from "./candidates.js";
import {
  answersFromJudgement,
  buildLocateJudgeRequest,
  fitsJudgeBudget,
  type LocateAnswer,
  type LocateJudgeRequest,
  type LocatePage,
  type LocateStep,
  NONE_OPTION,
} from "./questions.js";

/** How a split asks: the request for the options each step is offered, and whether a request fits one call. */
export type RoundShape = {
  /** Questions that carry options: the question of step `i` is answered under `step${i}`. */
  steps: number;
  build: (options: ReadonlyArray<readonly LocateCandidate[]>, asked: readonly number[]) => LocateJudgeRequest;
  fits: (request: LocateJudgeRequest) => boolean;
};

/** Locate's shape: one choice question per step, about the page. */
export function locateShape(steps: readonly LocateStep[], page: LocatePage, tokenizerFamily: string): RoundShape {
  return {
    steps: steps.length,
    build: (options, asked) => buildLocateJudgeRequest(steps, options, page, asked),
    fits: (request) => fitsJudgeBudget(request, tokenizerFamily),
  };
}

/** One request and the options each of its steps was offered. */
export type JudgeRound = { request: LocateJudgeRequest; options: LocateCandidate[][]; steps: number[] };

/** Parts a first round may use: each is a parallel request, and rate limits are shared. */
export const MAX_PARTS = 12;

/** A part's runner-up joins the final round when it reaches this probability. */
export const RUNNER_UP_FLOOR = 0.2;

function part<T>(items: readonly T[], parts: number, index: number): T[] {
  const size = Math.ceil(items.length / parts);
  return items.slice(index * size, (index + 1) * size);
}

/**
 * The first round: one request when everything fits, otherwise each step's
 * options cut into the fewest equal parts, in page order, that each fit.
 */
export function planFirstRound(
  shape: RoundShape,
  optionsPerStep: ReadonlyArray<readonly LocateCandidate[]>,
): JudgeRound[] {
  const all = Array.from({ length: shape.steps }, (_, index) => index);
  for (let parts = 1; ; parts++) {
    const rounds = Array.from({ length: parts }, (_, index): JudgeRound => {
      const options = optionsPerStep.map((options) => part(options, parts, index));
      // A step whose part came out empty has nothing to ask in this request.
      const asked = all.filter((step) => options[step].length > 0);
      return { request: shape.build(options, asked), options, steps: asked };
    }).filter((round) => round.steps.length > 0);
    if (parts >= MAX_PARTS || rounds.every((round) => shape.fits(round.request))) {
      return rounds;
    }
  }
}

/** A part's answer as finalists: its choice, and its runner-up when that is close enough to matter. */
function finalistsOf(answer: LocateAnswer | null): string[] {
  if (!answer) {
    return [];
  }
  const picks = answer.ref === NONE_OPTION ? [] : [answer.ref];
  const runnerUp = answer.ranked.find((entry) => entry.ref !== answer.ref);
  if (runnerUp && runnerUp.p >= RUNNER_UP_FLOOR) {
    picks.push(runnerUp.ref);
  }
  return picks;
}

/**
 * After a split first round: the steps already settled (every part said
 * none, or only one element came forward), and the final round between the
 * finalists for the rest; null when no step needs one.
 */
export function planFinalRound(
  shape: RoundShape,
  first: readonly JudgeRound[],
  firstAnswers: ReadonlyArray<ReadonlyArray<LocateAnswer | null>>,
): { settled: Array<LocateAnswer | null>; final: JudgeRound | null } {
  const steps = Array.from({ length: shape.steps }, (_, index) => index);
  const settled: Array<LocateAnswer | null> = steps.map(() => null);
  const finalOptions: LocateCandidate[][] = steps.map(() => []);
  const needFinal: number[] = [];
  steps.forEach((step) => {
    const answers = first.flatMap((round, index) =>
      round.steps.includes(step) ? [firstAnswers[index]?.[step] ?? null] : [],
    );
    const byRef = new Map(first.flatMap((round) => round.options[step]).map((candidate) => [candidate.ref, candidate]));
    const refs = [...new Set(answers.flatMap(finalistsOf))].filter((ref) => byRef.has(ref));
    if (refs.length === 0) {
      // Every part said none (or none answered): none, as sure as the surest part.
      const nones = answers.filter((answer): answer is LocateAnswer => answer?.ref === NONE_OPTION);
      settled[step] =
        nones.length > 0 ? { ref: NONE_OPTION, p: Math.max(...nones.map((answer) => answer.p)), ranked: [] } : null;
      return;
    }
    if (refs.length === 1) {
      settled[step] = answers.find((answer) => answer?.ref === refs[0]) ?? { ref: refs[0], p: 0, ranked: [] };
      return;
    }
    finalOptions[step] = refs.flatMap((ref) => {
      const candidate = byRef.get(ref);
      return candidate ? [candidate] : [];
    });
    needFinal.push(step);
  });
  if (needFinal.length === 0) {
    return { settled, final: null };
  }
  return {
    settled,
    final: {
      request: shape.build(finalOptions, needFinal),
      options: finalOptions,
      steps: needFinal,
    },
  };
}

/** The judgement call, given by the caller: the judge service in the tool, a direct call in the probe. */
export type JudgeAsk = (request: LocateJudgeRequest) => Promise<Pick<JudgementResult, "answers" | "usage">>;

export type JudgedLocate = {
  answers: Array<LocateAnswer | null>;
  /** Requests made, and how many rounds they took (1, or 2 after a split). */
  calls: number;
  rounds: number;
  inputTokens: number;
};

/**
 * The first round asked: one request when the options fit, otherwise the
 * parts in parallel. Every step's answer is read back from it; a request
 * that fits whole is the whole answer.
 */
export async function judgeSplit(params: {
  shape: RoundShape;
  optionsPerStep: ReadonlyArray<readonly LocateCandidate[]>;
  ask: JudgeAsk;
}): Promise<JudgedLocate> {
  const { shape, ask } = params;
  const first = planFirstRound(shape, params.optionsPerStep);
  const results = await Promise.all(first.map((round) => ask(round.request)));
  let inputTokens = results.reduce((sum, result) => sum + (result.usage?.inputTokens ?? 0), 0); // secret-scan-ok: token counts
  const firstAnswers = results.map((result) => answersFromJudgement(result, shape.steps));
  if (first.length === 1) {
    return { answers: firstAnswers[0], calls: 1, rounds: 1, inputTokens };
  }
  const { settled, final } = planFinalRound(shape, first, firstAnswers);
  if (!final) {
    return { answers: settled, calls: first.length, rounds: 1, inputTokens };
  }
  const finalResult = await ask(final.request);
  inputTokens += finalResult.usage?.inputTokens ?? 0;
  const finalAnswers = answersFromJudgement(finalResult, shape.steps);
  return {
    answers: settled.map((answer, step) => (final.steps.includes(step) ? finalAnswers[step] : answer)),
    calls: first.length + 1,
    rounds: 2,
    inputTokens,
  };
}

/** Every step's answer: one request when the options fit, otherwise the parts in parallel and a final round. */
export async function judgeLocate(params: {
  steps: readonly LocateStep[];
  optionsPerStep: ReadonlyArray<readonly LocateCandidate[]>;
  page: LocatePage;
  tokenizerFamily: string;
  ask: JudgeAsk;
}): Promise<JudgedLocate> {
  return await judgeSplit({
    shape: locateShape(params.steps, params.page, params.tokenizerFamily),
    optionsPerStep: params.optionsPerStep,
    ask: params.ask,
  });
}
