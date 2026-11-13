/**
 * An account's place, kept with the credentials (routable model lists plan,
 * phase 1): `routable` is picked by Player One by itself and used as failover,
 * `not_routable` only when it is chosen on purpose. Deliberately its own store
 * key, beside the account order and the account switch: not inside
 * `usageStats`, whose resets belong to failure bookkeeping, and not the
 * switch (`operatorDisabled`), since a not-routable account still serves when
 * named.
 *
 * An account never placed has no entry and takes the default
 * (canon/account-routability.ts). Placing an account on its default is stored
 * as written: the operator's word then holds when the default changes.
 */

import type { AccountPlace } from "../../canon/account-routability.js";
import { resetKeptOutProviderCache } from "../routing/kept-out-providers.js";
import { updateAuthProfileStoreWithLock } from "./store.js";

/** Place one account. Returns false when the profile does not exist. */
export async function setAccountPlace(params: {
  profileId: string;
  place: AccountPlace;
  agentDir?: string;
}): Promise<boolean> {
  let found = false;
  await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      if (!Object.hasOwn(store.profiles, params.profileId)) {
        return false;
      }
      found = true;
      store.accountPlace = { ...store.accountPlace, [params.profileId]: params.place };
      return true;
    },
  });
  resetKeptOutProviderCache();
  return found;
}

/** Take the account back to the default. Returns false when no place was standing. */
export async function clearAccountPlace(params: { profileId: string; agentDir?: string }): Promise<boolean> {
  let cleared = false;
  await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      if (!store.accountPlace || !Object.hasOwn(store.accountPlace, params.profileId)) {
        return false;
      }
      cleared = true;
      delete store.accountPlace[params.profileId];
      if (Object.keys(store.accountPlace).length === 0) {
        store.accountPlace = undefined;
      }
      return true;
    },
  });
  resetKeptOutProviderCache();
  return cleared;
}
