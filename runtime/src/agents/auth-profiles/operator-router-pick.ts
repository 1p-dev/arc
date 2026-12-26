/**
 * The accounts that answer a chat whose `<router>/<model>` the operator picked, for a call made beside the chat's own
 * turn (a compaction). A turn learns it from the model walk (`model-fallback.ts`); a call with no walk asks here, of the
 * chat's row as it is now, so a pick that has changed since the last turn admits nothing.
 */

import type { AvailabilityContext } from "../../canon/availability-verdict.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { isOperatorModelPin } from "../routing/chosen-by.js";
import { isRouterConnectionAccount, providerIsRouterConnection } from "./account-use-refusal.js";
import { resolveAuthProfileOrder } from "./order.js";
import { parsePinnedModelOverride } from "./payer-affinity.js";
import type { AuthProfileStore } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

export type OperatorRouterPick =
  /** No synced account serves the model: the router's own connection answers. */
  | { by: "connection"; profileId: string }
  /** The router's synced accounts that serve it, in the pool's order, on the provider they belong to. */
  | { by: "synced"; provider: string; profileIds: string[] }
  /** No account may answer: a turn on this model is refused too. */
  | { by: "none" };

function picksModel(entry: SessionEntry, provider: string, modelId: string): boolean {
  const pickedProvider = entry.providerOverride?.trim();
  if (!pickedProvider || normalizeProviderIdForAuth(pickedProvider) !== normalizeProviderIdForAuth(provider)) {
    return false;
  }
  const bare = (model: string) => {
    const id = parsePinnedModelOverride(model).model.toLowerCase();
    const prefix = `${pickedProvider.toLowerCase()}/`;
    return id.startsWith(prefix) ? id.slice(prefix.length) : id;
  };
  return bare(entry.modelOverride ?? "") === bare(modelId);
}

/** Undefined when the call's model is not the operator's own pick, or its provider is no router's connection. */
export function operatorRouterPick(
  entry: SessionEntry | undefined,
  params: {
    cfg?: PlayerOneConfig;
    store: AuthProfileStore;
    provider: string | undefined;
    modelId: string | undefined;
    poolId?: string;
    turnContext?: AvailabilityContext;
  },
): OperatorRouterPick | undefined {
  const { cfg, store, provider, modelId, poolId, turnContext } = params;
  if (
    !entry ||
    !provider ||
    !modelId ||
    !isOperatorModelPin(entry) ||
    !picksModel(entry, provider, modelId) ||
    !providerIsRouterConnection(store, provider)
  ) {
    return undefined;
  }
  const order = resolveAuthProfileOrder({
    cfg,
    store,
    provider,
    modelId,
    ...(poolId ? { poolId } : {}),
    ...(turnContext ? { turnContext } : {}),
    routableFor: "chat",
    use: "on-purpose",
  });
  const connection = order.find((id) => isRouterConnectionAccount(store, id));
  if (connection) {
    return { by: "connection", profileId: connection };
  }
  const synced = order.flatMap((id) => {
    const account = store.profiles[id];
    return account && isVirtualAccountCredential(account)
      ? [{ id, provider: normalizeProviderIdForAuth(account.provider) }]
      : [];
  });
  const syncedProvider = synced[0]?.provider;
  if (!syncedProvider) {
    return { by: "none" };
  }
  // The turn runs on the synced accounts' own provider with none of them named, so that provider's order has the last
  // word: one that is only when picked stays out while another account of the provider is on for Chat.
  const profileIds = resolveAuthProfileOrder({
    cfg,
    store,
    provider: syncedProvider,
    modelId,
    allowedProfiles: synced.filter((account) => account.provider === syncedProvider).map((account) => account.id),
    ...(poolId ? { poolId } : {}),
    ...(turnContext ? { turnContext } : {}),
    routableFor: "chat",
  });
  return profileIds.length > 0 ? { by: "synced", provider: syncedProvider, profileIds } : { by: "none" };
}
