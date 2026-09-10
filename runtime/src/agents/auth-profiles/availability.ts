import { isAccountUsable, resolveAccountAvailability } from "../../canon/availability.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import type { AuthProfileStore } from "./types.js";
import { credentialExpiryOf, getSoonestCooldownExpiry, isProfileInCooldown } from "./usage.js";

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
export type ProviderCapacity = { status: "available" } | { status: "exhausted"; retryAt: number | null };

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
 *
 * The one exception is the orchestrator's RESUME gate, and it is deliberately
 * not folded in here. After a job has already burned a recovery attempt on
 * capacity, the coarse answer is the reported loop: every model in the worker's
 * chain cooled down, one free account on an unrelated provider, and this reports
 * `available`, so the coordinator is re-dispatched into the same dead chain and
 * burns the next attempt (#505). That gate asks `resolveChainCapacity` below,
 * which is scoped to the chain the turn would actually walk. It costs config
 * plus model resolution, which is why it runs once per resume tick and only
 * after this cheap question has said yes -- never per dispatch.
 */
export function resolveProviderCapacity(params: { store: AuthProfileStore; now?: number }): ProviderCapacity {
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

/**
 * Can any account on any model in THIS chain serve a turn right now, and if
 * not, when does the first one come back?
 *
 * Scoped to the chain, not the instance, and answered by canon's per-account
 * verdict directly. Note what that does and does not buy: since 007dab4a3 the
 * older predicates (`isProfileInCooldown`) are themselves wrappers over the
 * same verdict, so this is not a stricter answer than they would give -- an
 * operator-disabled or terminally dead account (ruling 27) reads as unusable
 * either way. Calling canon here rather than the wrapper is about ownership:
 * this is the job layer's first direct canon consumer (#505 part 2), and a
 * reader should not have to unwrap a legacy name to find the verdict.
 *
 * `retryAt` is the soonest `until` across every unusable account in the chain,
 * or null when none carries a window at all. That second shape means every
 * account in the chain is unusable for a reason waiting will not fix, and a
 * caller must route it to the budget-and-escalate path rather than wait.
 *
 * A chain with no configured profiles for any of its providers reports
 * `available`, for the same reason the instance-wide question does: absence of
 * evidence is not a cooldown.
 */
export type ChainCapacity = { status: "available" } | { status: "exhausted"; retryAt: number | null; chain: string[] };

export function resolveChainCapacity(params: {
  store: AuthProfileStore;
  /** "provider/model" strings, primary first, as `resolveRunModelChain` returns. */
  chain: readonly string[];
  now?: number;
}): ChainCapacity {
  const now = params.now ?? Date.now();
  const providers = new Set<string>();
  for (const ref of params.chain) {
    const slash = ref.indexOf("/");
    const provider = slash > 0 ? ref.slice(0, slash) : ref;
    if (provider.trim()) {
      providers.add(normalizeProviderIdForAuth(provider.trim()));
    }
  }
  let sawProfile = false;
  let soonest: number | null = null;
  for (const [profileId, cred] of Object.entries(params.store.profiles ?? {})) {
    if (!providers.has(normalizeProviderIdForAuth(cred.provider))) {
      continue;
    }
    sawProfile = true;
    const verdict = resolveAccountAvailability({
      stats: params.store.usageStats?.[profileId],
      provider: cred.provider,
      profileId,
      operatorDisable: params.store.operatorDisabled?.[profileId],
      credentialExpiresAt: credentialExpiryOf(cred),
      now,
    });
    if (isAccountUsable(verdict)) {
      return { status: "available" };
    }
    const until = "until" in verdict ? verdict.until : undefined;
    if (typeof until === "number" && Number.isFinite(until) && until > now) {
      soonest = soonest === null ? until : Math.min(soonest, until);
    }
  }
  if (!sawProfile) {
    return { status: "available" };
  }
  return { status: "exhausted", retryAt: soonest, chain: [...params.chain] };
}
