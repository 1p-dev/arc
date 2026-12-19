/**
 * Finding the element each step of `input_steps` acts on, just before it runs, and asking the commit question
 * about a click that is not the last step (`nodes-steps.ts` runs the list).
 *
 * A step named in words or by `{role, label}` is found in a fresh read of the window, so a field that appears
 * after an earlier step is found. One read serves the next steps while nothing since may have changed the
 * window: a type the computer confirmed read its value back and pressed nothing, and a replace written to a plain
 * text field set a value through that field alone. A read kept across a replace finds only the field for another
 * replace: a click or typed keys are found in a fresh read, and a find that the kept read answers with no
 * element or several is read again before it is refused. A click before the last step is always found, and asked
 * whether it commits, in a fresh read of the whole window. Every step named in words from here on is located in
 * one call against a read, and located again only when the window is read again.
 */

import type { LocateCandidate, LocateKind } from "../../browser/locate/candidates.js";
import type { LocateDecision } from "../../browser/locate/decide.js";
import type { LocateOutcome } from "../../browser/locate/locate.runtime.js";
import type { LocatePage, LocateStep } from "../../browser/locate/questions.js";
import {
  findElementMatches,
  parseUiSnapshotPayload,
  pickFoundElement,
  SIDEKICK_FIND_MAX_ELEMENTS,
  type SidekickElement,
  type SidekickElementFind,
  sidekickFindNoMatchText,
  sidekickFindSeveralText,
  type SidekickLegTiming,
  type SidekickStepLeg,
  type SidekickUiSnapshot,
  slowLegSentence,
  UI_SNAPSHOT_COMMAND,
  uiSnapshotParams,
} from "./nodes-control.js";
import type { InputStep } from "./nodes-input.read.js";
import {
  type CommitAnswer,
  desktopCandidate,
  desktopCandidates,
  plainTextField,
  type SidekickSnapshotMemory,
  windowContent,
} from "./nodes-steps.locate.js";
import { commitStopReason, locatedVia, unclearFindReason } from "./nodes-steps.text.js";

export type StepFinderDeps = {
  /** The browser locator over a window's elements (`nodes-steps.locate.ts`). */
  locate: (steps: LocateStep[], candidates: LocateCandidate[], page: LocatePage) => Promise<LocateOutcome>;
  /** The goal loop's commit question about one control (`browser-tool.locate.gates.ts`). */
  commits: (page: { title?: string; url?: string }, control: LocateCandidate) => Promise<CommitAnswer>;
  memory: SidekickSnapshotMemory;
  nodeId: string;
  now: () => number;
};

/** One timed node call of the list, counted against the step it ran for. */
export type StepLeg = (
  command: string,
  params: Record<string, unknown>,
  leg: SidekickStepLeg,
  step?: InputStep,
) => Promise<{ payload: unknown; timing: SidekickLegTiming }>;

/** What a step acts on once its element is settled, or why it is not sent. */
export type PreparedStep = { handle?: string; found?: SidekickElement; via?: string } | { notSent: string };

/**
 * The last read of the target, and whether a step since may have changed the window. `keptAfterWrite` marks a read
 * that stands only because every step since wrote a value into a plain text field (a replace): such a read finds
 * only the field for another replace, never a control to press or a field to type keys into.
 */
type Look = {
  snapshot: SidekickUiSnapshot;
  full: boolean;
  mayHaveChanged: boolean;
  actedSince: boolean;
  keptAfterWrite: boolean;
};

type Located = { decision: LocateDecision; model?: string; reason?: string };

const isReplace = (step: InputStep): boolean => step.kind === "type" && step.verbParams.replace === true;

/** Whether a read stopped at the lookup's cap, so an element past it was never seen. */
const capped = (snapshot: SidekickUiSnapshot): boolean =>
  snapshot.elements.length >= SIDEKICK_FIND_MAX_ELEMENTS ||
  (snapshot.totalElementCount ?? 0) > snapshot.elements.length;

function noMatchReason(
  find: SidekickElementFind,
  snapshot: SidekickUiSnapshot,
  matches: readonly SidekickElement[],
): string {
  return matches.length === 0
    ? sidekickFindNoMatchText({ find, snapshot })
    : sidekickFindSeveralText({ find, matches });
}

