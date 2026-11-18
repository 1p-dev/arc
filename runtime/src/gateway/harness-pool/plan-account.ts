/**
 * Whether Arc holds an account to route a harness through its endpoint: this is what decides whether a harness the
 * gateway starts goes through Arc's endpoint (`acp/control-plane/harness-endpoint.ts`). It reads the harness's own
 * list (`list.ts`) for the provider its model comes from:
 *
 * - A plan account (one that cannot bill: a sign-in to a subscription, or a key on a plan), resting or not, always
 *   routes it. A harness's family's plan accounts are in its list by themselves, and they are the accounts Arc used to
 *   log the harness in with, so routing them changes how the harness reaches them and never who pays.
 * - A key that bills, which is in the list only with the operator's yes, routes it only for a model outside the
 *   harness's own family (OpenCode and Pi on any provider, Kimi Code on a Moonshot model, Codex on a Claude model):
 *   the operator chose that model for the harness and said yes to that key for it, and the harness's own login could
 *   not serve that model anyway. For its own family's model a harness is never moved from its own free login onto a
 *   bill by such a key: it serves a session that is already there, in the list's order.
 *
 * With none, the harness keeps its own login, exactly as before.
 */

import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { harnessProviderOf } from "../../agents/harness-model.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { pluginFamilyReader, readHarnessPoolList } from "./list-store.js";
import { type HarnessFamilyReader, type HarnessListedAccount, usableListedAccounts } from "./list.js";
import { readHarnessPoolProviders } from "./providers.js";
import { readPoolStanding } from "./standing.js";

/** Throws when the routing table or the accounts cannot be read; the caller decides what that means. */
export function harnessPoolHasRoutingAccount(params: {
  harness: string;
  cfg?: PlayerOneConfig;
  store?: AuthProfileStore;
  now?: number;
  readProviders?: (harness: string, cfg: PlayerOneConfig | undefined) => string[];
  readList?: (harness: string, store: AuthProfileStore, cfg: PlayerOneConfig | undefined) => HarnessListedAccount[];
  familyHarnessesOf?: HarnessFamilyReader;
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
  // A listed entry that bills is usable only with the operator's yes for it as it bills now (`needsOk` is left out).
  const listed = usableListedAccounts(list, provider);
  // The harness's own provider is its family whatever its plugin answers: a plugin that cannot be read names no family,
  // and that must not let a key that bills start Claude Code or Codex on their own family's model.
  const ownFamily =
    harnessProviderOf(params.harness) === provider ||
    (params.familyHarnessesOf ?? pluginFamilyReader(params.cfg))(provider).includes(params.harness);
  return readPoolStanding({ store, provider, cfg: params.cfg, now, listed }).accounts.some(
    (account) => !account.canBill || !ownFamily,
  );
}
