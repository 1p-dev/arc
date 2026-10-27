/**
 * Writing an agent's contact card: made with the agent, renamed with it and
 * deleted with it (operator ruling, 2026-10-27). The card is the one home of a
 * local agent's name; reading it is `agent-card-names.ts`'s.
 *
 * Every path that registers a local agent calls `ensureAgentCard` once (the
 * `agent_create` tool, the `agents.create` RPC, the CLI, main's and the core
 * agents' seeding), and the boot-once migration `2026-10-27-agent-cards` gave
 * the agents that existed before this a card each. Nothing checks again on
 * read: a missing card shows as the default name or the id, which is a bug to
 * fix at its creation path, not to paper over here.
 *
 * An imported A2A agent has no card yet: its name is the copy of the other
 * side's share card in its registration (layer two of this move).
 */

import { normalizeAgentId } from "../../routing/session-key.js";
import { agentCardNameFromText, readAgentCardName } from "./agent-card-names.js";
import { deleteContact, getContact, insertAgentCard, updateContact } from "./contacts.js";
import type { Contact } from "./types.js";

/**
 * The agent's card, made with `name` when it has none. A card that exists keeps
 * its name: this is "make sure there is one", never a rename.
 */
export function ensureAgentCard(params: { agentId: string; name: string }): Contact {
  const agentId = normalizeAgentId(params.agentId);
  const held = readAgentCardName(agentId);
  const existing = held ? getContact(held.contactId) : null;
  if (existing) {
    return existing;
  }
  const displayName = agentCardNameFromText(params.name) ?? agentId;
  return insertAgentCard({ agentId, displayName });
}

/** Rename the agent: its card's name, the card made first when it has none. */
export function renameAgentCard(params: { agentId: string; name: string }): Contact {
  const name = agentCardNameFromText(params.name);
  if (!name) {
    throw new Error("an agent's name cannot be empty");
  }
  const card = ensureAgentCard({ agentId: params.agentId, name });
  if (card.displayName === name) {
    return card;
  }
  return updateContact(card.id, { displayName: name }) ?? card;
}

/** The agent was deleted: its card goes with it. False when it had none. */
export function deleteAgentCard(agentId: string): boolean {
  const held = readAgentCardName(agentId);
  return held ? deleteContact(held.contactId, { agentCard: true }) : false;
}
