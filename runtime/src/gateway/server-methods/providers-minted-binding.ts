/**
 * A client key Arc made for a router (`router-minted`, `providers` action=connect_router) is bound to one endpoint. The
 * address lives on the provider row, so moving the row would send every account's key to the new address, a bound key
 * included (review-750 P2-1). `providers.set` and `providers.connect` ask this before they move a row, whoever calls.
 */

import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore, listProfilesForProvider } from "../../agents/auth-profiles.js";
import { routerMintedEndpoint } from "../../vault/provider-credential-destination.js";
import { getVaultService } from "../../vault/runtime.js";
import { VaultAccessDeniedError, type VaultService } from "../../vault/service.js";
import type { VaultStoredItem } from "../../vault/types.js";

export type MintedBindingDeps = {
  /** Each account of the provider with the Vault item its key is, when it is one. */
  accountItems?: (provider: string) => Array<{ profileId: string; itemId: string }>;
  itemOf?: (itemId: string) => Promise<VaultStoredItem | undefined>;
  /** The Vault the default `itemOf` reads (tests inject a locked one). */
  vault?: () => Promise<Pick<VaultService, "getManagedItem">>;
};

function liveAccountItems(provider: string): Array<{ profileId: string; itemId: string }> {
  const store = ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false });
  const out: Array<{ profileId: string; itemId: string }> = [];
  for (const profileId of listProfilesForProvider(store, provider)) {
    const profile = store.profiles[profileId];
    const ref = profile?.type === "api_key" ? profile.keyRef : profile?.type === "token" ? profile.tokenRef : undefined;
    if (ref?.source === "vault" && ref.id) {
      out.push({ profileId, itemId: ref.id });
    }
  }
  return out;
}

export async function liveItemOf(
  itemId: string,
  vault: () => Promise<Pick<VaultService, "getManagedItem">> = getVaultService,
): Promise<VaultStoredItem | undefined> {
  const service = await vault();
  return await service
    .getManagedItem(
      {
        principalType: "operator",
        principalId: "providers.set",
        operator: true,
        consumer: "providers.set",
        purpose: "check where a router key Arc made is bound",
      },
      itemId,
    )
    .catch((error: unknown) => {
      // Gone (or never this Vault's): no key bound anywhere. Anything else, a locked Vault included, refuses the move
      // rather than letting a bound key follow the row (review-750 P3-5).
      if (error instanceof VaultAccessDeniedError && error.reason === "not_visible") {
        return undefined;
      }
      throw error;
    });
}

function trimSlash(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

/**
 * Why `provider`'s row may not move to `nextEndpoint`, or undefined: some account other than `exceptProfileId` holds a
 * key Arc made for another endpoint. The answer says how to go on. Throws when an account's item can't be read (a
 * locked Vault): the caller refuses the move.
 */
export async function mintedKeyMoveProblem(
  params: { provider: string; nextEndpoint: string | undefined; exceptProfileId?: string },
  deps: MintedBindingDeps = {},
): Promise<string | undefined> {
  const next = params.nextEndpoint?.trim() ? trimSlash(params.nextEndpoint) : undefined;
  const bound: Array<{ profileId: string; endpoint: string }> = [];
  for (const { profileId, itemId } of (deps.accountItems ?? liveAccountItems)(params.provider)) {
    if (profileId === params.exceptProfileId) {
      continue;
    }
    const item = await (deps.itemOf ?? ((id: string) => liveItemOf(id, deps.vault)))(itemId);
    const endpoint = item ? routerMintedEndpoint(item) : undefined;
    if (endpoint !== undefined && endpoint !== next) {
      bound.push({ profileId, endpoint });
    }
  }
  if (bound.length === 0) {
    return undefined;
  }
  const names = bound.map((entry) => entry.profileId).join(", ");
  const where = [...new Set(bound.map((entry) => entry.endpoint))].join(", ");
  return `${names} ${bound.length === 1 ? "uses a client key" : "use client keys"} Arc made for ${where} alone, and a key Arc made goes nowhere else. Disconnect ${bound.length === 1 ? "that account" : "those accounts"} first (the key goes with ${bound.length === 1 ? "it" : "them"}), move the router, then run providers connect_router with the new address: it makes a key for it.`;
}
