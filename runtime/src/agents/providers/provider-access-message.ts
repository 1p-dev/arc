import { accountUseRefusalSentence } from "../../canon/account-use.js";
import { getKnownProvider } from "./known-providers.js";
import type { ProviderAccessReason } from "./provider-access.js";

/**
 * The one sentence for a provider whose connection cannot serve a part, for
 * an agent or an operator: what is missing and where to fix it. Every part on
 * the provider access seam (web search and the web tools, image generation,
 * media understanding) says it this way, so the words are the same wherever
 * they are read. The reason is the value a caller decides on; the sentence is
 * only shown.
 */

/** The provider's name on the Accounts page, else its id. */
export function connectionProviderName(provider: string): string {
  return getKnownProvider(provider)?.displayName ?? provider;
}

/** The plain sentence for a reason the seam gave: what is missing and where to fix it. */
export function describeConnectionUnavailable(provider: string, reason: ProviderAccessReason): string {
  const name = connectionProviderName(provider);
  switch (reason) {
    case "not-connected":
      return `${name} is not connected. Connect ${name} on the Accounts page (Admin → Accounts).`;
    case "switched-off":
      return `${name} is switched off on the Accounts page. Switch it on there (Admin → Accounts).`;
    case "unavailable":
      return `${name} has no account that can serve right now. Check its accounts on the Accounts page (Admin → Accounts).`;
    case "needs-api-key":
      return `${name} is connected by a sign-in, and this needs an API key. Add an API key to ${name} on the Accounts page (Admin → Accounts).`;
    case "kept-out":
      return `${name} is used for this only when it is picked: its accounts are not used automatically for it. Switch the use on in the account's Used for panel on the Accounts page (Admin → Accounts), or pick ${name} on purpose.`;
    case "not-for-others":
      return accountUseRefusalSentence("not_for_others", name);
    case "not-for-unattended":
      return accountUseRefusalSentence("not_for_unattended", name);
    case "only-when-picked":
      return `${name}'s account for this can't serve, and its other accounts are used only when you pick them, so Arc won't fall back to them. Pick one of them, or switch the use on in its Used for panel on the Accounts page (Admin → Accounts).`;
  }
}

/**
 * The sentence for a refusal the seam gave, as a part shows it: the seam's own when it has one (a turn refusal names
 * the refused account and its switch, T-1207), else the reason's sentence for the provider.
 */
export function describeAccessRefusal(refused: {
  provider: string;
  reason: ProviderAccessReason;
  message?: string;
}): string {
  return refused.message ?? describeConnectionUnavailable(refused.provider, refused.reason);
}
