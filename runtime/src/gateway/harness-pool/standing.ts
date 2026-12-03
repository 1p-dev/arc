/**
 * Where a provider's accounts stand for one harness: which are in its pool, which are resting and until when, and which
 * can bill.
 *
 * A harness's pool is its own list (`list.ts`): the caller hands the list's accounts of this provider, in the list's
 * order, and they are read here in the order they are tried, a resting one after those that can serve, the soonest
 * back first, as the walk tries them (`agents/auth-profiles/order.ts`). A caller that is not a harness (a seat's key
 * an agent used on a server) has no list: its pool is the routing system's own placement, read the way a chat turn
 * reads it (`routableFor: "chat"`, the operator's order). Either way an account the operator parked, or whose sign-in
 * is dead and no longer serves, is not in the pool: neither comes back with time, so neither says when the pool does.
 * An account whose sign-in can no longer be refreshed but whose token still serves stays in, as the selector still
 * offers it.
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
import { hasMixedListedProviders, resolveMixedListedProfileOrder } from "./mixed-order.js";
import { resolveRouterAccountFamily } from "./router-family.js";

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
  /** A harness's list: its accounts of this provider, in the list's order (`usableListedAccounts`). */
  listed?: readonly string[];
}): PoolStanding {
  const { store, provider, cfg, now } = params;
  const order = params.listed
    ? hasMixedListedProviders(store, provider, params.listed)
      ? resolveMixedListedProfileOrder({ cfg, store, listed: params.listed, now })
      : resolveAuthProfileOrder({ cfg, store, provider, listed: params.listed })
    : resolveAuthProfileOrder({ cfg, store, provider, routableFor: "chat" });
  const accounts: PoolAccount[] = [];
  for (const profileId of order) {
    const stats = store.usageStats?.[profileId];
    const unusable = isProfileInCooldown(store, profileId, now);
    if (
      isOperatorDisableActive(store.operatorDisabled?.[profileId], now) ||
      (unusable && hasTerminalOAuthRefreshEvidence(stats?.oauthRefreshFailure)) ||
      resolveRouterAccountFamily(store, profileId)?.disabledInRouter === true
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
