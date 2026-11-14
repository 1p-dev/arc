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

/** The provider's name on the Providers page, else its id. */
export function connectionProviderName(provider: string): string {
  return getKnownProvider(provider)?.displayName ?? provider;
}

/** The plain sentence for a reason the seam gave: what is missing and where to fix it. */
export function describeConnectionUnavailable(provider: string, reason: ProviderAccessReason): string {
  const name = connectionProviderName(provider);
  switch (reason) {
    case "not-connected":
      return `${name} is not connected. Connect ${name} on the Providers page (Settings, Providers).`;
    case "switched-off":
      return `${name} is switched off on the Providers page. Switch it on there (Settings, Providers).`;
    case "unavailable":
      return `${name} has no account that can serve right now. Check its accounts on the Providers page (Settings, Providers).`;
    case "needs-api-key":
      return `${name} is connected by a sign-in, and this needs an API key. Add an API key to ${name} on the Providers page (Settings, Providers).`;
    case "kept-out":
      return `${name} is used for this only when it is picked: its accounts are not used automatically for it. Switch the use on in the account's Used for panel on the Providers page (Settings, Providers), or pick ${name} on purpose.`;
  }
}
