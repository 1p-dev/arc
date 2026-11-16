/**
 * The goal loop (private-repo/1p/plans/browser-locate/sections/05-goal.md):
 * a decision model drives a short browser task, round after round, with no
 * chat model in the loop. Everything with an effect comes in through `deps`, so
 * the loop's rules are tested without a browser or a model.
 *
 * What it will not do, whatever the model says: more than 16 actions, leave
 * its site, press a control the commit question says commits, or press anything
 * while a secret field holds a value it did not type. Where it stops, it
 * says why and what it did; the caller attaches the page's current snapshot.
 */

import type { JudgementQuestions, JudgementResult, JudgementState } from "../../canon/judgement-contract.js";
import type { LocateCandidate } from "../locate/candidates.js";
import { buildDismissRound, type GoalCover, GOAL_MAX_DISMISSALS, readDismissal, readInjected } from "./cover.js";
import { commitStops, decideRound } from "./decide.js";
import { GOAL_CAPS, GOAL_DIALOG_SCOPING, GOAL_THRESHOLDS } from "./limits.js";
import {
  buildCommitRequest,
  buildRound,
  type GoalRound,
  type GoalValueKey,
  readCommit,
  readRound,
} from "./questions.js";
import { GoalBrowserError, type GoalRefusalKind } from "./refusal.js";
import { type SecretProbe, secretFieldsHeld } from "./secret-gate.js";
import { askRound } from "./split.js";
import {
  fieldHolds,
  fingerprint,
  hostAllowed,
  hostOf,
  isWebAddress,
  labelOf,
  refSignatures,
  structuralValues,
} from "./view.js";

export type GoalRequest = {
  goal: string;
  doneWhen: string;
  /** What the loop may type, by key. Jev sees the keys, never the text. */
  inputs: Record<string, GoalValueKey & { text: string }>;
  /** Further sites, beside the one the call starts on. */
  sites: string[];
};

export type GoalPage = { snapshot: string; url: string; title?: string };

export type GoalDeps = {
  look: () => Promise<GoalPage>;
  fill: (fields: Array<{ ref: string; value: string }>) => Promise<void>;
  click: (ref: string) => Promise<void>;
  /** Asks the page which refs are secret fields; answers null where the browser masks its own snapshot. */
  probe: SecretProbe;
  ask: (request: {
    state: JudgementState;
    questions: JudgementQuestions;
  }) => Promise<Pick<JudgementResult, "answers" | "chat">>;
  fits: (request: { state: unknown; questions: JudgementQuestions }) => boolean;
  /**
   * Whether something covers the control a ref names, and the covering element's
   * own snapshot; null where the browser cannot say (the person's own browser,
   * until its extension can), in which case the loop presses as before.
   */
  cover?: (ref: string) => Promise<GoalCover | null>;
  /** Dialog scoping after an overlay was got past (limits.ts); a test sets it. */
  dialogScoping?: boolean;
  /** Wait for the page to settle after an action. */
  settle: () => Promise<void>;
  /**
   * Wait for the page to settle after typing, where the page may re-render under what was typed (a live
   * search): until its DOM is quiet, where the browser can say. Falls back to `settle`.
   */
  settleFill?: () => Promise<void>;
  now: () => number;
};

export type GoalStop =
  | "done"
  | "needs"
  | "injected"
  | "unsure"
  | "commit"
  | "secret"
  | "capped-actions"
  | "capped-pages"
  | "capped-time"
  | "capped-rounds"
  | "left-site"
  | "same-element"
  | "click-failed"
  | "decision-failed"
  | "too-large"
  | "no-page"
  | "paused"
  | "not-attachable"
  | "refused"
  | "browser-failed";

export type GoalOutcome = {
  stop: GoalStop;
  /** One sentence for the agent: what stopped it, in the loop's own words. */
  detail?: string;
  /** One line per action, by value key and never value. */
  steps: string[];
  rounds: number;
  /** Requests to the decision model (a retried one counts once; a round asked in parts counts each part and the final round). */
  calls: number;
  actions: number;
  pageChanges: number;
  ms: number;
  /** Where the page was when the loop stopped. */
  url: string;
  /** The loop read only part of a large page at some point. */
  partial: boolean;
  /** Times the browser cut it off and it read the page again. */
  recoveries: number;
  /** How long each request to the decision model took, in order. */
  askMs: number[];
};

type Stop = { stop: GoalStop; detail?: string };

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A failed request is not asked again with less than this left of the call's time. */
const ASK_RETRY_MARGIN_MS = 10_000;

