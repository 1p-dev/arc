import type { StreamFn } from "@earendil-works/pi-agent-core";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import { isVirtualAccountCredential } from "../auth-profiles/virtual-account-fields.js";
import { ROUTER_AFFINITY_OFF } from "./cliproxy-wire.js";
import { ANTIGRAVITY_UPSTREAM, readRouterUpstreamChannel } from "./router-model-map/upstream-channel.js";
import { getAdapterSnapshots } from "./virtual-account-adapter.js";

const ANTIGRAVITY_ACCOUNT_PROVIDER = "google-antigravity";

type RouterAccountModels = {
  provider: string;
  servedModels: readonly string[];
  wireModelIds?: Readonly<Record<string, string>>;
};

/** An Antigravity account's `servedModels` can be shortened (`x` for its `x-high`): the router's id is in `wireModelIds`. */
function isAntigravityServing(account: RouterAccountModels, routerModelId: string): boolean {
  return (
    account.provider === ANTIGRAVITY_ACCOUNT_PROVIDER &&
    account.servedModels.some(
      (model) => (account.wireModelIds?.[model] ?? model).trim().toLowerCase() === routerModelId,
    )
  );
}

/** The accounts behind the router as Arc last synced them: the last listing, and those stored, which a restart keeps. */
function syncedRouterAccounts(provider: string): RouterAccountModels[] {
  const listed = getAdapterSnapshots(provider) ?? [];
  try {
    const connection = `${provider.trim().toLowerCase()}:`;
    const { profiles } = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    const stored = Object.values(profiles)
      .filter(isVirtualAccountCredential)
      .filter((account) => account.via.connectionProfileId.toLowerCase().startsWith(connection));
    return [...listed, ...stored];
  } catch {
    return [...listed];
  }
}

/**
 * Whether an Antigravity account behind the router may serve this model: the id is of the form only Antigravity uses
 * (`claude-opus-5-5-high`), or a synced Antigravity account serves it, also when another plan serves it too. A router
 * whose accounts Arc can't list is known by the id form alone. Nothing is asked of the router here.
 */
export function mayRunOnAntigravity(provider: string, modelId: string): boolean {
  // Without an account prefix (`a1/<id>`) and a pinned level (`<id>(high)`).
  const id = modelId
    .slice(modelId.lastIndexOf("/") + 1)
    .replace(/\([^()]*\)$/, "")
    .trim();
  if (readRouterUpstreamChannel({ id, ownedBy: ANTIGRAVITY_UPSTREAM.kind })?.identityHint) {
    return true;
  }
  return syncedRouterAccounts(provider).some((account) => isAntigravityServing(account, id.toLowerCase()));
}

/**
 * Sends no chat affinity key for a model an Antigravity account may serve (the accounts owner's decision, 23 Dec
 * 2026): those requests go to the router as they did before chats had a key. Only a router's wrapper asks, so a
 * request to any other provider reads nothing.
 */
export function createRouterAffinityScopeWrapper(streamFn: StreamFn): StreamFn {
  return (model, context, options) =>
    streamFn(model, context, {
      ...options,
      [ROUTER_AFFINITY_OFF]: () => mayRunOnAntigravity(model.provider, model.id),
    } as typeof options);
}
