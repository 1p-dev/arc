/**
 * When a chat steps out from a plan to an account that bills per use, when the plan's limit really resets. Read as the
 * chat moves, since a limit's record is cleared once it is over. A plan the chat has left twice takes it back only after
 * that time (`return-to-plan.ts`), never after a short rest, since each step out loads the history again. Where nobody
 * states the time, it does once it has answered a try (`plan-try.ts`). Another plan with room may take the chat at once.
 */

import { isProviderStatedUsageCooldownActive } from "../../canon/availability.js";
import type { LeftPlan } from "../../config/sessions/account-move.js";
import type { PlanDeparture } from "../../config/sessions/types.js";
import { getActiveModelCooldown, isNoLimitReason } from "./model-cooldowns.js";
import { heldReadingOf, type PlacementReading } from "./placement-reading.js";
import { planPassedTry } from "./plan-try.js";
import { accountKindOfStoredProfile } from "./routability.js";
import type { AuthProfileStore } from "./types.js";

/** What a move means for a later way back (`config/sessions/account-move.ts`). */
export type AccountMoveFacts = {
  /** From a plan to an account that bills per use. */
  leftPlan?: LeftPlan;
};

/** A router's rest shorter than this is no usage limit. */
const SHORT_REST_MS = 10 * 60 * 1000;

/** Whether `standIn` bills per use while `own` is on a plan or included: the case in which a chat goes back. */
export function billsInPlaceOfPlan(
  store: AuthProfileStore,
  standIn: string,
  own: string,
  modelId: string | undefined,
): boolean {
  const ownKind = accountKindOfStoredProfile(store, own, modelId);
  return (
    accountKindOfStoredProfile(store, standIn, modelId) === "api" &&
    (ownKind === "subscription" || ownKind === "included")
  );
}

type UsageOf = (profileId: string, now: number) => PlacementReading | undefined;

/** When the plan's limit resets: the time its provider stated, else its full window's, else its next window's. */
function planResetAt(
  store: AuthProfileStore,
  profileId: string,
  modelId: string | undefined,
  now: number,
  usageOf: UsageOf,
): number | undefined {
  const stats = store.usageStats?.[profileId];
  if (isProviderStatedUsageCooldownActive(stats, now)) {
    return stats?.usageCooldownUntil;
  }
  const onModel = modelId ? getActiveModelCooldown(store, profileId, modelId, now) : undefined;
  if (onModel && onModel.until - now > SHORT_REST_MS && !isNoLimitReason(onModel.reason)) {
    return onModel.until;
  }
  const windows = (usageOf(profileId, now)?.windows ?? []).flatMap((window) =>
    window.accountWide !== false && window.resetAt !== undefined && window.resetAt > now
      ? [{ resetAt: window.resetAt, full: window.blocked === true || window.usedPercent >= 100 }]
      : [],
  );
  const full = windows.filter((window) => window.full).map((window) => window.resetAt);
  if (full.length > 0) {
    return Math.max(...full);
  }
  return windows.length > 0 ? Math.min(...windows.map((window) => window.resetAt)) : undefined;
}

export function accountMoveFacts(params: {
  store: AuthProfileStore;
  from: string;
  to: string;
  modelId?: string;
  now?: number;
  usageOf?: UsageOf;
}): AccountMoveFacts {
  const { store, from, to, modelId } = params;
  if (!billsInPlaceOfPlan(store, to, from, modelId)) {
    return {};
  }
  const resetsAt = planResetAt(store, from, modelId, params.now ?? Date.now(), params.usageOf ?? heldReadingOf);
  return { leftPlan: { plan: from, ...(resetsAt !== undefined ? { resetsAt } : {}) } };
}

/** How often a chat leaves a plan before the plan has to have reset to take it back. */
const FREE_DEPARTURES = 2;

/** Whether the plan may take the chat, going by how the chat left it. Whether it has room is asked apart. */
export function mayGoToPlan(params: {
  plans: Record<string, PlanDeparture> | undefined;
  plan: string;
  modelId?: string;
  now?: number;
}): boolean {
  const { plan, modelId, now = Date.now() } = params;
  const departure = params.plans?.[plan];
  if (!departure || departure.left < FREE_DEPARTURES) {
    return true;
  }
  return departure.resetsAt !== undefined
    ? now >= departure.resetsAt
    : planPassedTry({ profileId: plan, ...(modelId ? { modelId } : {}), leftAt: departure.at });
}
