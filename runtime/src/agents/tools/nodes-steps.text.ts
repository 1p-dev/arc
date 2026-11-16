/**
 * What an `input_steps` call reads back as: one line a step (delivered, failed, not sent or not run, with the
 * reason), where it stopped and what to do about it, then the check and the snapshot as a single action carries
 * them. Pure.
 *
 * The answer to a stop is always to look again, never to send the whole list again: the steps before the stop
 * were delivered, and sending them a second time is how one order becomes two.
 */

import type { LocateCandidate } from "../../browser/locate/candidates.js";
import type { LocateDecision } from "../../browser/locate/decide.js";
import {
  describeElementFind,
  describeFoundElement,
  describeSidekickAction,
  describeSidekickVerify,
  describeUiSnapshot,
  SIDEKICK_CONFIRMED_EFFECT,
  type SidekickActionResult,
  type SidekickElement,
  type SidekickStepCheck,
  type SidekickUiSnapshot,
} from "./nodes-control.js";
import type { InputStep } from "./nodes-input.read.js";
import { describeWindowRow, type SidekickWindowRow, type WindowStop } from "./nodes-steps.windows.js";

export type InputStepOutcome =
  | { kind: "delivered"; action: SidekickActionResult; found?: SidekickElement; via?: string }
  | { kind: "failed"; reason: string; found?: SidekickElement }
  | { kind: "not-sent"; reason: string }
  | { kind: "not-run" };

