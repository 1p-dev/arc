/**
 * Which Vault item an agent may send to an address it names. Linking a key to
 * a connection an agent makes (a memory account, a Fold source) sends the
 * item's value to that connection's address as a bearer key, so the address
 * decides what a link can leak: the rule the providers tool keeps for a custom
 * endpoint (provider-credential-destination.ts), for connections with no one
 * official address. The key is never typed, pasted or repeated in the chat,
 * and an agent may send:
 *
 * - a key the operator typed in a form card this agent asked for, in the last
 *   half hour, that is this agent's alone and not yet linked to a provider
 *   (`user-prompt`, the agent its one consumer, no provider named; the
 *   providers tool stamps `provider` when it links a form-card key, so an
 *   OpenAI key typed for `providers` cannot then go to an arbitrary host);
 * - a key that already goes to that address, which the caller knows from what
 *   it stores (the same account, or a source or account using it there).
 *
 * Any other item (an import, another service's token, a key typed for another
 * agent or long ago) is refused, and the caller says how to have the key typed
 * for the connection. A legacy-exposed item is never sent anywhere new. The
 * pages are the operator's own and take any key.
 */

import { FRESH_CAPTURE_WINDOW_MS } from "./provider-credential-destination.js";
import type { VaultStoredItem } from "./types.js";

export type AgentKeyRefusal = "legacy_exposed" | "not_typed_for_it";

/** Said for `legacy_exposed`, by every caller. */
export const LEGACY_EXPOSED_KEY_REASON =
  "that Vault item was exposed before the Vault kept it, so it is not sent anywhere new";

/** A form card's key, fresh, this agent's alone, and not yet linked to any provider. */
export function isAgentsFreshFormCardKey(item: VaultStoredItem, agentId: string, now: number): boolean {
  const provenance = item.metadata.provenance;
  const consumers = provenance?.consumers ?? [];
  return (
    provenance?.sourceType === "user-prompt" &&
    now - item.createdAt <= FRESH_CAPTURE_WINDOW_MS &&
    !provenance.provider?.trim() &&
    consumers.length === 1 &&
    consumers[0] === agentId
  );
}

/** Why the agent may not send this item to the address, or undefined when it may. */
export function agentKeyDestinationRefusal(check: {
  agentId: string;
  item: VaultStoredItem;
  /** True when the item already goes to this address. */
  alreadyGoesThere: boolean;
  now: number;
}): AgentKeyRefusal | undefined {
  if (check.item.metadata.exposure === "legacy-exposed") {
    return "legacy_exposed";
  }
  if (isAgentsFreshFormCardKey(check.item, check.agentId, check.now) || check.alreadyGoesThere) {
    return undefined;
  }
  return "not_typed_for_it";
}
