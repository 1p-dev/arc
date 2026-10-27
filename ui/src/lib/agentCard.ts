/**
 * An agent's own contact card: the one home of a local agent's name (operator
 * ruling, 2026-10-27, the move the operator's own name made onto their card on
 * 2026-09-23). The runtime makes the card with the agent, renames it with the
 * agent and deletes it with the agent. It sits in the main contacts list, and a
 * channel row (`agent`, addressed to the agent's id, verified by the platform)
 * is the link that only the runtime writes.
 *
 * Renaming the card on the Contacts page renames the agent, and renaming the
 * agent on its page renames the card. Deleting or merging the card, moving it
 * out of the main list, making it a person, or touching its link row are all
 * refused by the runtime (`agent_card_protected`), so the page does not offer
 * them.
 *
 * COPIES ACROSS THE WIRE, PINNED. The channel name and the main list id are the
 * runtime's (`AGENT_CARD_CHANNEL` in `flowdown/runtime/agent-card-names.ts`,
 * `MAIN_LIST_ID` in `flowdown/runtime/contacts.ts`); the UI cannot import them,
 * so `test/contacts-agent-card.test.tsx` reads those files and fails when a copy drifts.
 */

import { contactPagePath } from "@/lib/remoteContacts";

/** The list every agent's card is kept in. */
export const MAIN_CONTACT_LIST_ID = "list_main";

/** The channel row that links a card to its agent: its address is the agent's id. */
export const AGENT_CARD_CHANNEL = "agent";

/** The local agent this card belongs to, or undefined for any other contact. */
export function agentCardAgentId(contact: { agentId?: string | null }): string | undefined {
  return contact.agentId?.trim() || undefined;
}

/** Is this channel row the link to the card's agent? Never edited or removed by hand. */
export function isAgentCardLink(channel: { channel: string }): boolean {
  return channel.channel === AGENT_CARD_CHANNEL;
}

/** Where the Contacts page opens an agent's card. */
export function agentCardPath(contactId: string): string {
  return contactPagePath({ id: contactId, listId: MAIN_CONTACT_LIST_ID });
}

/** The agent's own page, where its card links back to. */
export function agentPagePath(agentId: string): string {
  return `/agents/${encodeURIComponent(agentId)}`;
}