/** A step's own value as text, for the line that names it. */
function said(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

/** What the step names, in a line: `click "the Save button"`, `type Edit "Name"`, `replace s1:3`, `key ctrl+s`. */
export function describeInputStep(step: InputStep): string {
  const { target, verbParams } = step;
  const verb = step.kind === "type" && verbParams.replace === true ? "replace" : step.kind;
  switch (target.by) {
    case "words":
      return `${verb} "${target.words}"`;
    case "label":
      return `${verb} ${describeElementFind(target.find)}`;
    case "token":
      return `${verb} ${target.token}`;
    case "window":
      if (step.kind === "key") {
        return `key ${said(verbParams.keys)}`;
      }
      if (step.kind === "scroll") {
        return verbParams.dx === undefined ? `scroll dy ${said(verbParams.dy)}` : `scroll dx ${said(verbParams.dx)}`;
      }
      if (step.kind === "click") {
        const inCapture = typeof verbParams.capture === "string" ? ` of ${verbParams.capture}` : "";
        return `click (${said(verbParams.x)}, ${said(verbParams.y)})${inCapture}`;
      }
      return step.kind;
  }
}

function stepLine(step: InputStep, outcome: InputStepOutcome): string {
  const n = step.index + 1;
  switch (outcome.kind) {
    case "delivered": {
      const found = outcome.found
        ? `${describeFoundElement(outcome.found)}${outcome.via ? ` ${outcome.via}` : ""}; `
        : "";
      return `${n}. ${found}${describeSidekickAction(outcome.action, { followUpAsked: true })}`;
    }
    case "failed":
      return `${n}. ${describeInputStep(step)}: failed, ${outcome.reason}`;
    case "not-sent":
      return `${n}. ${describeInputStep(step)}: not sent, ${outcome.reason}`;
    case "not-run":
      return `${n}. ${describeInputStep(step)}: not run.`;
  }
}

/** How a find in words was settled, after the element it found: `for "the Save button" (its label matched exactly)`. */
export function locatedVia(words: string, decision: Extract<LocateDecision, { kind: "act" }>, model?: string): string {
  const how =
    decision.via === "exact"
      ? "its label matched exactly"
      : `${model ?? decision.via}${decision.p !== undefined ? `, ${decision.p.toFixed(2)}` : ""}`;
  return `for "${words}" (${how})`;
}

function optionList(options: ReadonlyArray<{ candidate: LocateCandidate; p?: number }>): string {
  return options
    .map(
      ({ candidate, p }) =>
        `${candidate.role} "${candidate.label}" (${candidate.ref})${p === undefined ? "" : ` ${p.toFixed(2)}`}`,
    )
    .join("; ");
}

/** A find in words with no one clear element: nothing was sent, and the closest elements are named with tokens. */
export function unclearFindReason(
  words: string,
  decision: Exclude<LocateDecision, { kind: "act" }>,
  locatorReason?: string,
): string {
  const head =
    decision.kind === "none"
      ? `nothing in the window matches "${words}", so nothing was sent.`
      : `no one element clearly matches "${words}", so nothing was sent.`;
  const closest = decision.options.length > 0 ? ` Closest: ${optionList(decision.options)}.` : "";
  const why = locatorReason ? ` The locator could not answer: ${locatorReason}.` : "";
  const next =
    decision.options.length > 0
      ? " Pass the one you mean as element, or name it in the window's own words."
      : " ui_snapshot the window to see what it holds.";
  return `${head}${closest}${why}${next}`;
}

/** Why a click that is not the last step was not pressed. */
export function commitStopReason(answer: { commits: string } | { unchecked: string }): string {
  const rule = "A step that may commit runs only as the last step of a list: send it on its own, or last.";
  return "commits" in answer
    ? `${answer.commits}, so it was not pressed. ${rule}`
    : `it could not be checked that it does not commit (${answer.unchecked}), so it was not pressed. ${rule}`;
}

/** Why no step was sent while the window stood as it does (`windowInFront`). */
export function windowInFrontReason(stop: WindowStop): string {
  switch (stop.kind) {
    case "dialog":
      return `a dialog, ${describeWindowRow(stop.window)}, is open over this window, so nothing was sent: answer it first. It is shown below.`;
    case "owned":
      return `${describeWindowRow(stop.window)}, a window this one owns, is in front of it, so nothing was sent: close it, or send these steps to it. It is shown below.`;
    case "disabled":
      return "this window takes no input right now, which is how Windows marks a window under a dialog, so nothing was sent. The dialog is not in the window list (it may have no title): take a screen_capture to see it, and answer it first.";
    case "same-app":
      return `another window of this app, ${describeWindowRow(stop.window)}, is in front of this one, so nothing was sent. If it is a dialog, answer it first; if it is only a tool window, close it or send these steps to that window. It is shown below.`;
  }
}

export function newWindowReason(window: SidekickWindowRow): string {
  return `a new window of this app appeared, ${describeWindowRow(window)}: deal with it first. It is shown below.`;
}

export type InputStepsReport = {
  steps: readonly InputStep[];
  outcomes: readonly InputStepOutcome[];
  check?: SidekickStepCheck;
  checkAsked: boolean;
  checkUnrun?: string;
  snapshot?: SidekickUiSnapshot;
  /** The rows the snapshot shows: `snapshotRowsFor` of the call's `maxElements`. */
  snapshotRows?: number;
  snapshotAsked: boolean;
  snapshotUnrun?: string;
  dialog?: { window: SidekickWindowRow; snapshot?: SidekickUiSnapshot; unread?: string };
  notes: readonly string[];
};

/** The whole result of a list, as the agent reads it. */
export function describeInputSteps(report: InputStepsReport): string {
  const { steps, outcomes } = report;
  const blocks: string[] = [
    steps.map((step, index) => stepLine(step, outcomes[index] ?? { kind: "not-run" })).join("\n"),
  ];
  const stoppedAt = outcomes.findIndex((outcome) => outcome.kind !== "delivered");
  if (stoppedAt >= 0) {
    const rest = steps.length - stoppedAt - (outcomes[stoppedAt]?.kind === "failed" ? 1 : 0);
    const notRun = rest > 0 ? `${rest} step${rest === 1 ? "" : "s"} did not run. ` : "";
    blocks.push(
      `Stopped at step ${stoppedAt + 1}. ${notRun}Look at the window again before acting, and send only what is still to do, never the whole list again.`,
    );
  }
  if (report.check) {
    const { result, predicate } = report.check;
    const said = describeSidekickVerify(result, predicate, { snapshotFollows: report.snapshot !== undefined });
    blocks.push(`Check ${said}`);
  } else if (report.checkAsked && stoppedAt >= 0) {
    blocks.push("Did not check, because not every step ran.");
  }
  const unrun = [
    report.checkUnrun ? `the check could not be run (${report.checkUnrun})` : "",
    report.snapshotUnrun ? `the snapshot could not be taken (${report.snapshotUnrun})` : "",
  ].filter(Boolean);
  if (unrun.length > 0) {
    blocks.push(
      `${unrun.join(" and ")}; what was delivered stands, so look again rather than sending it a second time.`,
    );
  }
  if (report.snapshot) {
    blocks.push(describeUiSnapshot(report.snapshot, report.snapshotRows));
  }
  if (report.dialog) {
    const named = `${describeWindowRow(report.dialog.window)}, the window the steps stopped for`;
    blocks.push(
      report.dialog.snapshot
        ? `${named}:\n\n${describeUiSnapshot(report.dialog.snapshot)}`
        : `${named}, could not be read (${report.dialog.unread ?? "no reason given"}); ui_snapshot it.`,
    );
  }
  blocks.push(...report.notes);
  const unproven = outcomes.some(
    (outcome) => outcome.kind === "delivered" && outcome.action.effect.toLowerCase() !== SIDEKICK_CONFIRMED_EFFECT,
  );
  if (unproven && !report.checkAsked && !report.snapshotAsked) {
    blocks.push("What was delivered is not proven: verify with ui_verify or ui_snapshot before relying on it.");
  }
  return blocks.join("\n\n");
}
