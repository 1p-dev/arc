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

/**
 * A request is lowered only when the decision model holds it this likely to
 * need little thinking: "really basic", not merely short. Measured on mai's
 * Jev (2026-11-11): a greeting, a translation, a lookup, a thank-you email
 * and a one-line summary answered low at 1.00; a small function, a React
 * question and a short team update at 0.75 to 0.81, which keep routing's level.
 */
export const AUTO_EFFORT_LOWER_MIN = 0.9;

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
}

/**
 * Routing's level for the chosen model moved by the decision model's answer:
 * down to `low` (on the model's own ladder) when it holds the request at
 * least AUTO_EFFORT_LOWER_MIN likely to need little, up to `high` or `max`
 * when that is its answer, and never past routing's level in the wrong
 * direction. A `floor` (a question about the platform, platform-question.ts)
 * is the least the chat runs at, on the model's ladder, whatever routing's
 * level and the answer. Undefined for a model with one fixed level, or with
 * neither an answer nor a floor.
 */
export function autoEffort(params: {
  /** Routing's level for the model, or the model's own default when routing sets none. */
  baseline: EffortLevel;
  answer: ChoiceAnswer | undefined;
  spec: EffortSpec;
  /** The least the chat runs at, whatever the answer. */
  floor?: EffortLevel;
}): AutoEffort | undefined {
  const { answer, spec, floor, baseline } = params;
  if ((!answer && !floor) || spec.levels.length < 2) {
    return undefined;
  }
  let level = baseline;
  const chosen = answer?.choice as EffortLevel | undefined;
  if (chosen === "low" && (answer?.probabilities.low ?? 0) >= AUTO_EFFORT_LOWER_MIN) {
    const lowered = clampEffortLevel("low", spec);
    level = RANK[lowered] < RANK[level] ? lowered : level;
  } else if (chosen === "high" || chosen === "max") {
    const raised = clampEffortLevel(chosen, spec);
    level = RANK[raised] > RANK[level] ? raised : level;
  }
  if (floor) {
    const least = clampEffortLevel(floor, spec);
    level = RANK[least] > RANK[level] ? least : level;
  }
  const change: AutoEffortChange =
    RANK[level] < RANK[baseline] ? "lowered" : RANK[level] > RANK[baseline] ? "raised" : "kept";
  return { level, baseline, change };
}
