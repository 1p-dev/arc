import type { AuthProfileStore } from "./types.js";
import { getSoonestCooldownExpiry, isProfileInCooldown } from "./usage.js";

/**
 * Whether ANY configured account on this instance can currently serve a model
 * turn, and when the first one comes back if none can.
 *
 * `retryAt` is the soonest recorded cooldown expiry (ms epoch), or null when no
 * account carries a window at all -- that second shape means every account is
 * unusable for a reason waiting will not fix (disabled, billing, revoked auth),
 * so a caller that is deciding whether to wait must escalate instead of
 * sleeping on a window that never arrives.
 */
export type ProviderCapacity =
  | { status: "available" }
  | { status: "exhausted"; retryAt: number | null };

/**
 * Ask the coarse, instance-wide question: is there any capacity at all?
 *
 * Deliberately NOT scoped to one agent's model chain. A caller like the job
 * orchestrator is deciding whether starting ANY turn can succeed, and resolving
 * a specific chain would need config plus model resolution for an answer that is
 * strictly narrower than the decision. Erring wide is also the safe direction
 * here: with one account free this reports `available` and callers keep their
 * existing behaviour, so the answer only changes anything in the total-
 * exhaustion case -- which is exactly the case that currently fails badly.
 *
 * An empty store reports `available`. No profiles means no cooldown evidence,
 * and a caller must not read "nothing is configured" as "wait for capacity".
 */
export function resolveProviderCapacity(params: {
  store: AuthProfileStore;
  now?: number;
}): ProviderCapacity {
  const profileIds = Object.keys(params.store.profiles ?? {});
  if (profileIds.length === 0) {
    return { status: "available" };
  }
  const now = params.now ?? Date.now();
  if (profileIds.some((profileId) => !isProfileInCooldown(params.store, profileId, now))) {
    return { status: "available" };
  }
  const soonest = getSoonestCooldownExpiry(params.store, profileIds);
  return {
    status: "exhausted",
    // getSoonestCooldownExpiry can hand back an already-passed timestamp; a
    // caller waiting on it would wake immediately and thrash. Only a genuinely
    // future window is a wait instruction.
    retryAt: soonest !== null && Number.isFinite(soonest) && soonest > now ? soonest : null,
  };
}
