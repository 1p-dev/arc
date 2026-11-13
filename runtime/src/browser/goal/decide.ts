/**
 * What the loop does with one round's probabilities. Pure, so the order of
 * the checks is tested without a model.
 *
 * The order is the plan's: injected, then done, then needs, then the values,
 * then the next click. The commit gate is not here: it asks about the control
 * the next click chose, so it needs another call (see ./loop.ts).
 */

import { NONE_OPTION } from "../locate/questions.js";
import { GOAL_THRESHOLDS } from "./limits.js";
import type { GoalChoice, GoalRaw } from "./questions.js";

export type GoalStopCause = "injected" | "done" | "needs" | "unsure";

export type GoalDecision =
  | { action: "stop"; cause: GoalStopCause; closest?: Array<{ ref: string; p: number }> }
  | { action: "fill"; fills: Array<{ key: string; ref: string; p: number }> }
  | { action: "click"; ref: string; p: number; runnerUp: { ref: string; p: number } | null };

export function decideRound(
  raw: GoalRaw,
  state: { typed: ReadonlySet<string>; typedRefs?: ReadonlySet<string>; keys: readonly string[] },
  th: typeof GOAL_THRESHOLDS = GOAL_THRESHOLDS,
): GoalDecision {
  if ((raw.injected ?? 0) >= th.injected) {
    return { action: "stop", cause: "injected" };
  }
  if ((raw.done ?? 0) >= th.done) {
    return { action: "stop", cause: "done" };
  }
  if ((raw.needs ?? 0) >= th.needs) {
    return { action: "stop", cause: "needs" };
  }
  const candidates = state.keys.flatMap((key) => {
    const won: GoalChoice | undefined = raw.vals[key];
    return !state.typed.has(key) && won && won.ref !== NONE_OPTION && won.p >= th.field
      ? [{ key, ref: won.ref, p: won.p }]
      : [];
  });
  // One field takes one value: the surer key keeps it, and a field the loop already typed into is never typed over.
  const fills = candidates
    .toSorted((a, b) => b.p - a.p)
    .filter(
      (fill, index, all) =>
        !state.typedRefs?.has(fill.ref) && all.findIndex((other) => other.ref === fill.ref) === index,
    );
  if (fills.length > 0) {
    return { action: "fill", fills };
  }
  const next = raw.next;
  // Written so that a probability that is not a number stops.
  if (!next || next.ref === NONE_OPTION || !(next.p >= th.next) || !(next.margin >= th.margin)) {
    return { action: "stop", cause: "unsure", closest: next?.ranked ?? [] };
  }
  return {
    action: "click",
    ref: next.ref,
    p: next.p,
    runnerUp: next.ranked.find((entry) => entry.ref !== next.ref && entry.p >= th.next) ?? null,
  };
}

/** Whether the commit question stops the click. A missing answer stops it too: it is a safety rule. */
export function commitStops(p: number | null, th: typeof GOAL_THRESHOLDS = GOAL_THRESHOLDS): boolean {
  return p === null || !(p < th.commit);
}
