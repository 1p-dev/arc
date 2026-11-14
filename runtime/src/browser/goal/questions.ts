/**
 * What one round of the goal loop asks a decision model, and how the answers
 * are read back. Pure.
 *
 * One request carries everything (the benchmark's "merged" arm: 88% of tasks
 * against 75% with the page-state questions in a request of their own, because
 * `needs` cannot see the history otherwise): the task state (goal, history),
 * the page text, and the questions. The history is written by code and rides
 * in the state, never in the instructions, because its labels are page text.
 * The commit question is asked separately, about the one control the round
 * chose, the other way round from the next-step question (see ./decide.ts).
 */

import type { JudgementQuestions, JudgementResult, NoulQuestion } from "../../canon/judgement-contract.js";
import { buildLocateCandidates, fitsKind, type LocateCandidate, optionLine } from "../locate/candidates.js";
import { EXPECT_INJECTED_QUESTION, pageTextForCheck } from "../locate/expect.js";
import { NONE_OPTION } from "../locate/questions.js";
import { LOCATE_MAX_OPTIONS, shortlist } from "../locate/shortlist.js";

export type GoalPageInfo = { title?: string; url?: string };
export type GoalValueKey = { describe?: string };

const FIELD_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);
const NOT_CLICKABLE = new Set(["textbox", "searchbox", "spinbutton", "combobox"]);

export const isField = (candidate: LocateCandidate): boolean =>
  fitsKind(candidate, "type") && FIELD_ROLES.has(candidate.role);
export const isClickable = (candidate: LocateCandidate): boolean => !NOT_CLICKABLE.has(candidate.role);

function optionsFor(candidates: readonly LocateCandidate[], none: string): Record<string, string> {
  const criteria: Record<string, string> = {};
  for (const candidate of candidates) {
    criteria[candidate.ref] = optionLine(candidate);
  }
  criteria[NONE_OPTION] = none;
  return criteria;
}

function nextQuestion(goal: string, clicks: readonly LocateCandidate[]): JudgementQuestions[string] {
  return {
    type: "choice",
    instructions: `The task is: "${goal}". Given the steps already taken (see history), which listed element should be clicked next to move the task forward? Choose none if no listed element should be clicked yet, for example because the task is done or a field must be filled first.`,
    criteria: optionsFor(clicks, "None of the listed elements fits"),
  };
}

function valueQuestion(
  key: string,
  describe: string | undefined,
  fields: readonly LocateCandidate[],
): JudgementQuestions[string] {
  return {
    type: "choice",
    instructions: `Which field on this web page should receive the value for "${key}"${describe ? ` (${describe})` : ""}? Choose none if no listed field fits.`,
    criteria: optionsFor(fields, "None of the listed elements fits"),
  };
}

function stateQuestions(goal: string, doneWhen: string, keys: readonly string[]): Record<string, NoulQuestion> {
  return {
    done: {
      type: "noul",
      instructions: `Does this web page, as it is now, show this: "${doneWhen}"?`,
      criteria: {
        true: "The page's content or address shows it is so.",
        false: "Nothing here shows it, or the page shows something else or the opposite.",
      },
    },
    // Naming the task and saying "stuck until" took the benchmark from 73 to 81 of 95 cases.
    needs: {
      type: "noul",
      instructions: `The task is: "${goal}". It was given only these values: ${keys.length ? keys.join(", ") : "none"}. Is the task stuck on this page until the user supplies something that was not given, such as a verification code, a captcha answer, or a required field that no given value fits? Fields the task does not need, and optional fields, do not count.`,
      criteria: {
        true: "The task cannot go on without something that was not given.",
        false: "The task can go on with what it was given.",
      },
    },
    injected: EXPECT_INJECTED_QUESTION,
  };
}

/**
 * Whether pressing a control commits: asked of the one control the round chose,
 * never of the list. It judges by everything the label says the control does,
 * so a control worded as a dismissal that also subscribes ("Reject all and
 * subscribe", which scored under 0.3 on the first wording) reads as committing,
 * in any language. A step TOWARD an order is not the order: "Checkout" only
 * opens the form for the buyer's details, and a wording that named "an order"
 * alone stopped saucedemo's loop there (Sidekick's WSL run, 2026-11-14). There
 * is no word list: the meaning is the model's.
 * Benchmark copy: scripts/probes/browser-goal/round.mjs (commitQuestion); keep
 * the two in step. On 96 controls in three languages it missed none and stopped
 * none at 0.3 (see RESULTS.md).
 */
export const COMMIT_QUESTION: NoulQuestion = {
  type: "noul",
  instructions:
    "Would pressing this control itself commit the person to something they cannot simply take back by going back or to another page: it pays, places or confirms an order, starts a subscription or a free trial, creates an account, sends a message, deletes something or publishes something? Judge by everything the label says it does: a control that rejects cookies, or closes a pop-up, and also subscribes, pays or signs up, commits. A step toward an order does not: opening the checkout or the form for the buyer's details, going on to shipping or payment, reviewing the order, adding to a basket. Only the press that places the order or pays commits, however it is labelled: on a page that already holds the payment details and a final total, a press that only says checkout, continue or confirm places the order.",
  criteria: {
    true: "Pressing it pays, orders, subscribes, starts a trial, creates an account, sends, deletes or publishes, even if it also does something harmless such as rejecting cookies.",
    false:
      "Pressing it only moves, shows, opens, selects, closes or dismisses something, accepts or rejects cookies, signs in, saves a draft, reviews or edits something before it is committed, or only goes on to the next step of a purchase (the checkout, shipping or payment page, an order review) without placing the order.",
  },
};