export function createStepFinder(input: {
  steps: readonly InputStep[];
  window: string | number;
  /** The window's title, from the listing when it showed the window. */
  title?: string;
  deps: StepFinderDeps;
  leg: StepLeg;
  note: (sentence: string | null | undefined) => void;
  /** How long each locate call and each commit question took, for the result's details. */
  locateMs: number[];
  commitMs: number[];
}) {
  const { steps, window, deps, leg, note } = input;
  // Written from inside the helpers below, so held in an object the type checker does not narrow.
  const state: { look?: Look } = {};
  const located = new Map<number, Located>();
  const page = (): { title: string; url: string } => ({
    title: input.title ?? state.look?.snapshot.window.title ?? "",
    url: "",
  });

  const takeLook = async (step: InputStep, full: boolean, query?: string): Promise<Look> => {
    const shot = await leg(
      UI_SNAPSHOT_COMMAND,
      { window, ...uiSnapshotParams({ query: full ? undefined : query, maxElements: SIDEKICK_FIND_MAX_ELEMENTS }) },
      "find",
      step,
    );
    note(slowLegSentence(shot.timing));
    const snapshot = parseUiSnapshotPayload(shot.payload);
    deps.memory.remember(deps.nodeId, snapshot);
    located.clear();
    const taken: Look = { snapshot, full, mayHaveChanged: false, actedSince: false, keptAfterWrite: false };
    state.look = taken;
    return taken;
  };

  /** Every step from `from` on that names its element in words, located at once against `current`. */
  const locateFrom = async (from: number, current: Look): Promise<void> => {
    const pending = steps.filter((step) => step.index >= from && step.target.by === "words");
    const began = deps.now();
    try {
      const outcome = await deps.locate(
        pending.map((step) => ({
          kind: step.kind as LocateKind,
          find: step.target.by === "words" ? step.target.words : "",
        })),
        desktopCandidates(current.snapshot),
        { ...page(), content: windowContent(current.snapshot) },
      );
      note(outcome.note);
      pending.forEach((step, position) => {
        located.set(step.index, {
          decision: outcome.decisions[position] ?? { kind: "unsure", options: [] },
          ...(outcome.model ? { model: outcome.model } : {}),
          ...(outcome.reason ? { reason: outcome.reason } : {}),
        });
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      for (const step of pending) {
        located.set(step.index, { decision: { kind: "unsure", options: [] }, reason });
      }
    } finally {
      input.locateMs.push(deps.now() - began);
    }
  };

  /** A click before the last step, which is asked whether it commits before it is sent. */
  const commitGated = (step: InputStep): boolean => step.kind === "click" && step.index < steps.length - 1;

  /**
   * The last read, when it was of the whole window and no step since may have changed it. A read kept across a
   * value write serves only another replace: a click is found in a fresh one, so nothing is pressed on a read a
   * write may have redrawn, and so is typed text, which on a field that has gone may type into whatever has the
   * keyboard. A click that is asked whether it commits is never found in an earlier read, kept or not: it is
   * found, and asked about, in a fresh read of the whole window.
   */
  const reusable = (step: InputStep): Look | undefined => {
    const look = state.look;
    if (!look?.full || look.mayHaveChanged || commitGated(step)) {
      return undefined;
    }
    return look.keptAfterWrite && !isReplace(step) ? undefined : look;
  };

  /**
   * Whether a replace by `{role, label}` reads the whole window, rather than a query's slice, so that the
   * replaces named by find straight after it can be served by the same read: the run of replaces ends at the
   * first step that is not one, which would not be served by a read kept across a write.
   */
  const wholeServesLater = (step: InputStep): boolean => {
    if (!isReplace(step)) {
      return false;
    }
    for (const later of steps.slice(step.index + 1)) {
      if (!isReplace(later)) {
        return false;
      }
      if (later.target.by === "words" || later.target.by === "label") {
        return true;
      }
    }
    return false;
  };

  /** The element a step acts on, found now, and the commit question when it is a click before the last step. */
  const prepare = async (step: InputStep, fresh: boolean): Promise<PreparedStep> => {
    let found: SidekickElement | undefined;
    let via: string | undefined;
    let candidate: LocateCandidate | undefined;
    // The element token this step will send; a step by token already carries its own.
    let handle: string | undefined;
    const { target } = step;
    if (target.by === "words") {
      let current = (!fresh && reusable(step)) || (await takeLook(step, true));
      if (!located.has(step.index)) {
        await locateFrom(step.index, current);
      }
      let answer = located.get(step.index);
      // Typing can open a list or enable a button: before giving up on a step, read once more if anything acted.
      if (answer?.decision.kind !== "act" && current.actedSince) {
        current = await takeLook(step, true);
        await locateFrom(step.index, current);
        answer = located.get(step.index);
      }
      const decision = answer?.decision ?? { kind: "unsure" as const, options: [] };
      if (decision.kind !== "act") {
        return { notSent: unclearFindReason(target.words, decision, answer?.reason) };
      }
      candidate = decision.candidate;
      found = current.snapshot.elements.find((element) => element.token === decision.candidate.ref);
      via = locatedVia(target.words, decision, answer?.model);
      handle = decision.candidate.ref;
    } else if (target.by === "label") {
      // A click that is asked whether it commits needs its section and neighbours, which a query-scoped read drops.
      // A replace just before more replaces named by find reads the whole window, so they can be served by it.
      const { label } = target.find;
      const gated = commitGated(step);
      const widened = !gated && label !== undefined && wholeServesLater(step);
      const whole = !label || gated || widened;
      const kept = fresh ? undefined : reusable(step);
      let current = kept ?? (await takeLook(step, whole, label));
      let matches = findElementMatches(current.snapshot.elements, target.find);
      found = pickFoundElement(matches, target.find);
      // A read kept from before a step never decides a refusal: what that step did may have shown or renamed it.
      if (!found && kept?.actedSince) {
        current = await takeLook(step, whole, label);
        matches = findElementMatches(current.snapshot.elements, target.find);
        found = pickFoundElement(matches, target.find);
      }
      // A whole read stops at the lookup's cap, which a query's slice of a big window does not reach: read the
      // slice before refusing, as a step that was never widened would have.
      if (!found && widened && current.full && capped(current.snapshot)) {
        current = await takeLook(step, false, label);
        matches = findElementMatches(current.snapshot.elements, target.find);
        found = pickFoundElement(matches, target.find);
      }
      if (!found) {
        return { notSent: noMatchReason(target.find, current.snapshot, matches) };
      }
      candidate = desktopCandidate(current.snapshot, found);
      handle = found.token;
    } else if (target.by === "token") {
      const held = deps.memory.elementFor(deps.nodeId, target.token, String(window));
      if (held) {
        found = held.element;
        candidate = desktopCandidate(held.snapshot, held.element);
      }
    }
    // A click on a point has no element to ask about: the agent chose the point from what it saw, as a single
    // input_click by x and y is, so it is sent as given. The commit question is for elements.
    if (step.kind === "click" && step.index < steps.length - 1 && target.by !== "window") {
      if (!candidate) {
        return {
          notSent: `element ${target.by === "token" ? target.token : ""} is in no snapshot this run has read, so it could not be checked that it does not commit, and it was not pressed. Name it with find, or make it the last step.`,
        };
      }
      const began = deps.now();
      const answer = await deps.commits(page(), candidate);
      input.commitMs.push(deps.now() - began);
      if (answer) {
        return { notSent: commitStopReason(answer) };
      }
    }
    return { ...(handle ? { handle } : {}), ...(found ? { found } : {}), ...(via ? { via } : {}) };
  };

  /**
   * A step was delivered: whether the last read still stands for the next step's find.
   *
   * Typed keys the computer read back pressed nothing else. A replace is a value written through the element it
   * names, so it cannot land in another field: into a plain text field it leaves the window as read even when
   * the computer could not read it back (Windows answers every such write `unverifiable`), and the read is kept
   * for the next field to type into. Into anything else it may choose an option and change the window.
   */
  const acted = (step: InputStep, effect: string, element?: SidekickElement): void => {
    const look = state.look;
    if (!look) {
      return;
    }
    const answered = effect.toLowerCase();
    const replace = isReplace(step);
    const confirmedType = step.kind === "type" && !replace && answered === "confirmed";
    const plainWrite =
      replace &&
      (answered === "confirmed" || answered === "unverifiable") &&
      element !== undefined &&
      look.snapshot.elements.some((row) => row.token === element.token) &&
      plainTextField(look.snapshot, element);
    look.mayHaveChanged ||= !(confirmedType || plainWrite);
    look.keptAfterWrite ||= plainWrite;
    look.actedSince = true;
  };

  return { prepare, acted };
}
