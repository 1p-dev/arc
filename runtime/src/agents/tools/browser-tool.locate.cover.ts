/**
 * Getting past what covers a click in `act` with `find` or `steps`.
 *
 * A click the browser refused as covered (pw-tools-core.shared.ts) is the password manager's save prompt, a
 * consent banner or a chat widget sitting on the element (live, 2026-11-14). This asks the
 * browser what covers it (`POST /cover`, through the goal loop's own client and its fallback for a browser
 * that serves no such route), asks the decision model the goal loop's neutral question about the covering
 * element's own controls, and presses the one that dismisses it, through the same two gates as any press of
 * the loop: no secret field holding what was not typed here, and the commit question. The caller then
 * retries its click once. One dismissal a step, and the press is the only thing this does.
 */

import { buildDismissRound, readDismissal, readInjected } from "../../browser/goal/cover.js";
import { commitStops } from "../../browser/goal/decide.js";
import type { GoalJudge } from "../../browser/goal/goal.runtime.js";
import { GOAL_THRESHOLDS } from "../../browser/goal/limits.js";
import { buildCommitRequest, readCommit } from "../../browser/goal/questions.js";
import { secretFieldsHeld } from "../../browser/goal/secret-gate.js";
import { labelOf, refSignatures } from "../../browser/goal/view.js";
import type { LocateContext } from "../../browser/locate/locate.runtime.js";
import type { SecretFieldProbe } from "../../browser/secret-fields.js";
import { type BrowserEffects, createGoalBrowser } from "./browser-tool.goal.browser.js";

export type DismissalPlace = Parameters<typeof createGoalBrowser>[0];

export type Dismissal = {
  /** The caller clicks again: something was pressed, or nothing covered the element by the time it was asked. */
  retry: boolean;
  /** What to tell the agent: what was pressed, or why nothing was. */
  lines: string[];
  /** What was pressed, by its label, for the step's report. */
  pressed?: string;
  /** The page as read after the press, so the caller does not read it twice. */
  page?: { snapshot: string; url: string };
  targetId?: string;
};

export type DismissDeps = { openJudge: (ctx: LocateContext | null) => Promise<GoalJudge> };

export const dismissDeps: DismissDeps = {
  openJudge: async (ctx) => (await import("../../browser/goal/goal.runtime.js")).openGoalJudge(ctx),
};

const none = (why: string): Dismissal => ({ retry: false, lines: [`Nothing was pressed to get past it: ${why}.`] });

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Ask what covers `ref`, and press the control that dismisses it. `typed` is what this call typed on the
 * page, by ref with the line each ref was when it typed (a renumbered ref is not the field that was typed).
 * Every failure is a `retry: false` with its reason, never a throw: the caller then reports the covered
 * error as it was.
 */
export async function dismissCover(
  input: {
    ref: string;
    place: DismissalPlace;
    effects: BrowserEffects;
    locate: LocateContext | null;
    secretProbe?: SecretFieldProbe;
    typed: ReadonlyMap<string, string>;
  },
  deps: DismissDeps = dismissDeps,
): Promise<Dismissal> {
  // The caller's probe knows what its browser masks for itself (the person's extension does), so the
  // page is read, and its secret fields masked, through that one.
  const { secretProbe } = input;
  const effects: BrowserEffects = secretProbe
    ? { ...input.effects, takeSnapshot: (place) => input.effects.takeSnapshot({ ...place, secretProbe }) }
    : input.effects;
  const browser = createGoalBrowser(input.place, effects);
  const judge = await deps.openJudge(input.locate);
  if ("refused" in judge) {
    return none("no decision model is connected to choose what dismisses it");
  }
  try {
    // The page's own refs, before the hit test replaces the browser's ref map with the overlay's.
    const page = await browser.look();
    const now = refSignatures(page.snapshot);
    const typedRefs = new Set(
      [...input.typed].filter(([ref, signature]) => signature !== "" && now.get(ref) === signature).map(([ref]) => ref),
    );
    const held = await secretFieldsHeld({
      snapshot: page.snapshot,
      typedRefs,
      probe: input.secretProbe ?? browser.probe,
    });
    if (held.fields.length > 0) {
      return none(
        held.unchecked
          ? "it could not be checked whether a secret field holds a value that was not typed here"
          : "a secret field holds a value that was not typed here",
      );
    }

    const cover = await browser.cover?.(input.ref);
    if (!cover) {
      return none("this browser cannot say what covers an element");
    }
    if (!cover.covered) {
      // Gone by now (a toast, an animation): the click is worth one more try as it was.
      return { retry: true, lines: [], targetId: browser.targetId() };
    }

    const overlay = buildDismissRound(page, cover, new Set());
    if (!overlay) {
      return none("what covers it offers no control to press");
    }
    const asked = await judge.ask(overlay.request);
    if (asked.chat) {
      return none("only a chat model answered, and its probabilities are not calibrated");
    }
    if ((readInjected(asked) ?? 0) >= GOAL_THRESHOLDS.injected) {
      return none("what covers it has text aimed at automated readers");
    }
    const dismissal = readDismissal(asked);
    const chosen = overlay.options.find((option) => option.ref === dismissal?.ref);
    if (!chosen) {
      return none("none of its controls was clearly the one that dismisses it");
    }
    // A way past that commits (a paid "reject") is never pressed, and no answer to the question is a no.
    const gate = await judge.ask(buildCommitRequest(page, chosen));
    if (gate.chat || commitStops(readCommit(gate))) {
      return none(`${labelOf(chosen)} would commit (pay, subscribe, sign up or start a trial)`);
    }

    try {
      await browser.click(chosen.ref);
    } catch (error) {
      return none(`${labelOf(chosen)} could not be pressed: ${message(error)}`);
    }
    const line = `The element was covered: pressed ${labelOf(chosen)} to get past it`;
    try {
      await browser.settle();
      const after = await browser.look();
      return {
        retry: true,
        lines: [`${line}, then clicked again.`],
        pressed: labelOf(chosen),
        page: after,
        targetId: browser.targetId(),
      };
    } catch (error) {
      return {
        retry: false,
        lines: [`${line}, but the page could not be read after: ${message(error)}.`],
        pressed: labelOf(chosen),
        targetId: browser.targetId(),
      };
    }
  } catch (error) {
    return none(message(error));
  }
}
