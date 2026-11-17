/**
 * Which Vault items are provider API keys, and which requests for them let an
 * agent's own commands spend money.
 *
 * A `use` grant on a provider API key lets the agent's commands call the
 * provider with it, and so bill the provider account, outside the "Needs your
 * OK" consent guard (that guard governs Player One's own automatic uses of a
 * provider account and never sees a Vault grant). The approval card and the
 * Vault Requests list say so, so the operator knows what a yes buys.
 *
 * The signal is what the item already records: a provider binding. Every flow
 * that makes an item a provider credential (the Accounts page adding or
 * linking a key, the older environment-key import, an auth-profile import)
 * writes the item's provenance consumer `provider:<id>`, the same marker
 * `useProviderVaultCredential` demands before the provider integration may
 * read the item. The kind narrows it to a key or token: an OAuth bundle is a
 * signed-in account rather than a metered key, and a certificate or a note is
 * neither. Nothing else is used on purpose:
 *
 * - `kind: "api-key"` alone also covers a GitHub or a Stripe token.
 * - The `provider` tag is on every migrated credential, channel tokens included.
 * - A title or alias is free text, so it would guess.
 * - The providers catalogue lives behind the plugin loader, and this module is
 *   imported by the Vault service, which provider forks load (see the module
 *   graph note in `approval-entries.ts`). It would also miss a custom provider
 *   the operator added.
 *
 * A key the operator stored by hand and never connected to a provider has no
 * binding, so it is not flagged until it is.
 */

import type { VaultAccessRequest, VaultItemMetadata } from "./types.js";

const PROVIDER_CONSUMER_PREFIX = "provider:";

/** The two kinds `linkProviderVaultCredential` accepts as a provider credential. */
const PROVIDER_KEY_KINDS: ReadonlySet<string> = new Set(["api-key", "secret-text"]);

/** True when the item is a key or token bound to a provider integration. */
export function isProviderApiKeyItem(metadata: Pick<VaultItemMetadata, "kind" | "provenance">): boolean {
  if (!PROVIDER_KEY_KINDS.has(metadata.kind)) {
    return false;
  }
  return (metadata.provenance?.consumers ?? []).some(
    (consumer) => consumer.startsWith(PROVIDER_CONSUMER_PREFIX) && consumer.length > PROVIDER_CONSUMER_PREFIX.length,
  );
}

/**
 * Whether approving this request would let the agent's commands bill a provider
 * account: an allow for `use` on a provider API key. A block, and a `discover`
 * or `read` request, spends nothing.
 */
export function accessRequestCanBill(
  request: Pick<VaultAccessRequest, "actions" | "effect">,
  itemIsProviderKey: boolean,
): boolean {
  return itemIsProviderKey && request.effect === "allow" && request.actions.includes("use");
}