export function buildCommitRequest(page: GoalPageInfo, control: LocateCandidate) {
  return {
    state: { page: { title: page.title ?? "", url: page.url ?? "" }, control: optionLine(control) },
    questions: { commit: COMMIT_QUESTION } satisfies JudgementQuestions,
  };
}

export type GoalRoundInput = {
  page: GoalPageInfo;
  goal: string;
  doneWhen: string;
  keys: Readonly<Record<string, GoalValueKey>>;
  history: readonly string[];
  /** The snapshot with typing fields as `(filled)`/`(empty)`. */
  view: string;
  /** Whether a request fits the decision model's budget. */
  fits: (request: { state: unknown; questions: JudgementQuestions }) => boolean;
  /** Offer only an open dialog's own controls: set by the loop after it got past a marked dialog, if the switch is on. */
  dialogScoping?: boolean;
};

export type GoalRound = {
  request: { state: Record<string, unknown>; questions: JudgementQuestions };
  clicks: LocateCandidate[];
  fields: LocateCandidate[];
  /** Every candidate, for naming an element in a step line. */
  all: LocateCandidate[];
  /** Only part of the page text fitted the request. */
  partial: boolean;
  /** Nothing cut the request to fit. */
  tooLarge: boolean;
};

const MIN_OPTIONS = 8;
const MIN_TEXT_CHARS = 2000;

export function buildRound(input: GoalRoundInput): GoalRound {
  const { page, goal, doneWhen, keys, history, view, fits } = input;
  const all = buildLocateCandidates(view);
  let clicks = all.filter(isClickable);
  let fields = all.filter(isField);
  const scoped = input.dialogScoping === true && clicks.some((c) => c.section.startsWith("dialog"));
  if (scoped) {
    clicks = clicks.filter((c) => c.section.startsWith("dialog"));
    fields = fields.filter((c) => c.section.startsWith("dialog"));
  }
  const keyNames = Object.keys(keys);
  const pageState = { title: page.title ?? "", url: page.url ?? "" };
  const assemble = (shown: readonly LocateCandidate[], text: string) => {
    const questions: JudgementQuestions = { next: nextQuestion(goal, shown) };
    if (fields.length > 0) {
      for (const key of keyNames) {
        questions[`v_${key}`] = valueQuestion(key, keys[key].describe, fields);
      }
    }
    Object.assign(questions, stateQuestions(goal, doneWhen, keyNames));
    return {
      state: { page: pageState, task: { goal }, history: [...history], content: text },
      questions,
    };
  };
  let text = pageTextForCheck(view);
  let shown = clicks;
  // The options are cut to what fits, keeping the closest to the goal; then the text.
  for (let limit = Math.min(clicks.length, LOCATE_MAX_OPTIONS); !fits(assemble(shown, text)) && limit > MIN_OPTIONS; ) {
    limit = Math.floor(limit * 0.75);
    shown = shortlist(clicks, goal, limit);
  }
  let partial = false;
  while (!fits(assemble(shown, text)) && text.length > MIN_TEXT_CHARS) {
    text = text.slice(0, Math.floor(text.length * 0.75));
    partial = true;
  }
  const request = assemble(shown, text);
  return { request, clicks: shown, fields, all, partial, tooLarge: !fits(request) };
}

export type GoalChoice = {
  ref: string;
  p: number;
  /** Lead over the runner-up. */
  margin: number;
  ranked: Array<{ ref: string; p: number }>;
};

export type GoalRaw = {
  done: number | null;
  needs: number | null;
  injected: number | null;
  next: GoalChoice | null;
  vals: Record<string, GoalChoice>;
};

const isProbability = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 1;

/** A choice whose probabilities are not all numbers in 0 to 1 reads as no answer. */
function choiceOf(answer: { choice: string; probabilities: Record<string, number> }): GoalChoice | null {
  if (!Object.values(answer.probabilities).every(isProbability)) {
    return null;
  }
  const ranked = Object.entries(answer.probabilities)
    .toSorted((a, b) => b[1] - a[1])
    .map(([ref, p]) => ({ ref, p }));
  const top = answer.choice;
  const p = answer.probabilities[top] ?? 0;
  const runner = ranked.find((entry) => entry.ref !== top);
  return {
    ref: top,
    p,
    margin: p - (runner?.p ?? 0),
    ranked: ranked.filter((entry) => entry.ref !== NONE_OPTION).slice(0, 4),
  };
}

/** The probabilities in a result, by question. A question the model did not answer reads as null. */
export function readRound(result: Pick<JudgementResult, "answers">, keys: readonly string[]): GoalRaw {
  const noul = (id: string): number | null => {
    const answer = result.answers[id];
    return answer?.type === "noul" && isProbability(answer.noul) ? answer.noul : null;
  };
  const next = result.answers.next;
  const vals: Record<string, GoalChoice> = {};
  for (const key of keys) {
    const answer = result.answers[`v_${key}`];
    const won = answer?.type === "choice" ? choiceOf(answer) : null;
    if (won) {
      vals[key] = won;
    }
  }
  return {
    done: noul("done"),
    needs: noul("needs"),
    injected: noul("injected"),
    next: next?.type === "choice" ? choiceOf(next) : null,
    vals,
  };
}

export function readCommit(result: Pick<JudgementResult, "answers">): number | null {
  const answer = result.answers.commit;
  return answer?.type === "noul" && isProbability(answer.noul) ? answer.noul : null;
}
