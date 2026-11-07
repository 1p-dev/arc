/**
 * The hydrated call's own parameters, read once at the boundary
 * (private-repo/1p/plans/hydrated-context-search/sections/01-the-call.md):
 *
 *   attach   which groups may be attached or inlined; `[]` asks for pointers
 *            alone, which is today's ranked output.
 *   budget   the aim in bytes for this call; the ceiling follows it.
 *   refresh  names the caller wants again although the session has them.
 *
 * Anything malformed is named in the call's ignored-parameter note by the
 * caller, never a failed search. A malformed budget or refresh reads as absent.
 * A malformed attach reads as `[]`, pointers alone: a caller that tried to
 * narrow what is attached must not get every group, and with it a tool load
 * persisted to its session, because it spelt the narrowing wrongly.
 */

import { ATTACHABLE_GROUPS, HYDRATE_BUDGET_DEFAULTS, type AttachableGroup, type HydrateBudget } from "./plan.js";

export const HYDRATE_PARAMETERS = ["attach", "budget", "refresh"] as const;

export type HydrateOptions = {
  attach: ReadonlySet<AttachableGroup>;
  budget: HydrateBudget;
  refresh: ReadonlySet<string>;
  /** Parameters present but unreadable, for the ignored note. */
  malformed: string[];
};

const ALL_GROUPS: ReadonlySet<AttachableGroup> = new Set(ATTACHABLE_GROUPS);
const NO_GROUPS: ReadonlySet<AttachableGroup> = new Set();

function isAttachableGroup(value: unknown): value is AttachableGroup {
  return typeof value === "string" && (ATTACHABLE_GROUPS as readonly string[]).includes(value);
}

/** A budget the caller asked for, as aim and ceiling: the ceiling and the
 *  tolerance keep the default's proportions to the aim, so a small budget is
 *  small all the way down (a 20-byte aim must not admit a 4 kB item). */
export function budgetForAim(aimBytes: number): HydrateBudget {
  const aim = Math.max(0, Math.min(Math.floor(aimBytes), HYDRATE_BUDGET_DEFAULTS.maxAimBytes));
  const ceilingRatio = HYDRATE_BUDGET_DEFAULTS.ceilingBytes / HYDRATE_BUDGET_DEFAULTS.aimBytes;
  const toleranceRatio = HYDRATE_BUDGET_DEFAULTS.toleranceBytes / HYDRATE_BUDGET_DEFAULTS.aimBytes;
  return {
    aimBytes: aim,
    ceilingBytes: Math.floor(aim * ceilingRatio),
    toleranceBytes: Math.min(HYDRATE_BUDGET_DEFAULTS.toleranceBytes, Math.floor(aim * toleranceRatio)),
  };
}

export const DEFAULT_HYDRATE_BUDGET: HydrateBudget = {
  aimBytes: HYDRATE_BUDGET_DEFAULTS.aimBytes,
  ceilingBytes: HYDRATE_BUDGET_DEFAULTS.ceilingBytes,
  toleranceBytes: HYDRATE_BUDGET_DEFAULTS.toleranceBytes,
};

export function readHydrateOptions(params: Record<string, unknown>): HydrateOptions {
  const malformed: string[] = [];

  let attach: ReadonlySet<AttachableGroup> = ALL_GROUPS;
  if (params.attach !== undefined) {
    if (Array.isArray(params.attach) && params.attach.every(isAttachableGroup)) {
      attach = new Set(params.attach);
    } else {
      attach = NO_GROUPS;
      malformed.push("attach");
    }
  }

  let budget = DEFAULT_HYDRATE_BUDGET;
  if (params.budget !== undefined) {
    if (typeof params.budget === "number" && Number.isFinite(params.budget) && params.budget >= 0) {
      budget = budgetForAim(params.budget);
    } else {
      malformed.push("budget");
    }
  }

  let refresh: ReadonlySet<string> = new Set();
  if (params.refresh !== undefined) {
    if (Array.isArray(params.refresh) && params.refresh.every((name) => typeof name === "string")) {
      refresh = new Set(params.refresh.map((name) => name.trim()).filter(Boolean));
    } else {
      malformed.push("refresh");
    }
  }

  return { attach, budget, refresh, malformed };
}

/** True when the caller asked for today's pointer-only result. */
export function pointersOnly(options: HydrateOptions): boolean {
  return options.attach.size === 0;
}
