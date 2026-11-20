/**
 * Opening an account's server: the spaces its key or token can reach, which
 * is also how adding an account proves its address and key together. The key
 * stays in the vault and is read for each call through the account's own
 * grant, as a Fold source's is. How a provider lists its spaces is its own
 * spaces part; this module hands it the account and the key.
 */

import { TimeoutError, withTimeout } from "../../infra/timeout.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { refreshDescriptionsFromListing } from "../../memory-space-registry/describe-refresh.js";
import type { VaultRef } from "../../vault/types.js";
import { addableProvider } from "../registry.js";
import type { AccountAccess, AccountSpace, MemoryProviderId } from "../types.js";

export type { AccountSpace } from "../types.js";

export type AccountAddress = {
  provider: MemoryProviderId;
  url: string;
  controlUrl?: string;
  credentialRef?: VaultRef;
};

/** The vault principal an account reads its key through. */
export function accountCredentialPrincipal(accountId: string): string {
  return `memory-account:${accountId}`;
}

/** The account as a provider's parts take it: its addresses and its key, read for each call. */
export function accountAccess(accountId: string, address: AccountAddress): AccountAccess {
  return {
    url: address.url,
    ...(address.controlUrl ? { controlUrl: address.controlUrl } : {}),
    // Loaded when a key is read, as everywhere else the vault grant is (it is not loaded with search).
    key: async (use) => {
      const { withFoldSourceCredential } = await import("../../knowledge/fold-source-credentials.js");
      return withFoldSourceCredential(accountCredentialPrincipal(accountId), address.credentialRef, undefined, use);
    },
  };
}

/**
 * The longest a listing is waited for. The page gives one request 30 s
 * (`ui/src/gateway/requestError.ts`) and then deletes the key it captured, so
 * the answer must come before that: a listing that came back later could keep
 * an account whose key the page has already deleted.
 */
export const ACCOUNT_LISTING_DEADLINE_MS = 25_000;

/** Every space the account's key can reach. A refusal says what the
 *  provider answered and what to do about it. */
export async function listAccountServerSpaces(accountId: string, address: AccountAddress): Promise<AccountSpace[]> {
  const provider = addableProvider(address.provider);
  if (!provider) {
    throw new FoldSourcesError("memory_provider_not_addable", "That memory provider is not added as an account.");
  }
  const access = accountAccess(accountId, address);
  try {
    // The provider ends its request at the deadline where it can; for one that cannot, the wait ends anyway and a late answer is dropped unread.
    const spaces = await withTimeout(() => provider.spaces.list(access, { deadlineMs: ACCOUNT_LISTING_DEADLINE_MS }), {
      timeoutMs: ACCOUNT_LISTING_DEADLINE_MS,
      label: `listing ${provider.name}'s ${provider.spaces.noun.many}`,
    });
    // Every listing refreshes what the registry says the spaces it reaches
    // are called and hold; the guides it must read are not waited for.
    void refreshDescriptionsFromListing({ provider: address.provider, url: address.url, access }, spaces);
    return spaces;
  } catch (error) {
    if (TimeoutError.is(error)) {
      throw new FoldSourcesError(
        "memory_account_listing_timed_out",
        `${provider.name} did not list the ${provider.spaces.noun.many} this account reaches within ${ACCOUNT_LISTING_DEADLINE_MS / 1000} s, so nothing changed. Try again in a minute.`,
        { elapsedMs: error.timeoutMs },
      );
    }
    throw error;
  }
}