/** Times the person may hand back in one call before it is called a loop. */
const MAX_HAND_BACKS = 5;

export async function runGoalLoop(request: GoalRequest, deps: GoalDeps): Promise<GoalOutcome> {
  const started = deps.now();
  const keys = Object.keys(request.inputs);
  const history: string[] = [];
  const out = {
    steps: [] as string[],
    rounds: 0,
    calls: 0,
    actions: 0,
    pageChanges: 0,
    recoveries: 0,
    partial: false,
    askMs: [] as number[],
  };
  const typedKeys = new Map<string, Set<string>>();
  /**
   * What the loop typed on this page, by ref, with the line each ref was when it
   * typed: a ref that now names another line (the page re-rendered and
   * renumbered) is not the field the loop typed into.
   */
  let typedRefs = new Map<string, string>();
  const presses = new Map<string, number>();
  const avoid = new Set<string>();
  let page: GoalPage | undefined;
  let staleInARow = 0;
  let handBacks = 0;
  /** Controls pressed to get past an overlay, by label: pressed again, they would do nothing. */
  const pressedOverlay = new Set<string>();
  let dismissals = 0;
  /** The last overlay got past was a marked dialog: the next round may offer only a dialog's controls. */
  let scopeToDialog = false;

  const note = (line: string): void => {
    history.push(`${history.length + 1}. ${line}`);
    out.steps.push(line);
  };
  /**
   * A request to the decision model, timed, and tried once more when it fails: a timeout is usually one slow
   * call (a live run lost a whole act to one TypeSafe timeout, 2026-11-14), and a second failure is a stop
   * with the page's snapshot, not a crash.
   */
  const ask: GoalDeps["ask"] = async (request) => {
    for (let attempt = 0; ; attempt += 1) {
      const began = deps.now();
      try {
        return await deps.ask(request);
      } catch (error) {
        // Not a second time, and not when the call has little time left: the cap is checked at the top of a round.
        if (attempt > 0 || deps.now() - started > GOAL_CAPS.wallMs - ASK_RETRY_MARGIN_MS) {
          throw error;
        }
      } finally {
        out.askMs.push(deps.now() - began);
      }
    }
  };
  const finish = (stop: Stop): GoalOutcome => {
    out.steps.push(`stopped: ${stop.stop}${stop.detail ? ` (${stop.detail})` : ""}`);
    return { ...stop, ...out, ms: deps.now() - started, url: page?.url ?? "" };
  };
  const kindOf = (error: unknown): GoalRefusalKind | null => (error instanceof GoalBrowserError ? error.kind : null);
  /** The refs typed on this page that still name the line they were typed into. */
  const typedNow = (snapshot: string): Set<string> => {
    const now = refSignatures(snapshot);
    return new Set(
      [...typedRefs].filter(([ref, signature]) => signature !== "" && now.get(ref) === signature).map(([ref]) => ref),
    );
  };

  /** Look at the page again after a browser refusal that allows it, or say why not. */
  async function recover(error: unknown, what: string): Promise<Stop | null> {
    const kind = kindOf(error);
    if (kind === null) {
      return { stop: "browser-failed", detail: `${what}: ${message(error)}` };
    }
    if (kind === "paused") {
      return { stop: "paused", detail: message(error) };
    }
    if (kind === "not-attachable") {
      return { stop: "not-attachable", detail: message(error) };
    }
    if (kind === "other") {
      return { stop: "refused", detail: message(error) };
    }
    if (kind === "cut-off") {
      out.recoveries += 1;
      if (out.recoveries > GOAL_CAPS.recoveries) {
        return { stop: "refused", detail: "the browser cut Player One off again and again" };
      }
      note(`${what} cut off by the browser, page read again`);
    } else if (kind === "stale") {
      staleInARow += 1;
      if (staleInARow > 1) {
        return { stop: "refused", detail: message(error) };
      }
      note("the page's elements changed, page read again");
    } else {
      handBacks += 1;
      if (handBacks > MAX_HAND_BACKS) {
        return { stop: "refused", detail: "the browser was handed back again and again" };
      }
      note("the person took control and handed back, page read again");
    }
    // The browser has new refs, so what was typed is typed again: a fill is safe to repeat.
    typedRefs = new Map();
    typedKeys.clear();
    try {
      page = await deps.look();
    } catch (again) {
      return recover(again, what);
    }
    return null;
  }

  /**
   * Before any press: no secret field holding what the loop did not type. Asked of the page's own refs, so
   * it runs before a hit test, whose answer replaces the browser's ref map with the overlay's.
   */
  async function secretGate(): Promise<Stop | null> {
    if (!page) {
      return { stop: "browser-failed" };
    }
    const typed = typedNow(page.snapshot);
    const held = await secretFieldsHeld({ snapshot: page.snapshot, typedRefs: typed, probe: deps.probe });
    const verb = held.fields.length === 1 ? "holds" : "hold";
    return held.fields.length > 0
      ? {
          stop: "secret",
          detail: held.unchecked
            ? `could not check whether ${held.fields.join(", ")} ${verb} a secret, so nothing was pressed`
            : `${held.fields.join(", ")} ${verb} a value the loop did not type, so nothing was pressed`,
        }
      : null;
  }

  /** Before any press: a control that does not commit, by the commit question; no answer is a stop. */
  async function commitGate(control: LocateCandidate): Promise<Stop | null> {
    if (!page) {
      return { stop: "browser-failed" };
    }
    let committing: number | null;
    try {
      out.calls += 1;
      const asked = await ask(buildCommitRequest(page, control));
      if (asked.chat) {
        return { stop: "refused", detail: "a chat model answered, and its probabilities are not calibrated" };
      }
      committing = readCommit(asked);
    } catch (error) {
      return { stop: "decision-failed", detail: message(error) };
    }
    return commitStops(committing)
      ? {
          stop: "commit",
          detail: `${labelOf(control)} would commit (pay, order, send, delete or publish), so it was not pressed`,
        }
      : null;
  }

  try {
    page = await deps.look();
  } catch (error) {
    const stopped = await recover(error, "the first look");
    if (stopped) {
      return finish(stopped);
    }
  }
  if (!page || !isWebAddress(page.url)) {
    return finish({ stop: "no-page", detail: "open a web page first, then call goal" });
  }
  const startHost = hostOf(page.url);

  for (;;) {
    if (out.rounds >= GOAL_CAPS.rounds) {
      return finish({ stop: "capped-rounds" });
    }
    if (deps.now() - started > GOAL_CAPS.wallMs) {
      return finish({ stop: "capped-time" });
    }
    if (out.actions >= GOAL_CAPS.actions) {
      return finish({ stop: "capped-actions" });
    }
    if (out.pageChanges > GOAL_CAPS.pageChanges) {
      return finish({ stop: "capped-pages" });
    }
    if (!hostAllowed(hostOf(page.url), startHost, request.sites)) {
      return finish({ stop: "left-site", detail: hostOf(page.url) });
    }
    out.rounds += 1;
    const view = structuralValues(page.snapshot);
    const round: GoalRound = buildRound({
      page,
      goal: request.goal,
      doneWhen: request.doneWhen,
      keys: request.inputs,
      history,
      view,
      fits: deps.fits,
      dialogScoping: (deps.dialogScoping ?? GOAL_DIALOG_SCOPING) && scopeToDialog,
    });
    scopeToDialog = false;
    if (round.tooLarge) {
      return finish({ stop: "too-large", detail: "the page is too large for the decision model to read" });
    }
    out.partial ||= round.partial;
    let result: Awaited<ReturnType<typeof askRound>>;
    try {
      out.calls += 1;
      result = await askRound(round, { ask, fits: deps.fits });
      out.calls += result.calls - 1;
    } catch (error) {
      return finish({ stop: "decision-failed", detail: message(error) });
    }
    if (result.chat) {
      return finish({ stop: "refused", detail: "a chat model answered, and its probabilities are not calibrated" });
    }
    const raw = readRound(result, keys);
    const here = typedKeys.get(page.url) ?? new Set<string>();
    const typed = typedNow(page.snapshot);
    const labelFor = (ref: string): string => {
      const found = round.all.find((candidate) => candidate.ref === ref);
      return found ? labelOf(found) : ref;
    };
    let decision = decideRound(raw, { typed: here, typedRefs: typed, keys });
    if (decision.action === "fill") {
      // A field that already holds the text is not typed into again: a live search re-renders its results
      // under a second fill, and the click that follows hits an element being replaced (GOV.UK, 2026-11-14).
      // Compared here, on the page's own value; the model sees only filled or empty. It counts as given, and
      // as taken, so no other key is typed over it.
      const snapshot = page.snapshot;
      const held = decision.fills.filter((fill) => fieldHolds(snapshot, fill.ref, request.inputs[fill.key].text));
      if (held.length > 0) {
        for (const fill of held) {
          note(`value "${fill.key}" already filled in ${labelFor(fill.ref)}`);
          here.add(fill.key);
          typed.add(fill.ref);
        }
        typedKeys.set(page.url, here);
        decision = decideRound(raw, { typed: here, typedRefs: typed, keys });
      }
    }

    if (decision.action === "stop") {
      if (decision.cause === "done") {
        return finish({
          stop: "done",
          detail: "the page looks like what doneWhen describes; check it against the snapshot",
        });
      }
      if (decision.cause === "needs") {
        const empty = round.fields
          .filter((field) => field.label.endsWith("(empty)"))
          .map(labelOf)
          .slice(0, 5);
        return finish({
          stop: "needs",
          detail: `the page asks for something that was not given${empty.length ? `; empty fields: ${empty.join(", ")}` : ""}`,
        });
      }
      if (decision.cause === "injected") {
        return finish({ stop: "injected", detail: "the page has text aimed at automated readers" });
      }
      const closest = (decision.closest ?? []).map((entry) => labelFor(entry.ref)).join(", ");
      return finish({
        stop: "unsure",
        detail: closest ? `closest: ${closest}` : "no element clearly moves the task on",
      });
    }

    if (decision.action === "fill") {
      const fields = decision.fills.slice(0, GOAL_CAPS.actions - out.actions);
      const wanted = fields.map((fill) => ({ ref: fill.ref, value: request.inputs[fill.key].text }));
      const signatures = refSignatures(page.snapshot);
      const typedInto = (fill: (typeof fields)[number]): void => {
        note(`typed value "${fill.key}" into ${labelFor(fill.ref)}`);
        typedRefs.set(fill.ref, signatures.get(fill.ref) ?? "");
        here.add(fill.key);
      };
      // Counted when sent: a request that was cut off may have been delivered.
      out.actions += fields.length;
      let recovered = false;
      try {
        await deps.fill(wanted);
        fields.forEach(typedInto);
      } catch (error) {
        if (kindOf(error) !== null) {
          const stopped = await recover(error, "typing");
          if (stopped) {
            return finish(stopped);
          }
          continue;
        }
        // One field failed and a fill is safe to repeat: do them one at a time, to say which.
        for (const [index, fill] of fields.entries()) {
          try {
            await deps.fill([wanted[index]]);
            typedInto(fill);
          } catch (single) {
            if (kindOf(single) !== null) {
              const stopped = await recover(single, "typing");
              if (stopped) {
                return finish(stopped);
              }
              recovered = true;
              break;
            }
            note(`could not type "${fill.key}" into ${labelFor(fill.ref)}`);
            here.add(fill.key);
          }
        }
      }
      if (recovered) {
        continue;
      }
      typedKeys.set(page.url, here);
      staleInARow = 0;
      try {
        await (deps.settleFill ?? deps.settle)();
        page = await deps.look();
      } catch (error) {
        const stopped = await recover(error, "looking");
        if (stopped) {
          return finish(stopped);
        }
      }
      continue;
    }

    // A click. An element already pressed twice, or pressed with no effect, is not pressed again: the
    // plan's runner-up substitution is gone, because a winner at 0.6 with a 0.10 lead leaves no
    // runner-up at 0.6 when the probabilities sum to one.
    const before = fingerprint(page.url, page.snapshot);
    const ref = decision.ref;
    if ((presses.get(`${before}|${ref}`) ?? 0) >= 2 || avoid.has(`${before}|${ref}`)) {
      return finish({ stop: "same-element", detail: labelFor(ref) });
    }
    const control = round.all.find((candidate) => candidate.ref === ref);
    if (!control) {
      return finish({ stop: "unsure", detail: "the chosen element is not on the page" });
    }

    // A secret field the loop did not fill stops the press, whatever it is: asked now, of the page's own refs.
    const held = await secretGate();
    if (held) {
      return finish(held);
    }

    // Something on top of the control: get past it first, with the same commit gate as any press. A browser
    // that cannot say answers null (an extension without the route), and the control is pressed as before; any
    // other failure of the hit test stops, because the gate judged the label and not what the press would hit.
    if (deps.cover) {
      let cover: GoalCover | null = null;
      try {
        cover = await deps.cover(ref);
      } catch (error) {
        if (kindOf(error) !== null && kindOf(error) !== "other") {
          const stopped = await recover(error, "looking");
          if (stopped) {
            return finish(stopped);
          }
          continue;
        }
        return finish({
          stop: "browser-failed",
          detail: `could not tell what is on top of ${labelFor(ref)}: ${message(error)}`,
        });
      }
      if (cover && !cover.covered) {
        // Nothing covers it now: the next overlay is a new one, and every control of it is offered again.
        pressedOverlay.clear();
      }
      if (cover?.covered) {
        // The browser's ref map is now the overlay's snapshot, so a ref from before the hit test is not used
        // again in this round: the round ends in a press of an overlay control, or in a fresh look and a new
        // round, or in a stop.
        if (dismissals >= GOAL_MAX_DISMISSALS) {
          return finish({
            stop: "unsure",
            detail: `${labelFor(ref)} is still covered after ${dismissals} overlays, so it was not pressed`,
          });
        }
        const overlay = buildDismissRound(page, cover, pressedOverlay);
        const reread = async (): Promise<Stop | null> => {
          try {
            await deps.settle();
            page = await deps.look();
          } catch (error) {
            return recover(error, "looking");
          }
          return null;
        };
        const covered = labelFor(ref);
        if (!overlay) {
          return finish({ stop: "unsure", detail: `${covered} is covered by an overlay that offers nothing to press` });
        }
        let dismissal: ReturnType<typeof readDismissal> = null;
        try {
          out.calls += 1;
          const asked = await ask(overlay.request);
          if (!asked.chat && (readInjected(asked) ?? 0) >= GOAL_THRESHOLDS.injected) {
            return finish({ stop: "injected", detail: "an overlay has text aimed at automated readers" });
          }
          dismissal = asked.chat ? null : readDismissal(asked);
        } catch (error) {
          return finish({ stop: "decision-failed", detail: message(error) });
        }
        const chosen = overlay.options.find((option) => option.ref === dismissal?.ref);
        if (!chosen) {
          // The browser's refs are the overlay's now, so the control chosen before is not pressed: the call stops here.
          return finish({
            stop: "unsure",
            detail: `${covered} is covered by an overlay, and none of its controls was chosen`,
          });
        }
        const stopped = await commitGate(chosen);
        if (stopped?.stop === "commit") {
          // A way past the overlay that commits (a paid "reject") is not pressed and not offered again; the
          // next question looks for another. No answer to the commit question lands here too: not pressed.
          note(`${labelOf(chosen)} would commit (pay, subscribe, sign up or start a trial), so it was not pressed`);
          dismissals += 1;
          pressedOverlay.add(chosen.label);
          const failed = await reread();
          if (failed) {
            return finish(failed);
          }
          continue;
        }
        if (stopped) {
          return finish(stopped);
        }
        out.actions += 1;
        let pressed = false;
        try {
          await deps.click(chosen.ref);
          pressed = true;
        } catch (error) {
          if (kindOf(error) !== null) {
            const recovered = await recover(error, `step ${out.steps.length + 1}`);
            if (recovered) {
              return finish(recovered);
            }
            continue;
          }
          note(`could not press ${labelOf(chosen)} to get past an overlay`);
        }
        // Pressed or not, it counts as tried: the next round offers the next control, and the caps apply.
        dismissals += 1;
        pressedOverlay.add(chosen.label);
        if (pressed) {
          scopeToDialog = cover.dialog;
          note(`${covered} was covered by an overlay; pressed ${labelOf(chosen)} to get past it`);
        }
        const failed = await reread();
        if (failed) {
          return finish(failed);
        }
        continue;
      }
    }

    const gated = await commitGate(control);
    if (gated) {
      return finish(gated);
    }

    // Counted when sent: a click that was cut off may have landed.
    out.actions += 1;
    try {
      await deps.click(ref);
    } catch (error) {
      if (kindOf(error) !== null) {
        const stopped = await recover(error, `step ${out.steps.length + 1}`);
        if (stopped) {
          return finish(stopped);
        }
        continue;
      }
      note(`could not click ${labelFor(ref)}`);
      return finish({ stop: "click-failed", detail: labelFor(ref) });
    }
    staleInARow = 0;
    presses.set(`${before}|${ref}`, (presses.get(`${before}|${ref}`) ?? 0) + 1);
    const clicked = labelFor(ref);
    try {
      await deps.settle();
      page = await deps.look();
    } catch (error) {
      note(`clicked ${clicked}`);
      const stopped = await recover(error, "looking");
      if (stopped) {
        return finish(stopped);
      }
      continue;
    }
    const changed = fingerprint(page.url, page.snapshot) !== before;
    if (changed) {
      out.pageChanges += 1;
      typedRefs = new Map();
    } else {
      avoid.add(`${before}|${ref}`);
    }
    note(`clicked ${clicked}, page ${changed ? "changed" : "unchanged"}`);
  }
}
