/**
 * Where a provider's accounts stand for one harness: which are in its pool, which are resting and until when, and which
 * can bill.
 *
 * The pool is the routing system's own placement, read the way a chat turn reads it (`routableFor: "chat"`: the
 * operator's order, accounts kept out of automatic use left out), so there is no pool of its own to keep in step. An
 * account the operator parked, or whose sign-in is dead and no longer serves, is not in the pool: neither comes back
 * with time, so neither says when the pool does. An account whose sign-in can no longer be refreshed but whose token
 * still serves stays in, as the selector still offers it.
 */

import { resolveAuthProfileOrder } from "../../agents/auth-profiles/order.js";
import { storedProfileCanBill } from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isProfileInCooldown, resolveProfileUnusableUntil } from "../../agents/auth-profiles/usage.js";
import {
  hasTerminalOAuthRefreshEvidence,
  isOperatorDisableActive,
  isUsageCooldownActive,
} from "../../canon/availability.js";
import type { PlayerOneConfig } from "../../config/config.js";

export type PoolAccount = {
  profileId: string;
  /** The account is a key that can add to a bill ("this key can bill"); a plan or subscription account is not. */
  canBill: boolean;
  /** Set while the account is resting: when it is usable again, and what rested it (`5h-limit`, `rate-limit-burst`, ...). */
  restingUntil?: number;
  reason?: string;
};

export type PoolStanding = { accounts: PoolAccount[] };

/**
 * When `accounts` are out until one returns: the first to return, when there is at least one and every one of them is
 * resting and says when it is back. Undefined while any can serve, and for none at all.
 */
export function firstToReturn(accounts: readonly PoolAccount[]): { until: number; reason?: string } | undefined {
  let first: PoolAccount | undefined;
  for (const account of accounts) {
    if (account.restingUntil === undefined) {
      return undefined;
    }
    if (!first || account.restingUntil < (first.restingUntil as number)) {
      first = account;
    }
  }
  return first ? { until: first.restingUntil as number, ...(first.reason ? { reason: first.reason } : {}) } : undefined;
}

export function readPoolStanding(params: {
  store: AuthProfileStore;
  provider: string;
  cfg?: PlayerOneConfig;
  now: number;
}): PoolStanding {
  const { store, provider, cfg, now } = params;
  const order = resolveAuthProfileOrder({ cfg, store, provider, routableFor: "chat" });
  const accounts: PoolAccount[] = [];
  for (const profileId of order) {
    const stats = store.usageStats?.[profileId];
    const unusable = isProfileInCooldown(store, profileId, now);
    if (
      isOperatorDisableActive(store.operatorDisabled?.[profileId], now) ||
      (unusable && hasTerminalOAuthRefreshEvidence(stats?.oauthRefreshFailure))
    ) {
      continue;
    }
    const until = stats && unusable ? resolveProfileUnusableUntil(stats) : null;
    accounts.push({
      profileId,
      canBill: storedProfileCanBill(store, profileId),
      ...(until && until > now ? { restingUntil: until } : {}),
      // The reason is the usage cooldown's: an account resting on a transient failure alone has none to give.
      ...(until && until > now && stats?.usageCooldownReason && isUsageCooldownActive(stats, now)
        ? { reason: stats.usageCooldownReason }
        : {}),
    });
  }
  return { accounts };
}
