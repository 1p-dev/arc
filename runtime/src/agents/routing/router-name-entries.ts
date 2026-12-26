/**
 * Entries written on a router's own name (`<router>/<model>`), once accounts are synced behind that router. Routing
 * then runs the router's models on those accounts and never on the plain connection (`auth-profiles/order.ts`), so such
 * an entry cannot answer. The save gate refuses a new one (`diagnostics-router-name.ts`), and a route that skips a
 * stored one says so (`router.ts`). Both ask here.
 *
 * Only what is stored decides, never whether an account can serve right now: a paused, resting or unreachable account
 * changes nothing. A store that cannot be read names no provider.
 */

import { isRouterConnectionAccount } from "../auth-profiles/account-use-refusal.js";
import { readAccountPlace } from "../auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { listAccountPools } from "./pools-store.js";

/** Whether an entry on `provider` is written on the name of a router that answers through its accounts only. */
export type RouterNameCheck = (provider: string) => boolean;

/**
 * With account pools: every stored account of the provider is a router connection with synced accounts. Without pools
 * the connection still answers while it is on for chat, so it must also be off there.
 */
export function routerNameCheck(store: AuthProfileStore, opts: { pools: boolean }): RouterNameCheck {
  return (provider) => {
    const key = normalizeProviderIdForAuth(provider);
    const accounts = Object.entries(store.profiles)
      .filter(([, credential]) => normalizeProviderIdForAuth(credential.provider) === key)
      .map(([id]) => id);
    return (
      accounts.length > 0 &&
      accounts.every(
        (id) =>
          isRouterConnectionAccount(store, id) &&
          (opts.pools || readAccountPlace(store, id, "chat") === "not_routable"),
      )
    );
  };
}

/** The check over what this install stores now; `pools` when the caller has already read whether it has any. */
export function readRouterNameCheck(opts: { pools?: boolean } = {}): RouterNameCheck {
  try {
    return routerNameCheck(ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }), {
      pools: opts.pools ?? listAccountPools().length > 0,
    });
  } catch {
    return () => false;
  }
}
