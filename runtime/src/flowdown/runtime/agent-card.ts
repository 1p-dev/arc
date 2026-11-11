/**
 * Writing an agent's contact card: made with the agent, renamed with it and
 * deleted with it (operator rulings, 2026-10-27). The card is the one home of
 * every agent's name, emoji and picture, local or imported; reading it is
 * `agent-card-names.ts`'s, and its picture is `agent-card-picture.ts`'s.
 *
 * Every path that registers an agent calls `ensureAgentCard` once (the
 * `agent_create` tool, the `agents.create` RPC, the CLI, main's and the core
 * agents' seeding, an A2A import), and the boot-once migrations
 * `2026-10-27-agent-cards` and `2026-10-27-agent-card-faces` gave the agents
 * that existed before this a card each, with its picture and emoji. Nothing
 * checks again on read: a missing card shows as the default name or the id,
 * which is a bug to fix at its creation path, not to paper over here.
 *
 * A card an earlier agent of the id left (a registration removed by hand, or
 * deleted by a build from before the card went with it) is taken away when a
 * new agent is registered under the id, so the card made for the new agent is
 * a new one (`agents/agent-record/settle.ts`).
 *
 * THE KIND IS THE RELATIONSHIP, as on every contact: `team` for one of this
 * installation's own agents, `external` for an agent another instance shares
 * with it.
 */

import { defaultAgentName } from "../../canon/default-names.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { checkAgentCardEmoji } from "./agent-card-emoji.js";
import { agentCardNameFromText, readAgentCardName } from "./agent-card-names.js";
import { AgentCardFieldRefusal, deleteContact, getContact, insertAgentCard, updateContact } from "./contacts.js";
import type { Contact } from "./types.js";

export type AgentCardKind = "team" | "external";

/**
 * The agent's card, made with `name` (and `emoji`, when it is one emoji) when
 * it has none. A card that exists keeps its name and emoji: this is "make sure
 * there is one", never a rename.
 */
export function ensureAgentCard(params: {
  agentId: string;
  name: string;
  kind?: AgentCardKind;
  emoji?: string | null;
  /** The caller holds the open transaction this card belongs to (`insertAgentCard`). */
  withinCallerTransaction?: boolean;
}): Contact {
  const agentId = normalizeAgentId(params.agentId);
  const held = readAgentCardName(agentId);
  const existing = held ? getContact(held.contactId) : null;
  if (existing) {
    return existing;
  }
  const displayName = agentCardNameFromText(params.name) ?? agentId;
  const emoji = checkAgentCardEmoji(params.emoji);
  return insertAgentCard({
    agentId,
    displayName,
    kind: params.kind ?? "team",
    emoji: emoji.ok ? emoji.emoji : null,
    ...(params.withinCallerTransaction ? { withinCallerTransaction: true } : {}),
  });
}

/** Rename the agent: its card's name, the card made first when it has none. */
export function renameAgentCard(params: {
  agentId: string;
  name: string;
  kind?: AgentCardKind;
  withinCallerTransaction?: boolean;
}): Contact {
  const name = agentCardNameFromText(params.name);
  if (!name) {
    throw new Error("an agent's name cannot be empty");
  }
  const card = ensureAgentCard({
    agentId: params.agentId,
    name,
    ...(params.kind ? { kind: params.kind } : {}),
    ...(params.withinCallerTransaction ? { withinCallerTransaction: true } : {}),
  });
  if (card.displayName === name) {
    return card;
  }
  return updateContact(card.id, { displayName: name }) ?? card;
}

/**
 * Set or clear (null, empty) the agent's emoji on its card, the card made
 * first when it has none. Refused before anything is written when it is not
 * one emoji (`AgentCardFieldRefusal`, `invalid_emoji`).
 */
export function setAgentCardEmoji(params: { agentId: string; emoji: string | null }): Contact {
  const check = checkAgentCardEmoji(params.emoji);
  if (!check.ok) {
    throw new AgentCardFieldRefusal(check.code, check.message);
  }
  const agentId = normalizeAgentId(params.agentId);
  const card = ensureAgentCard({ agentId, name: unnamedAgentCardName(agentId), emoji: check.emoji });
  if ((card.emoji ?? null) === check.emoji) {
    return card;
  }
  return updateContact(card.id, { emoji: check.emoji }) ?? card;
}

/**
 * The name a card made for an agent nobody named starts with: what the agent
 * already shows as (the default, Ready for main, else its id).
 */
export function unnamedAgentCardName(agentId: string): string {
  const id = normalizeAgentId(agentId);
  return defaultAgentName(id) ?? id;
}

/** The agent was deleted: its card goes with it. False when it had none. */
export function deleteAgentCard(agentId: string): boolean {
  const held = readAgentCardName(agentId);
  return held ? deleteContact(held.contactId, { agentCard: true }) : false;
}
