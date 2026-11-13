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
import { commitStops, decideRound } from "./decide.js";
import { GOAL_CAPS } from "./limits.js";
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
import { fingerprint, hostAllowed, hostOf, isWebAddress, labelOf, structuralValues } from "./view.js";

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
  /** Asks the page which refs are secret fields; null where the browser masks its own snapshot. */
  probe: SecretProbe | null;
  ask: (request: {
    state: JudgementState;
    questions: JudgementQuestions;
  }) => Promise<Pick<JudgementResult, "answers" | "chat">>;
  fits: (request: { state: unknown; questions: JudgementQuestions }) => boolean;
  /** Wait for the page to settle after an action. */
  settle: () => Promise<void>;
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
  /** Requests to the decision model. */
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
};

type Stop = { stop: GoalStop; detail?: string };

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function runGoalLoop(request: GoalRequest, deps: GoalDeps): Promise<GoalOutcome> {
  const started = deps.now();
  const keys = Object.keys(request.inputs);
  const history: string[] = [];
  const out = { steps: [] as string[], rounds: 0, calls: 0, actions: 0, pageChanges: 0, recoveries: 0, partial: false };
  const typedKeys = new Map<string, Set<string>>();
  /** Refs typed on this page: reset when a click moves it, because refs are the page's own. */
  let typedRefs = new Set<string>();
  const presses = new Map<string, number>();
  const avoid = new Set<string>();
  let page: GoalPage | undefined;
  let staleInARow = 0;

  const note = (line: string): void => {
    history.push(`${history.length + 1}. ${line}`);
    out.steps.push(line);
  };
  const finish = (stop: Stop): GoalOutcome => {
    out.steps.push(`stopped: ${stop.stop}${stop.detail ? ` (${stop.detail})` : ""}`);
    return { ...stop, ...out, ms: deps.now() - started, url: page?.url ?? "" };
  };
  const kindOf = (error: unknown): GoalRefusalKind | null => (error instanceof GoalBrowserError ? error.kind : null);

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
      note("the person took control and handed back, page read again");
    }
    // The browser has new refs, so what was typed is typed again: a fill is safe to repeat.
    typedRefs = new Set();
    typedKeys.clear();
    try {
      page = await deps.look();
    } catch (again) {
      return kindOf(again) === null ? { stop: "browser-failed", detail: message(again) } : recover(again, what);
    }
    return null;
  }

  try {
    page = await deps.look();
  } catch (error) {
    return finish((await recover(error, "the first look")) ?? { stop: "browser-failed", detail: "no page" });
  }
  if (!isWebAddress(page.url)) {
    return finish({ stop: "no-page", detail: "open a web page first, then call goal" });
  }
  const startHost = hostOf(page.url);

  for (;;) {
    if (!page) {
      return finish({ stop: "browser-failed" });
    }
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
    });
    if (round.tooLarge) {
      return finish({ stop: "too-large", detail: "the page is too large for the decision model to read" });
    }
    out.partial ||= round.partial;
    let result: Awaited<ReturnType<GoalDeps["ask"]>>;
    try {
      out.calls += 1;
      result = await deps.ask(round.request);
    } catch (error) {
      return finish({ stop: "decision-failed", detail: message(error) });
    }
    if (result.chat) {
      return finish({ stop: "refused", detail: "a chat model answered, and its probabilities are not calibrated" });
    }
    const raw = readRound(result, keys);
    const here = typedKeys.get(page.url) ?? new Set<string>();
    const decision = decideRound(raw, { typed: here, keys });
    const labelFor = (ref: string): string => {
      const found = round.all.find((candidate) => candidate.ref === ref);
      return found ? labelOf(found) : ref;
    };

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
      try {
        await deps.fill(wanted);
        for (const fill of fields) {
          note(`typed value "${fill.key}" into ${labelFor(fill.ref)}`);
          typedRefs.add(fill.ref);
          here.add(fill.key);
          out.actions += 1;
        }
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
            note(`typed value "${fill.key}" into ${labelFor(fill.ref)}`);
            typedRefs.add(fill.ref);
          } catch (single) {
            if (kindOf(single) !== null) {
              const stopped = await recover(single, "typing");
              if (stopped) {
                return finish(stopped);
              }
              break;
            }
            note(`could not type "${fill.key}" into ${labelFor(fill.ref)}`);
          }
          here.add(fill.key);
          out.actions += 1;
        }
      }
      typedKeys.set(page.url, here);
      staleInARow = 0;
      try {
        await deps.settle();
        page = await deps.look();
      } catch (error) {
        const stopped = await recover(error, "looking");
        if (stopped) {
          return finish(stopped);
        }
      }
      continue;
    }

    // A click. The runner-up stands in for an element already tried without effect.
    const before = fingerprint(page.url, page.snapshot);
    let ref = decision.ref;
    if ((presses.get(`${before}|${ref}`) ?? 0) >= 2 || avoid.has(`${before}|${ref}`)) {
      const alternative = decision.runnerUp;
      if (!alternative || avoid.has(`${before}|${alternative.ref}`)) {
        return finish({ stop: "same-element", detail: labelFor(ref) });
      }
      ref = alternative.ref;
    }
    const control = round.all.find((candidate) => candidate.ref === ref);
    if (!control) {
      return finish({ stop: "unsure", detail: "the chosen element is not on the page" });
    }

    // Layer one: a secret field holding something the loop did not type.
    const held = await secretFieldsHeld({ snapshot: page.snapshot, typedRefs, probe: deps.probe });
    if (held.fields.length > 0) {
      return finish({
        stop: "secret",
        detail: held.unchecked
          ? `could not check whether ${held.fields.join(", ")} hold a secret, so nothing was pressed`
          : `${held.fields.join(", ")} hold a value the loop did not type, so nothing was pressed`,
      });
    }
    // Layer two: would pressing this control pay, order, send, delete or publish?
    let committing: number | null;
    try {
      out.calls += 1;
      committing = readCommit(await deps.ask(buildCommitRequest(page, control)));
    } catch (error) {
      return finish({ stop: "decision-failed", detail: message(error) });
    }
    if (commitStops(committing)) {
      return finish({
        stop: "commit",
        detail: `${labelFor(ref)} would commit (pay, order, send, delete or publish), so it was not pressed`,
      });
    }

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
      avoid.add(`${before}|${ref}`);
      if (decision.runnerUp) {
        continue;
      }
      return finish({ stop: "click-failed", detail: labelFor(ref) });
    }
    out.actions += 1;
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
      typedRefs = new Set();
    } else {
      avoid.add(`${before}|${ref}`);
    }
    note(`clicked ${clicked}, page ${changed ? "changed" : "unchanged"}`);
  }
}
