/**
 * `input_steps`: several input actions on one Sidekick window in one call, with guards
 * (private-repo/1p/plans/sidekick/sections/06-step-cost.md, step 3; the operator's go, 2026-11-14).
 *
 * Composed in the gateway tool from the verbs every companion already serves, like the rest of section 06. The
 * steps run in order, each one's element found just before it runs (`nodes-steps.find.ts`), and the list stops,
 * before anything more is sent:
 *
 * - at the first step that fails, is refused, or comes back not delivered, never retrying one, except once for
 *   a stale token on a step named by find, which the computer checks before delivering anything;
 * - before a step whose element no one element clearly answers;
 * - before a click on an element that would commit (pay, order, send, delete or publish), or that cannot be
 *   checked, unless it is the last step; a click on a point (x and y, in window pixels or a capture's) has no
 *   element to ask about and is sent as given, as a single input_click by point is;
 * - before any step while a dialog or a window the target owns stands in front of it (another window of the same
 *   app, where the computer does not say which window owns which), or after a step that opened a new one, which
 *   comes back with its snapshot (`nodes-steps.windows.ts`).
 *
 * Every step but the last is sent `batched` to a computer that advertises it, which tells it another action
 * follows at once: on a Mac the action's answer then waits less for a window it opened, which the next listing
 * sees anyway. Pacing only, so a computer that does not advertise it is simply not sent it.
 *
 * A step needing a param this computer's Sidekick is too old for (`replace`, `dragPath`) refuses the whole list
 * before anything is sent (`nodes-sidekick-older.ts`).
 *
 * The node calls go through `deps`, so the order and every stop are tested without a computer.
 */

import {
  isSidekickStaleElementRefusal,
  isWindowId,
  parseSidekickActionPayload,
  parseUiSnapshotPayload,
  type SidekickLegTiming,
  type SidekickUiSnapshot,
  sidekickUndeliveredActionText,
  slowLegSentence,
  snapshotRowsFor,
  UI_SNAPSHOT_COMMAND,
  windowParam,
} from "./nodes-control.js";
import { runSidekickFollowUps, type SidekickFollowUpAsk, type SidekickLegCall } from "./nodes-followups.js";
import type { InputStep } from "./nodes-input.read.js";
import { resolveWindowId, WINDOWS_LIST_COMMAND } from "./nodes-screen-capture.js";
import { olderSidekickFor, type SidekickFeatures } from "./nodes-sidekick-older.js";
import { createStepFinder, type PreparedStep, type StepFinderDeps, type StepLeg } from "./nodes-steps.find.js";
import { describeInputSteps, type InputStepOutcome, newWindowReason, windowInFrontReason } from "./nodes-steps.text.js";
import { newWindowOfApp, readWindowRows, type SidekickWindowRow, windowInFront } from "./nodes-steps.windows.js";

/** A refusal as the agent reads it, and the computer's code for it when there was one. */
export type StepRefusal = { text: string; code?: string };

export type InputStepsDeps = StepFinderDeps & {
  call: SidekickLegCall;
  /** The sentence for a verb this computer never advertised, or null. */
  undeclared: (command: string) => string | null;
  refusal: (err: unknown, foreground: boolean) => StepRefusal;
  /** What this computer's Sidekick advertised it takes beyond its verbs (`nodes-sidekick-older.ts`). */
  features: SidekickFeatures;
};

export type InputStepsInput = SidekickFollowUpAsk & {
  window: string;
  steps: readonly InputStep[];
  /** The run's stop: once it has fired no further step is sent. */
  signal?: AbortSignal;
};

const STOPPED_REASON = "the run was stopped, so nothing more was sent.";

export type InputStepsResult = { text: string; details: Record<string, unknown> };

/** The refusals that say who is driving the computer: the list ends on them and nothing more is asked of it. */
const OWNERSHIP_CODES = new Set([
  "SIDEKICK_PAUSED_BY_USER",
  "SIDEKICK_REOBSERVE_REQUIRED",
  "SIDEKICK_TAKEOVER_REQUIRED",
]);

const STALE_CODE = "SIDEKICK_STALE_ELEMENT";

const isFind = (step: InputStep): boolean => step.target.by === "words" || step.target.by === "label";

