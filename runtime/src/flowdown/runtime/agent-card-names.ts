/**
 * Reading an agent's name from its contact card (operator ruling, 2026-10-27).
 *
 * ONE HOME FOR THE NAME. A local agent's name lives on its own contact card:
 * a contact in the main list, flagged `isAgent`, linked to the agent by a
 * channel row `agent` / `<agentId>` (the same stable-key pattern the `a2a:`
 * speakers use). The registration file (`agents/<id>/agent.json`) no longer
 * carries it: two copies there (`name` and `identity.name`) drifted apart on
 * the first rename that wrote only one of them.
 *
 * READS ONLY, AND LIGHT. This file touches nothing but the orchestration
 * store, so the hot readers (the roster, the prompt's Runtime footer) do not
 * pull the contacts module and its picture store into their import graph. The
 * writes are `agent-card.ts`'s.
 *
 * FAIL-SOFT. A store that cannot be opened (a newer build's file, a disk
 * error) answers "no card", and the caller falls back to the default name or
 * the id, so a broken directory never takes a chat or the roster down with it.
 */

import { A2A_DISPLAY_NAME_MAX_CHARS, withoutUnsafePeerText } from "../../a2a/peer-text.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getOrchestrationDb, sqlParams } from "../../player-one-db/orchestration-store.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { MAIN_CONTACT_LIST_ID } from "./types.js";

/** The contact channel that links a card to its agent; the address is the agent id. */
export const AGENT_CARD_CHANNEL = "agent";

/**
 * A name as a card holds it: one line, runs of whitespace collapsed, without
 * the control and direction characters a connection would refuse, and no
 * longer than a display name may be anywhere it travels (128 code points, the
 * A2A envelope's limit), since it is shown in chats, sent to connections and
 * written into the agent's own prompt. Applied on write and again on read,
 * since the Contacts page and `contacts_manage` write a card's name directly.
 * Undefined when nothing is left.
 */
export function agentCardNameFromText(text: string | null | undefined): string | undefined {
  const line = withoutUnsafePeerText(text?.replace(/\s+/gu, " ") ?? "").trim();
  if (!line) {
    return undefined;
  }
  return Array.from(line).slice(0, A2A_DISPLAY_NAME_MAX_CHARS).join("").trim() || undefined;
}

/** What a reader needs from an agent's card. */
export type AgentCardName = {
  contactId: string;
  name: string;
};

const log = createSubsystemLogger("contacts/agent-card");
let warned = false;

function warnOnce(error: unknown): void {
  if (warned) {
    return;
  }
  warned = true;
  log.warn(`evt=agent_card_read_failed ${error instanceof Error ? error.message : String(error)}`);
}

type Row = { agentId?: unknown; contactId?: unknown; displayName?: unknown };

function readRow(row: Row | undefined): AgentCardName | undefined {
  const name = typeof row?.displayName === "string" ? agentCardNameFromText(row.displayName) : undefined;
  if (!row || !name || typeof row.contactId !== "string") {
    return undefined;
  }
  return { contactId: row.contactId, name };
}

// The main list's unique (listId, channel, address) index makes this at most
// one card per agent; a copy of the link row in any other list is not a card.
const SELECT_CARDS = `SELECT ch.address AS agentId, c.id AS contactId, c.displayName AS displayName
   FROM contact_channels ch JOIN contacts c ON c.id = ch.contactId
  WHERE ch.channel = ? AND ch.listId = ? AND c.isAgent = 1 AND c.mergedInto IS NULL`;

/** The card behind one agent, in one indexed read, or undefined when it has none. */
export function readAgentCardName(agentId: string): AgentCardName | undefined {
  try {
    const row = getOrchestrationDb()
      .prepare(`${SELECT_CARDS} AND ch.address = ? LIMIT 1`)
      .get(...sqlParams(AGENT_CARD_CHANNEL, MAIN_CONTACT_LIST_ID, normalizeAgentId(agentId))) as Row | undefined;
    return readRow(row);
  } catch (error) {
    warnOnce(error);
    return undefined;
  }
}

/** Every agent's card, keyed by agent id, in one read: for the roster. */
export function readAgentCardNames(): Map<string, AgentCardName> {
  const cards = new Map<string, AgentCardName>();
  try {
    const rows = getOrchestrationDb()
      .prepare(SELECT_CARDS)
      .all(...sqlParams(AGENT_CARD_CHANNEL, MAIN_CONTACT_LIST_ID)) as Row[];
    for (const row of rows) {
      const card = readRow(row);
      if (card && typeof row.agentId === "string") {
        cards.set(normalizeAgentId(row.agentId), card);
      }
    }
  } catch (error) {
    warnOnce(error);
  }
  return cards;
}
