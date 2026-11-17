/**
 * Where a provider's accounts stand for one harness: which are in its pool, which are resting and until when, and which
 * can bill.
 *
 * The pool is the routing system's own placement, read the way a chat turn reads it (`routableFor: "chat"`: the
 * operator's order, accounts kept out of automatic use left out), so there is no pool of its own to keep in step. An
 * account the operator parked, or whose sign-in is known dead, is not in the pool: neither comes back with time, so
 * neither says when the pool does.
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

export type PoolStanding = {
  accounts: PoolAccount[];
  /** Every account of the pool is resting and each says when it returns. False for an empty pool. */
  allResting: boolean;
  /** When the first of them returns. */
  earliestReturn?: number;
};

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
    if (
      isOperatorDisableActive(store.operatorDisabled?.[profileId], now) ||
      hasTerminalOAuthRefreshEvidence(stats?.oauthRefreshFailure)
    ) {
      continue;
    }
    const until = stats && isProfileInCooldown(store, profileId, now) ? resolveProfileUnusableUntil(stats) : null;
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
  const returns = accounts.map((account) => account.restingUntil);
  const allResting = accounts.length > 0 && returns.every((at) => at !== undefined);
  return {
    accounts,
    allResting,
    ...(allResting ? { earliestReturn: Math.min(...(returns as number[])) } : {}),
  };
}
