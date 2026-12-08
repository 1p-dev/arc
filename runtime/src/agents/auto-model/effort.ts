/**
 * The effort Auto runs a chat at (operator, 2026-11-11): the level routing
 * already sets for the chosen model is the starting point, a request that
 * clearly is basic lowers it, and a complex one raises it. Anything else
 * keeps it.
 *
 * Routing's level is the one the run would use with no level of the chat's
 * own (canon/thinking-precedence.ts below `session`): the chain entry's
 * `[level]`, else the agent, per-model, global and catalogue defaults. The
 * decision model's effort answer only moves it. Before this, its answer
 * replaced the level outright, so an entry written `[high]` ran at low on a
 * one-line prompt and at medium on ordinary work, whatever the operator set.
 *
 * Pure: the caller resolves routing's level.
 */

import type { ChoiceAnswer } from "../../canon/judgement-contract.js";
import { clampEffortLevel, type EffortLevel, type EffortSpec } from "../../catalog/curated-models.js";
import { isEffortRung } from "../../catalog/effort-ladder.js";

/**
 * A request is lowered only when the decision model holds it this likely to
 * need little thinking: "really basic", not merely short. Measured on mai's
 * Jev (2026-11-11): a greeting, a translation, a lookup, a thank-you email
 * and a one-line summary answered low at 1.00; a small function, a React
 * question and a short team update at 0.75 to 0.81, which keep routing's level.
 */
export const AUTO_EFFORT_LOWER_MIN = 0.9;

/**
 * On a model with more than AUTO_EFFORT_TOP_GUARD_RUNGS rungs, Auto raises to
 * the top one (max, or xhigh where that is the top) only when the decision
 * model holds the request at least this likely to need it, "absolutely sure"
 * (Frank, 2026-12-07, D-1207-auto-avoids-top-effort: four heavy Ops sessions
 * ran at max on Opus 5.5 from their first message). Short of it, a `max`
 * answer raises to `high`. A top level routing or the operator already set is
 * kept: Auto never lowers a level for complex work.
 */
export const AUTO_EFFORT_TOP_MIN = 0.9;
/** Ladders of this many rungs or fewer keep the top level one plain `max` answer away. */
export const AUTO_EFFORT_TOP_GUARD_RUNGS = 4;

const RANK: Record<EffortLevel, number> = {
  off: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  // The model decides how much to think: ranked as ordinary effort.
  adaptive: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

export type AutoEffortChange = "lowered" | "raised" | "kept";

export interface AutoEffort {
  /** The level the chat runs at. */
  level: EffortLevel;
  /** Routing's level for the model, the one Auto started from. */
  baseline: EffortLevel;
  change: AutoEffortChange;
  /** The decision model answered the top level but was not sure enough: its probability for it, and the level held instead of it. */
  heldBack?: { top: EffortLevel; p: number };
}

/**
 * Routing's level for the chosen model moved by the decision model's answer:
 * down to `low` (on the model's own ladder) when it holds the request at
 * least AUTO_EFFORT_LOWER_MIN likely to need little, up to `high` or `max`
 * when that is its answer (the top of a long ladder only when it is
 * AUTO_EFFORT_TOP_MIN sure), and never past routing's level in the wrong
 * direction. Undefined for a model with one fixed level, or with no answer.
 */
export function autoEffort(params: {
  /** Routing's level for the model, or the model's own default when routing sets none. */
  baseline: EffortLevel;
  answer: ChoiceAnswer | undefined;
  spec: EffortSpec;
}): AutoEffort | undefined {
  const { answer, spec } = params;
  if (!answer || spec.levels.length < 2) {
    return undefined;
  }
  const baseline = params.baseline;
  const kept: AutoEffort = { level: baseline, baseline, change: "kept" };
  const chosen = answer.choice as EffortLevel;
  if (chosen === "low" && (answer.probabilities.low ?? 0) >= AUTO_EFFORT_LOWER_MIN) {
    const lowered = clampEffortLevel("low", spec);
    return RANK[lowered] < RANK[baseline] ? { level: lowered, baseline, change: "lowered" } : kept;
  }
  if (chosen === "high" || chosen === "max") {
    let raised = clampEffortLevel(chosen, spec);
    let heldBack: AutoEffort["heldBack"];
    const top = clampEffortLevel("max", spec);
    const p = answer.probabilities.max ?? 0;
    if (
      raised === top &&
      spec.levels.filter(isEffortRung).length > AUTO_EFFORT_TOP_GUARD_RUNGS &&
      p < AUTO_EFFORT_TOP_MIN
    ) {
      raised = clampEffortLevel("high", spec);
      heldBack = { top, p };
    }
    const withHeld = heldBack ? { heldBack } : {};
    return RANK[raised] > RANK[baseline]
      ? { level: raised, baseline, change: "raised", ...withHeld }
      : { ...kept, ...(heldBack && RANK[baseline] < RANK[top] ? withHeld : {}) };
  }
  return kept;
}
