/**
 * Which accounts a turn asks for its route's first model, when a default or a rule names one
 * (`provider/model@account`): the accounts the list names for that model, in its order, then the pool's others in the
 * pool's order, and only then the next model. Naming an account says who goes first, not that nobody else may answer.
 * An account the owner keeps back (`auth.placement.reserve`) is the last of the pool's others, so it serves once they
 * have no room.
 *
 * The order itself (`auth-profiles/order.ts`) still leaves out accounts that are off, paused, resting or kept for hand
 * picks, and never leaves the pool.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import {
  isOnForChat,
  parsePinnedModelOverride,
  resolvePinnedTurnAllowedProfiles,
} from "../auth-profiles/payer-affinity.js";
import { resolvePlacementStrategy } from "../auth-profiles/place-session-account.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { modelKey } from "../model-key.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { DEFAULT_ACCOUNT_POOL_ID, isPoolListFenced, readAccountPool } from "./pools-store.js";
import { type ResolvedRoute, resolveRouteFallbacksForTurn } from "./router.js";

export type RouteAccounts = {
  /** Every account the first model may use, the one that goes first in front. */
  order: string[];
  /** `order` is the order to ask them in (`allowedInOrder`). Otherwise it only says who may be asked. */
  inOrder: boolean;
  /** What follows the first model. */
  next: string[];
};

/** Whether a chat on this pool may use the account: any account may be used where no pool draws a line. */
export function inPool(profileId: string, poolId: string | undefined): boolean {
  if (!isPoolListFenced(poolId)) {
    return true;
  }
  try {
    return (
      readAccountPool(poolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID)?.accountOrder.includes(profileId) ===
      true
    );
  } catch {
    return false;
  }
}

/** The account the owner keeps back while the pool's others have room. */
function reservedAccount(cfg: PlayerOneConfig | undefined, poolId: string | undefined): string | undefined {
  return resolvePlacementStrategy(cfg, poolId ? { poolId } : undefined) === "reserve"
    ? cfg?.auth?.placement?.reserve?.trim()
    : undefined;
}

/** Undefined when the route names no account for its first model. */
export function routeAccounts(params: {
  cfg: PlayerOneConfig | undefined;
  store: AuthProfileStore;
  route: ResolvedRoute | undefined;
  poolId?: string;
  /** The chat's own account, picked or placed: it goes before the one the route names. */
  own?: string;
  /** What follows the first model when it isn't the route's own list: a scheduled job's saved fallbacks. */
  fallbacks?: readonly string[];
}): RouteAccounts | undefined {
  const { store, route, poolId } = params;
  if (!route || route.source === "none" || !route.primaryProfileId) {
    return undefined;
  }
  const { provider, model } = route.primary;
  // One that left the chat's pool since (a queued message's) is no longer the chat's to use.
  const own = params.own && inPool(params.own, poolId) ? params.own : undefined;
  const first = own ?? route.primaryProfileId;
  const key = modelKey(provider, model);
  const fallbacks = params.fallbacks ?? route.fallbacks;
  const entries = fallbacks.map((raw) => {
    const parsed = parsePinnedModelOverride(raw);
    const slash = parsed.model.indexOf("/");
    return {
      raw,
      sameModel: slash > 0 && modelKey(parsed.model.slice(0, slash), parsed.model.slice(slash + 1)) === key,
      profileId: parsed.profileId,
    };
  });
  const listNames = [
    route.primaryProfileId,
    ...entries.flatMap((entry) => (entry.sameModel && entry.profileId ? [entry.profileId] : [])),
  ];
  const reachable = (
    resolvePinnedTurnAllowedProfiles({
      store,
      profileId: first,
      provider,
      modelId: model,
      ...(poolId ? { poolId } : {}),
    }) ?? [first]
  ).filter(
    (id) =>
      id === first ||
      normalizeProviderIdForAuth(store.profiles[id]?.provider ?? "") === normalizeProviderIdForAuth(provider),
  );
  // An account that is only when picked answers for no named one: it is asked only where the list or the chat names it.
  const allowed = reachable.filter(
    (id) => id === first || listNames.includes(id) || isOnForChat(store, id, model, provider),
  );
  // No pool draws a line, or the provider allows no switching between accounts: the list is read as it is written.
  if (!isPoolListFenced(poolId) || reachable.length === 1) {
    const written = resolveRouteFallbacksForTurn({
      route: { ...route, fallbacks: [...fallbacks] },
      primaryProvider: provider,
      primaryModel: model,
      primaryAllowedProfileIds: allowed,
    });
    return { order: allowed, inOrder: false, next: written ?? [...fallbacks] };
  }
  const named = listNames.filter((id) => allowed.includes(id));
  const reserved = reservedAccount(params.cfg, poolId);
  const others = allowed.filter((id) => id !== reserved);
  return {
    // `allowed` again at the end: the reserved account, where it is one of them.
    order: [...new Set([first, ...named, ...others, ...allowed])],
    inOrder: true,
    // Its other entries for this model were asked above, each account once.
    next: entries.filter((entry) => !entry.sameModel).map((entry) => entry.raw),
  };
}
