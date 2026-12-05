/**
 * Which Vault item an agent may add a memory account with. Adding one sends
 * the item's value to the address the agent names, as a bearer key, so the
 * Vault's agent-key rule applies (vault/agent-key-destination.ts): a fresh
 * form-card key this agent asked for, or the key an account of this provider
 * at this address already uses, adding it again to see what it reaches. A key
 * typed on the Accounts page is that account's, at the address it was typed
 * for, and goes nowhere else.
 */

import { LEGACY_EXPOSED_KEY_REASON, agentKeyDestinationRefusal } from "../../vault/agent-key-destination.js";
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
  const existing = findStoredMemoryAccount(check.provider, check.url);
  const refusal = agentKeyDestinationRefusal({
    agentId: check.agentId,
    item: check.item,
    alreadyGoesThere: existing?.credentialRef?.id === check.ref.id,
    now: check.now,
  });
  if (refusal === "legacy_exposed") {
    return LEGACY_EXPOSED_KEY_REASON;
  }
  if (refusal === "not_typed_for_it") {
    return (
      "that Vault item was not typed for this memory account, and adding the account sends it to the address you named. " +
      "Ask the operator for the key with a secret field in a form card, and add the account with the reference it gives within half an hour, " +
      "or let them add it on the Memory Accounts page"
    );
  }
  return undefined;
}
