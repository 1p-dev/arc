/**
 * Whether a locate acts on its answer, and what the agent reads back. Pure.
 *
 * A wrong click is recoverable, because the agent sees what was pressed in the
 * result, so the thresholds are set by what a step costs, not by driving wrong
 * clicks to zero (operator ruling 4, 2026-11-02). Below the threshold nothing
 * is sent and the agent gets the closest elements, one line each, to pass as
 * a ref. Irreversible actions keep their usual confirmation rules.
 */

import type { HelperKind } from "../../agents/routing/helper-model.js";
import type { LocateCandidate, LocateKind } from "./candidates.js";
import { NONE_OPTION, type LocateAnswer, type LocateStep } from "./questions.js";
import { closest } from "./shortlist.js";

/**
 * The probability a model's choice must reach before the element is acted on.
 * Judgement: Jev 1.13 made no wrong click at any threshold over 97 steps, and
 * 0.3 cost the fewest extra turns (0.03 a step). Chat: Haiku acted on 97 of 97
 * steps at 0.6 with one wrong click, which came at 0.93, so a higher bar only
 * adds abstains. Both from scripts/probes/browser-locate, 2026-11-02.
 */
export const LOCATE_ACT_THRESHOLD: Record<HelperKind, number> = { judgement: 0.3, chat: 0.6 };

/** Elements an unsure reply names. */
export const LOCATE_CLOSEST_SHOWN = 5;

export type LocateVia = "exact" | HelperKind;

export type LocateDecision =
  | { kind: "act"; candidate: LocateCandidate; p?: number; via: LocateVia }
  | { kind: "unsure"; options: Array<{ candidate: LocateCandidate; p?: number }> }
  | { kind: "none"; options: Array<{ candidate: LocateCandidate; p?: number }> };

function optionsFrom(
  answer: LocateAnswer | null,
  candidates: readonly LocateCandidate[],
  step: LocateStep,
): Array<{ candidate: LocateCandidate; p?: number }> {
  const byRef = new Map(candidates.map((candidate) => [candidate.ref, candidate]));
  const fromModel = (answer?.ranked ?? []).flatMap((entry) => {
    const candidate = byRef.get(entry.ref);
    return candidate ? [{ candidate, p: entry.p }] : [];
  });
  if (fromModel.length >= LOCATE_CLOSEST_SHOWN) {
    return fromModel.slice(0, LOCATE_CLOSEST_SHOWN);
  }
  // Fill up from the words, so a chat model's single answer or no answer at
  // all still leaves the agent something to choose from.
  const named = new Set(fromModel.map((entry) => entry.candidate.ref));
  const lexical = closest(candidates, step.find, LOCATE_CLOSEST_SHOWN)
    .filter((candidate) => !named.has(candidate.ref))
    .map((candidate) => ({ candidate }));
  return [...fromModel, ...lexical].slice(0, LOCATE_CLOSEST_SHOWN);
}

/**
 * A stricter bar a caller may set: the choice at `p` or more AND `margin` ahead of the runner-up. Sidekick's
 * desktop steps set the goal loop's (0.6 and 0.1), the bar its desk bench ran on, because a step there runs
 * unseen before the next one.
 */
export type LocateClearWinner = { p: number; margin: number };

/** How far the choice leads the next element the model ranked; a chat answer names no runner-up. */
function leadOf(answer: LocateAnswer): number {
  const runnerUp = answer.ranked.find((entry) => entry.ref !== answer.ref)?.p ?? 0;
  return answer.p - runnerUp;
}

/** What to do with one step's answer from the model that answered it. */
export function decideStep(
  answer: LocateAnswer | null,
  candidates: readonly LocateCandidate[],
  step: LocateStep,
  route: HelperKind,
  clear?: LocateClearWinner,
): LocateDecision {
  const threshold = LOCATE_ACT_THRESHOLD[route];
  if (answer && answer.p >= threshold) {
    if (answer.ref === NONE_OPTION) {
      return { kind: "none", options: optionsFrom(answer, candidates, step) };
    }
    const candidate = candidates.find((entry) => entry.ref === answer.ref);
    // Written so that a probability that is not a number is not clear.
    const isClear = !clear || (answer.p >= clear.p && leadOf(answer) >= clear.margin);
    if (candidate && isClear) {
      return { kind: "act", candidate, p: answer.p, via: route };
    }
  }
  return { kind: "unsure", options: optionsFrom(answer, candidates, step) };
}

const PAST: Record<LocateKind, string> = { click: "clicked", type: "typed into", select: "selected in" };
const LABEL_SHOWN = 60;

/** An element as the agent reads it: `e23 button "Continue to payment"`. */
export function describeTarget(candidate: LocateCandidate): string {
  const label =
    candidate.label.length > LABEL_SHOWN ? `${candidate.label.slice(0, LABEL_SHOWN - 1)}…` : candidate.label;
  return `${candidate.ref} ${candidate.role} "${label}"`;
}

function optionList(options: ReadonlyArray<{ candidate: LocateCandidate; p?: number }>): string {
  return options
    .map((option) => `${describeTarget(option.candidate)}${option.p !== undefined ? ` (${option.p.toFixed(2)})` : ""}`)
    .join("; ");
}

/** The line a step that acted leaves in the result. */
export function actedLine(
  step: LocateStep,
  decision: Extract<LocateDecision, { kind: "act" }>,
  model?: string,
): string {
  const how =
    decision.via === "exact"
      ? "its label matched exactly"
      : `${model ?? decision.via}${decision.p !== undefined ? `, ${decision.p.toFixed(2)}` : ""}`;
  return `${PAST[step.kind]} ${describeTarget(decision.candidate)} for "${step.find}" (${how})`;
}

/** The closest elements, and what the agent can do instead. */
function insteadOf(decision: Exclude<LocateDecision, { kind: "act" }>): string {
  return decision.options.length > 0
    ? ` Closest: ${optionList(decision.options)}. Pass one as ref, or take a snapshot.`
    : " Take a snapshot to look.";
}

/** The line a step that did not act leaves, with what the agent can do instead. */
export function stoppedLine(step: LocateStep, decision: Exclude<LocateDecision, { kind: "act" }>): string {
  const nothing = `nothing was ${PAST[step.kind]}`;
  return decision.kind === "none"
    ? `Nothing on the page matches "${step.find}", so ${nothing}.${insteadOf(decision)}`
    : `Not sure which element "${step.find}" means, so ${nothing}.${insteadOf(decision)}`;
}

/**
 * The line a step leaves when something else was pressed to reach its element (what covered it) and the element
 * was then not found again: that press landed, so the line never says nothing was done, only that the step's own
 * action was not made again, and why.
 */
export function notAgainLine(step: LocateStep, decision: Exclude<LocateDecision, { kind: "act" }>): string {
  const why =
    decision.kind === "none"
      ? "nothing on the page as it is now matches it"
      : "on the page as it is now, it is not clear which element it means";
  return `"${step.find}" was not ${PAST[step.kind]} again: ${why}.${insteadOf(decision)}`;
}
