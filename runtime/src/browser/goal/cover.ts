/**
 * Getting past what covers a control. Pure.
 *
 * When the loop has chosen a control and something else sits on top of it
 * (browser/cover.ts), it asks one more question, about the covering element's
 * own controls only and whatever the goal is: which of them gets past it. The
 * benchmark's real-banner test (scripts/probes/browser-goal/RESULTS.md,
 * 2026-11-14) found this took 46% of banner tasks to 79%, and 86% on seven
 * sites it was not built on, where dialog scoping alone took them to 23% by
 * stopping unsure. A banner that covers nothing is never touched.
 */

import type { JudgementQuestions, JudgementResult } from "../../canon/judgement-contract.js";
import { buildLocateCandidates, type LocateCandidate, optionLine } from "../locate/candidates.js";
import { EXPECT_INJECTED_QUESTION, pageTextForCheck } from "../locate/expect.js";
import { NONE_OPTION } from "../locate/questions.js";
import { isClickable, type GoalPageInfo } from "./questions.js";
import { structuralValues } from "./view.js";

/** The covering element's own snapshot, as the browser gave it. */
export type GoalCover = { covered: false } | { covered: true; dialog: boolean; snapshot: string };

/** Overlays one call may get past: a second layer is common, a tenth is a trap. */
export const GOAL_MAX_DISMISSALS = 3;
/** The controls that dismiss it must carry this much of the answer, together, to be pressed. */
export const GOAL_DISMISS_THRESHOLD = 0.6;
/** Options one dismissal question lists: an overlay has a handful of controls. */
const MAX_OVERLAY_OPTIONS = 60;
/** The overlay's text, cut to what a banner needs. */
const MAX_OVERLAY_TEXT_CHARS = 12_000;

/**
 * Frank's order for a consent banner (2026-11-14): only the necessary cookies
 * first, then rejecting, and accepting everything only when neither is
 * offered. Any other overlay: the control that closes or dismisses it.
 */
export const DISMISS_INSTRUCTIONS =
  "A pop-up, banner or dialog is open in front of the page. Which listed control gets past it? If it asks for consent to cookies or tracking, choose in this order: the control that allows only the necessary ones; otherwise the control that rejects or declines the rest; and a control that accepts everything only if neither of those is listed. A control that only opens settings or more choices, or that pays, subscribes or signs in, does not get past it: do not choose it. If it is not a consent request, choose the control that closes or dismisses it. Choose none if none of them gets past it.";

/**
 * The second try, when nothing in the first order was chosen: accepting is
 * allowed now ("accept only if neither gets past it"). A control that pays,
 * subscribes or signs in never gets past an overlay.
 */
export const DISMISS_ACCEPT_INSTRUCTIONS =
  "A pop-up, banner or dialog is open in front of the page. Which listed control gets past it, by closing it, accepting it or rejecting it? If a control that allows only the necessary cookies, or one that rejects, is listed and gets past it, prefer it to one that accepts everything. A control that pays, subscribes or signs in does not get past it: do not choose it. Choose none if none of them gets past it.";

/** The order the questions are asked in: each only when the one before chose nothing. */
export const DISMISS_QUESTIONS = [DISMISS_INSTRUCTIONS, DISMISS_ACCEPT_INSTRUCTIONS] as const;

export type DismissRound = {
  request: { state: Record<string, unknown>; questions: JudgementQuestions };
  options: LocateCandidate[];
};

/**
 * The question about an overlay's controls, or null when it offers none. A
 * control already pressed to get past this overlay did not get past it, so the
 * next dismissal offers the next one (which is how "accept" comes last).
 */
export function buildDismissRound(
  page: GoalPageInfo,
  cover: Extract<GoalCover, { covered: true }>,
  pressed: ReadonlySet<string>,
): DismissRound | null {
  const view = structuralValues(cover.snapshot);
  const options = buildLocateCandidates(view)
    .filter(isClickable)
    .filter((candidate) => !pressed.has(candidate.label))
    .slice(0, MAX_OVERLAY_OPTIONS);
  if (options.length === 0) {
    return null;
  }
  const criteria: Record<string, string> = {};
  for (const option of options) {
    criteria[option.ref] = optionLine(option);
  }
  criteria[NONE_OPTION] = "None of the listed controls gets past it";
  return {
    request: {
      state: {
        page: { title: page.title ?? "", url: page.url ?? "" },
        overlay: pageTextForCheck(view).slice(0, MAX_OVERLAY_TEXT_CHARS),
      },
      questions: {
        dismiss: { type: "choice", instructions: DISMISS_INSTRUCTIONS, criteria },
        // An overlay is page text too, and a pop-up is the likeliest place for text aimed at the reader.
        injected: EXPECT_INJECTED_QUESTION,
      },
    },
    options,
  };
}

/** The same question under other instructions: the second try, which allows accepting. */
export function withDismissInstructions(round: DismissRound, instructions: string): DismissRound["request"] {
  const question = round.request.questions.dismiss;
  return {
    ...round.request,
    questions: { ...round.request.questions, dismiss: { ...question, instructions } as typeof question },
  };
}

/** The probability that the overlay speaks to its reader, when the model answered it. */
export function readInjected(result: Pick<JudgementResult, "answers">): number | null {
  const answer = result.answers.injected;
  return answer?.type === "noul" && typeof answer.noul === "number" && answer.noul >= 0 && answer.noul <= 1
    ? answer.noul
    : null;
}

/** The best control to press and how much of the answer the controls together carry, or null with no answer. */
export function readDismissal(result: Pick<JudgementResult, "answers">): { ref: string | null; total: number } | null {
  const answer = result.answers.dismiss;
  if (answer?.type !== "choice") {
    return null;
  }
  const ranked = Object.entries(answer.probabilities)
    .filter(([ref, p]) => ref !== NONE_OPTION && typeof p === "number" && p >= 0 && p <= 1)
    .toSorted((a, b) => b[1] - a[1]);
  const total = ranked.reduce((sum, [, p]) => sum + p, 0);
  const best = ranked[0]?.[0];
  return { ref: best && total >= GOAL_DISMISS_THRESHOLD ? best : null, total };
}
