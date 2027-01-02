/**
 * The model a harness agent is made with when it is given no model and no routing profile and its harness brings none
 * of its own (no family and no routing rule: OpenCode). Such a harness has no provider to route to without a model, so
 * a session of it could not go through Arc (`plan-account.ts` answers `no-model`), and no session falls back to the
 * harness's own login (`acp/control-plane/harness-endpoint.ts`). Live check, 21 Nov: an agent made
 * so on such a harness was started on the harness's own login and told to sign it in.
 *
 * The model is the first its account list can serve: the list's accounts in the order they are tried, each that is in
 * its pool now (not parked, not signed out) and usable for the harness (a plan account, or a key that is on for
 * chat or has the operator's yes), and of each account's provider the model Arc's endpoint serves, the provider's flagship when it is served, else
 * the first served. With models named for the agent, the first of those that an account in the list serves.
 */

import type { HarnessArcDefaultModel } from "../../agents/agent-harness/creation.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { requireProtocolProxyModelSource } from "../../agents/protocol-proxy-model-source.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { isDelegatedManualOnly } from "../../agents/providers/discovered-model-metadata.js";
import { curatedRowsForProvider, recommendedModelForProvider } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { type HarnessPoolScope, readEffectiveHarnessListedAccounts } from "./effective-pool.js";
import { pluginFamilyReader } from "./list-store.js";
import type { HarnessListedAccount } from "./list.js";
import { bestAffordableRow, harnessListOffersModel, harnessSessionProvider } from "./served-models.js";
import { readPoolStanding } from "./standing.js";

/** Throws when the accounts or the endpoint's models cannot be read; the caller decides what that means. */
export async function harnessArcDefaultModel(params: {
  harness: string;
  cfg?: PlayerOneConfig;
  /** The models named for the agent, in its order; empty: any its list can serve. */
  among?: readonly string[];
  /** Optional agent or pool scope so default model selection follows the resolved pool (T-1210). */
  agentId?: string;
  poolScope?: HarnessPoolScope;
  store?: AuthProfileStore;
  now?: number;
  readProviders?: (harness: string, cfg: PlayerOneConfig | undefined) => string[];
  readList?: (harness: string, store: AuthProfileStore, cfg: PlayerOneConfig | undefined) => HarnessListedAccount[];
  listServed?: (cfg?: PlayerOneConfig) => Promise<Array<{ model: { provider: string; id: string } }>>;
}): Promise<HarnessArcDefaultModel> {
  if (harnessSessionProvider(params.harness, params.cfg, undefined, params.readProviders) !== undefined) {
    return { own: true };
  }
  const store = params.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
  const now = params.now ?? Date.now();
  const scope = params.poolScope ?? (params.agentId ? { agentId: params.agentId } : undefined);
  const list = params.readList
    ? params.readList(params.harness, store, params.cfg)
    : readEffectiveHarnessListedAccounts({
        harness: params.harness,
        ...(scope ? { scope } : {}),
        store,
        ...(params.cfg ? { cfg: params.cfg } : {}),
        familyHarnessesOf: pluginFamilyReader(params.cfg),
      });
  // The providers of the list's accounts that can serve the harness now, in the list's order.
  const providers: string[] = [];
  for (const account of list) {
    const provider = normalizeProviderId(account.provider);
    if (account.needsOk || account.onlyWhenPicked || !provider || providers.includes(provider)) {
      continue;
    }
    const standing = readPoolStanding({ store, provider, cfg: params.cfg, now, listed: [account.profileId] });
    if (standing.accounts.length > 0) {
      providers.push(provider);
    }
  }
  if (providers.length === 0) {
    return { own: false };
  }
  const served = new Map<string, string[]>();
  for (const entry of await (params.listServed ?? requireProtocolProxyModelSource())(params.cfg)) {
    const provider = normalizeProviderId(entry.model.provider);
    served.set(provider, [...(served.get(provider) ?? []), entry.model.id]);
  }
  const among = (params.among ?? []).filter((ref) => ref.includes("/"));
  if (among.length > 0) {
    const model = among.find((ref) => {
      const provider = normalizeProviderId(ref.slice(0, ref.indexOf("/")));
      return providers.includes(provider) && (served.get(provider) ?? []).includes(ref.slice(ref.indexOf("/") + 1));
    });
    return model ? { own: false, model } : { own: false };
  }
  for (const provider of providers) {
    const ids = (served.get(provider) ?? []).filter(
      (id) => !isDelegatedManualOnly({ provider, modelId: id, cfg: params.cfg }),
    );
    const id = defaultAmong(provider, ids, list, store);
    if (id) {
      return { own: false, model: `${provider}/${id}` };
    }
  }
  return { own: false };
}

/**
 * The provider's default among the ids the endpoint serves it: its recommended row, unless that row took the default in
 * this build (`defaultFromTaken`) and no account of the list is known to offer it, when the row that held the default
 * stands in. With neither served, the most capable row that costs no more than the recommended one, the newer of two
 * equals, never the first id in the order the endpoint sorts them in; only with no such row, the first id served.
 */
function defaultAmong(
  provider: string,
  ids: readonly string[],
  list: readonly HarnessListedAccount[],
  store: AuthProfileStore,
): string | undefined {
  const rows = curatedRowsForProvider(provider);
  const waits = (id: string) =>
    rows.find((row) => row.id === id)?.defaultFromTaken !== undefined &&
    !harnessListOffersModel(list, provider, id, store);
  const flagshipId = recommendedModelForProvider(provider);
  const flagship = flagshipId ? rows.find((row) => row.id === flagshipId) : undefined;
  const preferred = flagshipId && waits(flagshipId) ? flagship?.defaultFromTaken?.recommended : flagshipId;
  if (preferred && ids.includes(preferred)) {
    return preferred;
  }
  const best = flagshipId ? bestAffordableRow(provider, flagshipId, (id) => ids.includes(id) && !waits(id)) : undefined;
  return best ?? ids.find((id) => !waits(id)) ?? ids[0];
}
