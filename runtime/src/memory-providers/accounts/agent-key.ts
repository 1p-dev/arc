/**
 * Which Vault item an agent may add a memory account with. Adding one sends
 * the item's value to the address the agent names, as a bearer key, so the
 * address decides what a link can leak: the rule the providers tool keeps for
 * a custom endpoint (vault/provider-credential-destination.ts), for a memory
 * provider, which has no one official address. The key is never typed,
 * pasted or repeated in the chat (section 08, "From an agent"), and an agent
 * may add an account with:
 *
 * - a key the operator typed in a form card this agent asked for, in the
 *   last half hour, that is this agent's alone and not yet linked to a
 *   provider (`user-prompt`, the agent its one consumer, no provider named);
 * - the key an account of this provider at this address already uses,
 *   adding it again to see what it reaches. A key typed on the Accounts page
 *   is that account's, at the address it was typed for, and goes nowhere else.
 *
 * Any other Vault item (an import, another service's token, a key typed for
 * another agent or long ago) is refused, saying how to have the key typed for
 * this account. The pages are the operator's own and take any key.
 */

import { FRESH_CAPTURE_WINDOW_MS } from "../../vault/provider-credential-destination.js";
import type { VaultRef, VaultStoredItem } from "../../vault/types.js";
import type { MemoryProviderId } from "../types.js";
import { findStoredMemoryAccount } from "./store.js";

export type AgentKeyCheck = {
  agentId: string;
  provider: MemoryProviderId;
  /** The account's address, as the service normalises it. */
  url: string;
  ref: VaultRef;
  item: VaultStoredItem;
  now: number;
};

/** Why the agent may not add the account with this item, or undefined when it may. */
export function agentKeyProblem(check: AgentKeyCheck): string | undefined {
  const { item } = check;
  const provenance = item.metadata.provenance;
  if (item.metadata.exposure === "legacy-exposed") {
    return "that Vault item was exposed before the Vault kept it, so it is not sent anywhere new";
  }
  // A form card's key, fresh, this agent's alone, and not yet linked to any provider: one the
  // providers tool linked names its provider (vault/provider-credentials.ts) and goes nowhere else.
  const fresh = check.now - item.createdAt <= FRESH_CAPTURE_WINDOW_MS;
  const consumers = provenance?.consumers ?? [];
  if (
    provenance?.sourceType === "user-prompt" &&
    fresh &&
    !provenance.provider?.trim() &&
    consumers.length === 1 &&
    consumers[0] === check.agentId
  ) {
    return undefined;
  }
  const existing = findStoredMemoryAccount(check.provider, check.url);
  if (existing?.credentialRef?.id === check.ref.id) {
    return undefined;
  }
  return (
    "that Vault item was not typed for this memory account, and adding the account sends it to the address you named. " +
    "Ask the operator for the key with a secret field in a form card, and add the account with the reference it gives within half an hour, " +
    "or let them add it on the Accounts page"
  );
}
