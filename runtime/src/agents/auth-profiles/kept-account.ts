/**
 * The account a chat is on at a provider that allows no move between its accounts (`stays-on-account.ts`), for a chat on
 * a router's model the operator picked. Its row names the router and no account, so the account order alone would start
 * a turn on another one while the chat's own is at a limit. The run records the account as it starts on it
 * (`pi-embedded-runner/run/keep-account.ts`): a turn that ends at the limit leaves no last request, and one that a
 * fallback model answered leaves another provider's.
 */

import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveSessionAccount } from "../../sessions/session-account.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { isProfileUnavailableForModel } from "./order.js";
import { providerKeepsOneAccount, staysOnItsAccount } from "./stays-on-account.js";
import type { AuthProfileStore } from "./types.js";

/** The chat's account at `provider`: the one its row names, else the one a turn last started on, else the last to answer. */
export function chatAccountAt(entry: SessionEntry | undefined, provider: string): string | undefined {
  const recorded = resolveSessionAccount(entry, provider);
  if (recorded?.source === "override-user" || recorded?.source === "override-auto") {
    return recorded.profileId;
  }
  // A record for another transcript than the row's current one is from before a reset.
  const kept = entry?.keptAccounts?.sessionId === entry?.sessionId ? entry?.keptAccounts?.byProvider : undefined;
  return kept?.[normalizeProviderIdForAuth(provider)] ?? recorded?.profileId;
}

/**
 * The accounts a turn may ask, in order, with the chat's own ahead of its provider's others, and alone among them while
 * it rests. Accounts of other providers keep their place. The same list when nothing holds the chat.
 */
export function keepChatOnItsAccount(params: {
  store: AuthProfileStore;
  profileIds: string[];
  modelId: string;
  chatAccountOf: (provider: string) => string | undefined;
  now?: number;
}): string[] {
  const { store, modelId, now } = params;
  const providerOf = (id: string) => normalizeProviderIdForAuth(store.profiles[id]?.provider ?? "");
  let kept = params.profileIds;
  for (const provider of new Set(params.profileIds.map(providerOf))) {
    const own = provider && providerKeepsOneAccount(provider) ? params.chatAccountOf(provider) : undefined;
    if (!own || !kept.includes(own)) {
      continue;
    }
    if (!isProfileUnavailableForModel(store, own, modelId, now)) {
      const first = kept.findIndex((id) => providerOf(id) === provider);
      const others = kept.filter((id) => id !== own);
      kept = [...others.slice(0, first), own, ...others.slice(first)];
    } else if (staysOnItsAccount({ store, profileId: own, provider, modelId, ...(now !== undefined ? { now } : {}) })) {
      kept = kept.filter((id) => id === own || providerOf(id) !== provider);
    }
  }
  return kept;
}
