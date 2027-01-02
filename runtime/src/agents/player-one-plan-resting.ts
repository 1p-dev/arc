/**
 * A Player One AI plan account resting because its allowance is used up (A-1201-11, A3), and the plan's buy page.
 *
 * The refusal that used the plan up rests its account until the window resets (`player-one-plan-refusal.ts`). Every
 * later turn while it rests meets the rest before any request: the model walk passes the candidate over
 * (`model-fallback.ts`), or the run finds no usable account (`pi-embedded-runner/run.ts`). Both ask here, so those
 * turns end with the same used-up card as the refusal did, not a generic "rate-limited" one.
 *
 * Kept light (no Vault, no plan runner): the model walk imports it.
 */
import { isProviderStatedUsageWindowReason } from "../canon/availability.js";
import {
  isPlayerOnePlanAccount,
  parsePlayerOnePlanTier,
  PLAYER_ONE_PLAN_META_KEY,
  PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
  playerOnePlanIdOfProfile,
  type PlayerOnePlanTier,
} from "../canon/player-one-plans.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { isProfileInUsageCooldown } from "./auth-profiles/usage.js";
import { PlayerOnePlanUsedUpError } from "./player-one-plan-used-up.js";
import { getProvider } from "./providers/store.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Cap any stale far-future cooldown timestamp (e.g. a 285-year one-off window) to 31 days. */
const PLAYER_ONE_PLAN_MAX_REST_MS = 31 * DAY_MS;

export function isPlayerOnePlanUsedUpRestReason(reason: string | undefined): boolean {
  if (isProviderStatedUsageWindowReason(reason)) {
    return true;
  }
  return typeof reason === "string" && reason.trim().toLowerCase() === "meter";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readPlanSummaryEntry(profileId: string, read: typeof getProvider): Record<string, unknown> | undefined {
  const planId = playerOnePlanIdOfProfile(profileId);
  if (!planId) {
    return undefined;
  }
  const marker = read(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID)?.meta?.[PLAYER_ONE_PLAN_META_KEY];
  const plans = isRecord(marker) && Array.isArray(marker.plans) ? marker.plans : [];
  return plans.find((entry): entry is Record<string, unknown> => isRecord(entry) && entry.id === planId);
}

/**
 * The plan's buy page (https) as the last plan check recorded it on the marker (`meta.planCheck.plans[].buyUrl`,
 * written by `agents/providers/player-one-plans.ts`), or undefined.
 */
export function playerOnePlanBuyUrl(profileId: string, read: typeof getProvider = getProvider): string | undefined {
  try {
    const plan = readPlanSummaryEntry(profileId, read);
    const url = typeof plan?.buyUrl === "string" ? plan.buyUrl : undefined;
    return url && new URL(url).protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The plan's tier (`"free-trial"` or `"paid"`) as recorded on the marker (`meta.planCheck.plans[].tier`), or
 * undefined when absent or unknown.
 */
export function playerOnePlanTier(
  profileId: string,
  read: typeof getProvider = getProvider,
): PlayerOnePlanTier | undefined {
  try {
    return parsePlayerOnePlanTier(readPlanSummaryEntry(profileId, read)?.tier);
  } catch {
    return undefined;
  }
}

/** Whether the marker holds `profileId`'s plan as neither used up nor suspended; false when it can't be read. */
export function isPlayerOnePlanActive(profileId: string, read: typeof getProvider = getProvider): boolean {
  try {
    const plan = readPlanSummaryEntry(profileId, read);
    return plan !== undefined && plan.status !== "exhausted" && plan.status !== "suspended";
  } catch {
    return false;
  }
}

/**
 * The used-up refusal for a turn whose every account is a Player One AI plan resting on its used-up window; undefined
 * when any account is not, or rests for another reason.
 */
export function playerOnePlanUsedUpWhileResting(params: {
  store: AuthProfileStore;
  profileIds: readonly (string | undefined)[];
  model?: string;
  now: number;
  buyUrl?: (profileId: string) => string | undefined;
  tier?: (profileId: string) => PlayerOnePlanTier | undefined;
  /** What the model before it ended on, kept as the refusal's cause. */
  cause?: unknown;
}): PlayerOnePlanUsedUpError | undefined {
  const ids = params.profileIds.filter((id): id is string => typeof id === "string" && id.length > 0);
  const resting = (id: string) =>
    isPlayerOnePlanAccount(id) &&
    isProfileInUsageCooldown(params.store, id, params.now) &&
    isPlayerOnePlanUsedUpRestReason(params.store.usageStats?.[id]?.usageCooldownReason);
  const [first] = ids;
  if (!first || !ids.every(resting)) {
    return undefined;
  }
  const rawUntil = params.store.usageStats?.[first]?.usageCooldownUntil;
  const until =
    typeof rawUntil === "number" && Number.isFinite(rawUntil)
      ? Math.min(rawUntil, params.now + PLAYER_ONE_PLAN_MAX_REST_MS)
      : undefined;
  return new PlayerOnePlanUsedUpError({
    ...(params.model ? { model: params.model } : {}),
    profileId: first,
    until,
    now: params.now,
    buyUrl: (params.buyUrl ?? playerOnePlanBuyUrl)(first),
    tier: (params.tier ?? playerOnePlanTier)(first),
    cause: params.cause,
  });
}
