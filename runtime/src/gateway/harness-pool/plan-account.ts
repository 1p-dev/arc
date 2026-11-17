/**
 * Whether Arc holds a plan account for a harness: an account that cannot bill (a sign-in to a subscription, or a key
 * on a plan), resting or not, in the harness's own list (`list.ts`) for the provider its model comes from. This is
 * what decides whether a harness the gateway starts goes through Arc's endpoint (`acp/control-plane/harness-endpoint.ts`):
 * its family's plan accounts are in the list by themselves, and they are the accounts Arc used to log the harness in
 * with, so routing them changes how the harness reaches them and never who pays. With none, the harness keeps its own
 * login, exactly as before. A key that bills, even one the operator put in the list, never starts a harness on Arc's
 * endpoint by itself: it serves a session that is already there, in the list's order.
 */

import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { readHarnessPoolList } from "./list-store.js";
import { type HarnessListedAccount, usableListedAccounts } from "./list.js";
import { readHarnessPoolProviders } from "./providers.js";
import { readPoolStanding } from "./standing.js";

/** Throws when the routing table or the accounts cannot be read; the caller decides what that means. */
export function harnessPoolHasPlanAccount(params: {
  harness: string;
  cfg?: PlayerOneConfig;
  store?: AuthProfileStore;
  now?: number;
  readProviders?: (harness: string, cfg: PlayerOneConfig | undefined) => string[];
  readList?: (harness: string, store: AuthProfileStore, cfg: PlayerOneConfig | undefined) => HarnessListedAccount[];
}): boolean {
  const store = params.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
  const now = params.now ?? Date.now();
  // The provider the harness's own model comes from: its rule's first, else the harness's own. It is the one a harness
  // that names its model bare is served from (`model-id.ts`), so the route and the walk read the same pool.
  const provider = (params.readProviders ?? readHarnessPoolProviders)(params.harness, params.cfg)[0];
  if (!provider) {
    return false;
  }
  const list = (
    params.readList ?? ((harness, s, cfg) => readHarnessPoolList({ harness, store: s, ...(cfg ? { cfg } : {}) }))
  )(params.harness, store, params.cfg);
  const listed = usableListedAccounts(list, provider);
  return readPoolStanding({ store, provider, cfg: params.cfg, now, listed }).accounts.some(
    (account) => !account.canBill,
  );
}
