/**
 * Reading an agent's name, emoji and picture from its contact card (operator
 * rulings, 2026-10-27).
 *
 * ONE HOME FOR THE NAME AND THE FACE. Every agent's name, emoji and picture
 * live on its own contact card, local or imported over A2A: a contact in the
 * main list, flagged `isAgent`, linked to the agent by a channel row `agent` /
 * `<agentId>` (the same stable-key pattern the `a2a:` speakers use). The
 * registration file (`agents/<id>/agent.json`) no longer carries them: two
 * copies of the name there (`name` and `identity.name`) drifted apart on the
 * first rename that wrote only one of them.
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

import { createHash } from "node:crypto";
import { A2A_DISPLAY_NAME_MAX_CHARS, withoutUnsafePeerText } from "../../a2a/peer-text.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getOrchestrationDb, sqlParams } from "../../player-one-db/orchestration-store.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { readAgentCardEmoji } from "./agent-card-emoji.js";
import { isOwnContactAvatarRef } from "./contact-avatar-key.js";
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
  // Every invisible character goes too (review, 2026-10-27): Unicode tag
  // characters and variation selectors can hide text in a name that reaches
  // the agent's prompt. Kept: the zero-width joiner and non-joiner (emoji
  // sequences, and Persian and Indic names need them) and the emoji
  // presentation selector.
  const line = withoutUnsafePeerText(text?.replace(/\s+/gu, " ") ?? "")
    .replace(/(?!\u200C|\u200D|\uFE0F)\p{Default_Ignorable_Code_Point}/gu, "")
    .trim();
  if (!line) {
    return undefined;
  }
  return Array.from(line).slice(0, A2A_DISPLAY_NAME_MAX_CHARS).join("").trim() || undefined;
}

/** What a reader needs from an agent's card. */
export type AgentCard = {
  contactId: string;
  name: string;
  /** Its emoji, checked on read (`agent-card-emoji.ts`), or absent. */
  emoji?: string;
  /**
   * Its picture, a bare `/__avatars__/shared/<key>?v=...` path, and only when
   * it is the file under the card's own key (`contactAvatarKey`): an agent's
   * picture is that file and no other.
   */
  avatarRef?: string;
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

type Row = { agentId?: unknown; contactId?: unknown; displayName?: unknown; emoji?: unknown; avatarRef?: unknown };

function readRow(row: Row | undefined): AgentCard | undefined {
  const name = typeof row?.displayName === "string" ? agentCardNameFromText(row.displayName) : undefined;
  if (!row || !name || typeof row.contactId !== "string") {
    return undefined;
  }
  const emoji = readAgentCardEmoji(row.emoji);
  const avatarRef = isOwnContactAvatarRef(row.contactId, row.avatarRef) ? row.avatarRef : undefined;
  return { contactId: row.contactId, name, ...(emoji ? { emoji } : {}), ...(avatarRef ? { avatarRef } : {}) };
}

// The main list's unique (listId, channel, address) index makes this at most
// one card per agent; a copy of the link row in any other list is not a card.
const SELECT_CARDS = `SELECT ch.address AS agentId, c.id AS contactId, c.displayName AS displayName,
        c.emoji AS emoji, c.avatarRef AS avatarRef
   FROM contact_channels ch JOIN contacts c ON c.id = ch.contactId
  WHERE ch.channel = ? AND ch.listId = ? AND c.isAgent = 1 AND c.mergedInto IS NULL`;

/** The card behind one agent, in one indexed read, or undefined when it has none. */
export function readAgentCardName(agentId: string): AgentCard | undefined {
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
export function readAgentCardNames(): Map<string, AgentCard> {
  const cards = new Map<string, AgentCard>();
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

/**
 * Where an agent card's metadata records the digest (SHA-256, hex) of the
 * bytes its picture was made from (`agent-card-picture.ts`): a built-in
 * picture is replaced only when its asset's digest changes, and a spare pool
 * face an agent wears is told apart by it.
 */
export const AGENT_CARD_PICTURE_DIGEST_KEY = "pictureDigest";

/**
 * Where an agent card's metadata records how its picture was encoded
 * (`agents/avatar-sizes.ts`, `AGENT_PICTURE_ENCODING`), beside the digest of
 * what it was made from: a built-in picture whose source is unchanged is made
 * again when the encoding is older than the current one.
 */
export const AGENT_CARD_PICTURE_ENCODING_KEY = "pictureEncoding";

/**
 * The encoding a card's metadata records for its picture. 1 for a card that
 * records none, which is every picture kept before the number existed (a
 * 250 px palette PNG), so an unreadable value reads as the oldest.
 */
export function agentCardPictureEncodingOf(metadata: Record<string, unknown> | null | undefined): number {
  const value = metadata?.[AGENT_CARD_PICTURE_ENCODING_KEY];
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : 1;
}

/** The digest of the bytes a picture was made from, as a card's metadata records it. */
export function agentPictureDigest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The picture digest a card's metadata records, or undefined. */
export function agentCardPictureDigestOf(metadata: Record<string, unknown> | null | undefined): string | undefined {
  const value = metadata?.[AGENT_CARD_PICTURE_DIGEST_KEY];
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : undefined;
}

/**
 * The digests of the bytes every agent card's picture was made from
 * (`agent-card-picture.ts`), in one read: how `avatar_browse` tells a spare
 * pool face that an agent already wears from a fresh one. Empty when the store
 * cannot be opened.
 */
export function readAgentCardPictureDigests(): Set<string> {
  const digests = new Set<string>();
  try {
    const rows = getOrchestrationDb()
      .prepare(
        `SELECT c.metadata AS metadata
           FROM contact_channels ch JOIN contacts c ON c.id = ch.contactId
          WHERE ch.channel = ? AND ch.listId = ? AND c.isAgent = 1 AND c.mergedInto IS NULL
            AND c.avatarRef IS NOT NULL AND c.metadata IS NOT NULL`,
      )
      .all(...sqlParams(AGENT_CARD_CHANNEL, MAIN_CONTACT_LIST_ID)) as Array<{ metadata?: unknown }>;
    for (const row of rows) {
      const digest = readPictureDigest(row.metadata);
      if (digest) {
        digests.add(digest);
      }
    }
  } catch (error) {
    warnOnce(error);
  }
  return digests;
}

function readPictureDigest(metadata: unknown): string | undefined {
  if (typeof metadata !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(metadata);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? agentCardPictureDigestOf(parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
