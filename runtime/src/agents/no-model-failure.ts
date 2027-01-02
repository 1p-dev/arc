/**
 * The refusal for a turn with no model to run on: the saved accounts can't be
 * read, the turn's pool holds no account that can chat, no provider is
 * connected, or every connected account was placed in the not-routable list
 * (routable model lists plan, phase 1). The last is asked where the router is
 * primed: did the route drop a provider as not routable? A chat whose picked
 * account its router doesn't list right now is told that instead (`unlistedPickFailure`).
 */

import type { PlayerOneConfig } from "../config/config.js";
import { everyAccountOffInArc, isRouterConnectionAccount } from "./auth-profiles/account-use-refusal.js";
import { accountOffMessage } from "./auth-profiles/named-account-off.js";
import { servedKindsOfStoredProfile } from "./auth-profiles/routability.js";
import { ensureAuthProfileStore, getAuthStoreLoadError } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import {
  accountsUnreadableFailure,
  allOffInArcFailure,
  createModelFallbackFailureError,
  ModelFallbackFailureError,
  noConnectedProviderFailure,
  noRoutableModelFailure,
  nothingToAskCard,
  presentTerminalModelFailure,
} from "./model-fallback-failure.js";
import { isAccountPoolListUnreadable, listAccountPools, readAccountPool } from "./routing/pools-store.js";
import { noChatAccountInPool, type ResolvedRoute, resolveRoute } from "./routing/router.js";
import type { TurnContextInput } from "./turn-use-scope.js";

/** True when the default route has no model because every connected account is kept out of automatic use. */
export function routeIsEmptyBecauseNotRoutable(cfg: PlayerOneConfig | undefined): boolean {
  try {
    const route = resolveRoute({ cfg: cfg ?? {}, context: {} });
    return (
      !route.primary &&
      (route.dropped ?? []).some(
        (row) =>
          row.reason === "account_not_routable" ||
          row.reason === "model_not_routable" ||
          row.reason === "router_name" ||
          row.reason === "not_used_in_arc",
      )
    );
  } catch {
    return false;
  }
}

/**
 * Whether the saved accounts hold one that can chat and every one that can is switched off in Arc, wherever its pool.
 * A router connection has no switch: its copies are the accounts. One on, an account used only when picked included,
 * or accounts that can't be read, say nothing of this.
 */
export function everyChatAccountOffInArc(): boolean {
  try {
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    const chatAccounts = Object.keys(store.profiles).filter(
      (id) => servedKindsOfStoredProfile(store, id).includes("chat") && !isRouterConnectionAccount(store, id),
    );
    return everyAccountOffInArc(store, chatAccounts);
  } catch {
    return false;
  }
}

/** Whether the saved accounts can't be read now: they then read as empty, which says nothing of what is connected. */
function accountsUnreadable(): boolean {
  try {
    ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    return getAuthStoreLoadError() !== undefined;
  } catch {
    return true;
  }
}

/** An account from the config (`<provider>:config`), which has no stored sign-in. */
const CONFIG_ACCOUNT_SUFFIX = ":config";

/**
 * Why the turn's route names no model, when that is because its pool holds no account that can chat while the install
 * has one elsewhere. An empty named pool is refused by the route itself (`formatPoolRefusalReason`); Default isn't,
 * since a provider that needs no account may still serve there, so it is asked here, once nothing did. It names the
 * pool: a reader who isn't the owner gets the bare neutral sentence instead (`poolRefusalMessageForAudience`), never
 * the failure built from it, whose title and link say more.
 */
export function poolWithoutChatAccountReason(route: ResolvedRoute | undefined): string | undefined {
  const found = poolWithoutChatAccount(route);
  return found && `${found.why} ${found.fix}`;
}

function poolWithoutChatAccount(
  route: ResolvedRoute | undefined,
): { why: string; fix: string; unreadable?: true } | undefined {
  if (route?.source !== "none" || !route.poolId || route.poolRefused || route.poolStoreUnavailableFenced) {
    return undefined;
  }
  if (accountsUnreadable()) {
    // They read as empty, which says nothing of this pool's.
    return undefined;
  }
  try {
    const pool = readAccountPool(route.poolId);
    if (!pool) {
      return undefined;
    }
    if (isAccountPoolListUnreadable(pool.id)) {
      return { ...noChatAccountInPool(pool), unreadable: true };
    }
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    const canChat = (id: string): boolean =>
      store.profiles[id] ? servedKindsOfStoredProfile(store, id).includes("chat") : id.endsWith(CONFIG_ACCOUNT_SUFFIX);
    if (pool.accountOrder.some(canChat)) {
      return undefined;
    }
    // With no chat account anywhere, connecting one is the fix, not another pool.
    const elsewhere =
      Object.keys(store.profiles).some(canChat) || listAccountPools().some((other) => other.accountOrder.some(canChat));
    return elsewhere ? noChatAccountInPool(pool) : undefined;
  } catch {
    return undefined;
  }
}

function poolWithoutChatAccountFailure(
  { why, fix, unreadable }: { why: string; fix: string; unreadable?: true },
  route: ResolvedRoute | undefined,
  ownMessage: boolean,
): ModelFallbackFailureError {
  const message = `${why} ${fix}`;
  return new ModelFallbackFailureError(message, {
    attempts: [],
    presentation: {
      ...presentTerminalModelFailure({ attempts: [], reason: "no_usable_account" }),
      noAnswer: nothingToAskCard(
        unreadable
          ? { reason: "pools_unreadable" }
          : {
              reason: "pool_no_chat_account",
              ...(route?.poolName ? { pool: route.poolName } : {}),
              ...(route?.poolId ? { poolId: route.poolId } : {}),
            },
        ownMessage,
      ),
      title: "No account can answer",
      message,
      action: { label: "Review accounts", path: "/admin/accounts" },
      why: message,
      remedy: `What you can do: ${fix.charAt(0).toLowerCase()}${fix.slice(1)}`,
    },
  });
}

/** For the owner. `route` is the turn's own: its pool is the one named. Without it no pool is judged. */
export function noModelToRunOnFailure(
  cfg: PlayerOneConfig | undefined,
  route?: ResolvedRoute,
  /** The refused message was the owner's own (`runAnswersOwnersMessage`): the card may ask to send it again. */
  ownMessage = false,
): ModelFallbackFailureError {
  if (accountsUnreadable()) {
    return accountsUnreadableFailure();
  }
  const emptyPool = poolWithoutChatAccount(route);
  if (emptyPool) {
    return poolWithoutChatAccountFailure(emptyPool, route, ownMessage);
  }
  if (!routeIsEmptyBecauseNotRoutable(cfg)) {
    return noConnectedProviderFailure(process.env, ownMessage);
  }
  return everyChatAccountOffInArc() ? allOffInArcFailure(ownMessage) : noRoutableModelFailure(ownMessage);
}

/**
 * The refusal for a turn with no model to run on in a chat whose picked account its router doesn't list right now: that
 * account's own reason, worded for whoever reads the turn, as the fallback walk refuses a pick that names a model too.
 */
export function unlistedPickFailure(params: {
  store: AuthProfileStore;
  profileId: string;
  turn?: TurnContextInput;
}): ModelFallbackFailureError {
  const { store, profileId, turn } = params;
  const code = "not_listed_by_router";
  const error = accountOffMessage(store, { profileId, code }, turn);
  return createModelFallbackFailureError({
    message: error,
    attempts: [
      { provider: profileId.slice(0, profileId.indexOf(":")), model: "", error, reason: "no_usable_account", code },
    ],
  });
}
