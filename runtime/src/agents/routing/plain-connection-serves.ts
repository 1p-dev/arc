/**
 * Whether what uses a router's plain connection (`<router>/<model>`, no account named) is served by that connection.
 *
 * The operator has it on, and the install has no account pools. With pools the connection is in none of them, so a chat
 * or a saved choice left on it would be answered by another route, on another account: it moves to an account of the same
 * router instead, whether the connection is on or off. Chats and saved choices ask this one rule.
 */

import { isPlainConnectionOn } from "../auth-profiles/routability.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { isVirtualAccountCredential } from "../auth-profiles/virtual-account-fields.js";
import { isRoutingStoreAvailable } from "./pool-fence-seen.js";
import { listAccountPools } from "./pools-store.js";

/** Pools that can't be read count as there. */
function hasNoAccountPools(): boolean {
  try {
    return isRoutingStoreAvailable() && listAccountPools().length === 0;
  } catch {
    return false;
  }
}

export function plainConnectionServes(store: AuthProfileStore, connectionProfileId: string): boolean {
  return isPlainConnectionOn(store, connectionProfileId) && hasNoAccountPools();
}

/** The same, asked of one of the router's accounts. */
export function plainConnectionOfAccountServes(store: AuthProfileStore, accountProfileId: string): boolean {
  const account = store.profiles?.[accountProfileId];
  return isVirtualAccountCredential(account) && plainConnectionServes(store, account.via.connectionProfileId);
}
