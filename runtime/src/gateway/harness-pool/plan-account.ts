/**
 * Whether Arc holds a plan account for a harness: an account in the harness's pool that cannot bill (a sign-in to a
 * subscription, or a key on a plan), resting or not. This is what decides whether a harness the gateway starts goes
 * through Arc's endpoint (`acp/control-plane/harness-endpoint.ts`): those are the accounts Arc used to log the harness
 * in with, so routing them changes how the harness reaches them and never who pays. With none, the harness keeps its
 * own login, exactly as before; a key that can bill never starts serving a harness by being connected for chat.
 */

import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { readHarnessPoolProviders } from "./providers.js";
import { readPoolStanding } from "./standing.js";

/** Throws when the routing table or the accounts cannot be read; the caller decides what that means. */
export function harnessPoolHasPlanAccount(params: {
  harness: string;
  cfg?: PlayerOneConfig;
  store?: AuthProfileStore;
  now?: number;
  readProviders?: (harness: string, cfg: PlayerOneConfig | undefined) => string[];
}): boolean {
  const store = params.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
  const now = params.now ?? Date.now();
  const providers = (params.readProviders ?? readHarnessPoolProviders)(params.harness, params.cfg);
  return providers.some((provider) =>
    readPoolStanding({ store, provider, cfg: params.cfg, now }).accounts.some((account) => !account.canBill),
  );
}