export async function runInputSteps(deps: InputStepsDeps, input: InputStepsInput): Promise<InputStepsResult> {
  const { steps } = input;
  const commands = new Set([WINDOWS_LIST_COMMAND, ...steps.map((step) => step.command)]);
  if (steps.some(isFind)) {
    commands.add(UI_SNAPSHOT_COMMAND);
  }
  for (const command of commands) {
    const missing = deps.undeclared(command);
    if (missing) {
      return { text: missing, details: { status: "unsupported", nodeId: deps.nodeId, command } };
    }
  }
  // A list with a step this computer's Sidekick is too old for is answered before anything is sent: an older one
  // would type a replace step's text after the field's old value.
  for (const step of steps) {
    const older = olderSidekickFor(deps.features, step.command, step.verbParams);
    if (older) {
      const { param, cap } = older;
      return {
        text: older.text,
        details: { status: "unsupported", nodeId: deps.nodeId, step: step.index + 1, param, cap },
      };
    }
  }

  const timings: Array<SidekickLegTiming & { step?: number }> = [];
  const notes: string[] = [];
  const note = (sentence: string | null | undefined) => {
    if (sentence && !notes.includes(sentence)) {
      notes.push(sentence);
    }
  };
  const locateMs: number[] = [];
  const commitMs: number[] = [];
  const leg: StepLeg = async (command, params, name, step) => {
    const done = await deps.call(command, params, name);
    timings.push(step ? { ...done.timing, step: step.index + 1 } : done.timing);
    return done;
  };

  // The listing names the window when it was given by title, and is what later listings are compared with.
  const listed = await leg(WINDOWS_LIST_COMMAND, {}, "windows");
  note(slowLegSentence(listed.timing));
  let rows = readWindowRows(listed.payload);
  const targetId = isWindowId(input.window) ? input.window.trim() : resolveWindowId(rows, input.window);
  const window = windowParam(targetId);
  const target = rows.find((row) => row.id === targetId);
  const openAtStart = new Set(rows.map((row) => row.id));
  const outcomes: InputStepOutcome[] = steps.map(() => ({ kind: "not-run" }));
  let dialog: SidekickWindowRow | undefined;
  // Written from inside `runStep`, so held in an object the type checker does not narrow.
  const state = { ownership: false };
  const finder = createStepFinder({
    steps,
    window,
    ...(target?.title ? { title: target.title } : {}),
    deps,
    leg,
    note,
    locateMs,
    commitMs,
  });

  /** One step, sent: delivered, failed, or not sent with the reason. */
  const runStep = async (step: InputStep): Promise<InputStepOutcome> => {
    for (let attempt = 1; ; attempt += 1) {
      let prepared: PreparedStep;
      try {
        prepared = await finder.prepare(step, attempt > 1);
      } catch (err) {
        return { kind: "not-sent", reason: `its element could not be found (${deps.refusal(err, false).text})` };
      }
      if ("notSent" in prepared) {
        return { kind: "not-sent", reason: prepared.notSent };
      }
      // Finding the element can take a model call: a stop pressed meanwhile still stops this step.
      if (input.signal?.aborted) {
        return { kind: "not-sent", reason: STOPPED_REASON };
      }
      const element = prepared.handle ? { element: prepared.handle } : {};
      try {
        const batched = deps.features.batched && step.index < steps.length - 1 ? { batched: true } : {};
        const acted = await leg(step.command, { window, ...step.verbParams, ...element, ...batched }, "action", step);
        note(slowLegSentence(acted.timing, { action: step.command }));
        const action = parseSidekickActionPayload(acted.payload);
        const undelivered = sidekickUndeliveredActionText(action);
        if (undelivered) {
          return { kind: "failed", reason: undelivered, ...(prepared.found ? { found: prepared.found } : {}) };
        }
        return {
          kind: "delivered",
          action,
          ...(prepared.found ? { found: prepared.found } : {}),
          ...(prepared.via ? { via: prepared.via } : {}),
        };
      } catch (err) {
        const refused = deps.refusal(err, step.foreground);
        const stale = refused.code === STALE_CODE || isSidekickStaleElementRefusal(refused.text);
        // The computer checks a token before it delivers anything, so a stale one means nothing happened: a step
        // named by find is found again once. A token the agent gave is the agent's to renew.
        if (stale && attempt === 1 && isFind(step)) {
          continue;
        }
        if (refused.code && OWNERSHIP_CODES.has(refused.code)) {
          state.ownership = true;
        }
        return { kind: "failed", reason: refused.text, ...(prepared.found ? { found: prepared.found } : {}) };
      }
    }
  };

  for (const step of steps) {
    if (input.signal?.aborted) {
      outcomes[step.index] = { kind: "not-sent", reason: STOPPED_REASON };
      break;
    }
    if (step.index > 0) {
      let listing: Awaited<ReturnType<typeof leg>>;
      try {
        listing = await leg(WINDOWS_LIST_COMMAND, {}, "windows", step);
      } catch (err) {
        outcomes[step.index] = {
          kind: "not-sent",
          reason: `the windows could not be listed to watch for a dialog (${deps.refusal(err, false).text})`,
        };
        break;
      }
      note(slowLegSentence(listing.timing));
      rows = readWindowRows(listing.payload);
      if (target && !rows.some((row) => row.id === targetId)) {
        outcomes[step.index] = { kind: "not-sent", reason: `window ${targetId} closed after step ${step.index}.` };
        break;
      }
      const appeared = target ? newWindowOfApp(rows, target, openAtStart) : null;
      if (appeared) {
        dialog = appeared;
        outcomes[step.index] = { kind: "not-sent", reason: newWindowReason(appeared) };
        break;
      }
    }
    const stop = windowInFront(rows, targetId, { owners: deps.features.windowOwners });
    if (stop) {
      dialog = stop.window;
      outcomes[step.index] = { kind: "not-sent", reason: windowInFrontReason(stop) };
      break;
    }
    const outcome = await runStep(step);
    outcomes[step.index] = outcome;
    if (outcome.kind !== "delivered") {
      break;
    }
    finder.acted(step, outcome.action.effect, outcome.found);
  }

  let dialogShot: { snapshot?: SidekickUiSnapshot; unread?: string } = {};
  if (dialog) {
    try {
      const shot = await leg(UI_SNAPSHOT_COMMAND, { window: windowParam(dialog.id) }, "dialog");
      note(slowLegSentence(shot.timing));
      const snapshot = parseUiSnapshotPayload(shot.payload);
      deps.memory.remember(deps.nodeId, snapshot);
      dialogShot = { snapshot };
    } catch (err) {
      dialogShot = { unread: deps.refusal(err, false).text };
    }
  }

  const delivered = outcomes.filter((outcome) => outcome.kind === "delivered").length;
  const allDelivered = delivered === steps.length;
  const follow = await runSidekickFollowUps({
    call: deps.call,
    undeclared: deps.undeclared,
    refusalText: (err) => deps.refusal(err, false).text,
    window,
    ...(allDelivered && input.check ? { check: input.check } : {}),
    // The state matters most when the list stopped, unless the person has taken the computer back.
    ...(delivered > 0 && !state.ownership && input.snapshot ? { snapshot: input.snapshot } : {}),
  });
  timings.push(...follow.timings);
  follow.notes.forEach(note);
  if (follow.snapshot) {
    deps.memory.remember(deps.nodeId, follow.snapshot);
  }

  const text = describeInputSteps({
    steps,
    outcomes,
    ...(follow.check ? { check: follow.check } : {}),
    checkAsked: input.check !== undefined,
    ...(follow.checkUnrun ? { checkUnrun: follow.checkUnrun } : {}),
    ...(follow.snapshot
      ? { snapshot: follow.snapshot, snapshotRows: snapshotRowsFor(input.snapshot?.maxElements) }
      : {}),
    snapshotAsked: input.snapshot !== undefined,
    ...(follow.snapshotUnrun ? { snapshotUnrun: follow.snapshotUnrun } : {}),
    ...(dialog ? { dialog: { window: dialog, ...dialogShot } } : {}),
    notes,
  });
  return {
    text,
    details: {
      ok: allDelivered,
      window: targetId,
      steps: outcomes.map((outcome, index) => stepDetail(steps[index], outcome)),
      ...(dialog ? { dialog: { id: dialog.id, ...(dialog.title ? { title: dialog.title } : {}) } } : {}),
      timings,
      locateMs,
      commitMs,
      ...(follow.check ? { check: { ...follow.check.result, predicate: follow.check.predicate } } : {}),
      ...(follow.checkUnrun ? { checkUnrun: follow.checkUnrun } : {}),
      ...(follow.snapshot ? { snapshot: follow.snapshot } : {}),
      ...(follow.snapshotUnrun ? { snapshotUnrun: follow.snapshotUnrun } : {}),
    },
  };
}

function stepDetail(step: InputStep | undefined, outcome: InputStepOutcome): Record<string, unknown> {
  const found = "found" in outcome && outcome.found ? outcome.found : undefined;
  return {
    step: (step?.index ?? 0) + 1,
    kind: step?.kind,
    outcome: outcome.kind,
    ...("reason" in outcome ? { reason: outcome.reason } : {}),
    ...(found ? { found: { token: found.token, role: found.role, label: found.label } } : {}), // secret-scan-ok: an element token
    ...(outcome.kind === "delivered" ? { action: outcome.action, ...(outcome.via ? { via: outcome.via } : {}) } : {}),
  };
}
