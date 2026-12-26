/**
 * A turn held to one account: the person pressed a button that names it, so no other account and no other model may
 * answer, and no other pays. With the account unable to answer, the turn ends with that account's own reason.
 */

import { isUsageCooldownActive } from "../../canon/availability.js";
import { isProfileModelInCooldown } from "./model-cooldowns.js";
import type { AuthProfileStore } from "./types.js";

export type HeldAccount = {
  profileId: string;
  /** Ask it although Arc paused it after an error ("Try again"). A limit, a switch-off or a failed sign-in still stands. */
  evenPausedByArc?: true;
};

/**
 * Whether an account rests only because Arc paused it after an error: no limit of the provider's, no time the provider
 * asked Arc to wait for, no sign-in that failed.
 */
export function isPausedByArcAlone(store: AuthProfileStore, profileId: string, now: number): boolean {
  const stats = store.usageStats?.[profileId];
  return (
    (stats?.cooldownUntil ?? 0) > now &&
    !isUsageCooldownActive(stats, now) &&
    !((stats?.disabledUntil ?? 0) > now) &&
    !((stats?.nextProbeAt ?? 0) > now) &&
    !stats?.oauthRefreshFailure &&
    !((stats?.failureCounts?.rate_limit ?? 0) > 0)
  );
}

/** Whether a held turn asks its account for this model although the account rests. */
export function asksHeldAccountAtRest(
  held: HeldAccount | undefined,
  params: { store: AuthProfileStore; modelId: string; now: number; unreachable: (profileId: string) => boolean },
): boolean {
  if (!held?.evenPausedByArc) {
    return false;
  }
  const { store, modelId, now } = params;
  const { profileId } = held;
  if (isProfileModelInCooldown(store, profileId, modelId, now)) {
    return false;
  }
  const rests = (store.usageStats?.[profileId]?.cooldownUntil ?? 0) > now;
  return isPausedByArcAlone(store, profileId, now) || (!rests && params.unreachable(profileId));
}
