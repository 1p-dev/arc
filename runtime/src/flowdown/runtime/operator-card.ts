/**
 * The operator's own contact card: who the person who owns this instance is.
 *
 * ONE CARD, ALWAYS. The card is the primary `operator` contact in the main
 * list (`isOperatorCardShape` in `contacts.ts`, the one rule). It holds the
 * operator's display name, the one line under it (`description`) and their
 * picture (`avatarRef`, set through `contacts.avatar.set` like any contact's),
 * and it is what the chat, the sidebar and the A2A wire read for "who is the
 * operator" (operator ruling, 2026-09-23: the identity moved off Branding).
 *
 * `ensureOperatorCard` keeps exactly one in existence, idempotently:
 *   1. the primary `operator` in the main list, when there is one;
 *   2. else the only `operator` contact in the main list, promoted, so an
 *      operator who already filed themselves (with their channels) keeps that
 *      row rather than gaining a second one;
 *   3. else a new card, named `OPERATOR_CARD_PLACEHOLDER_NAME`.
 * It runs at boot (the contacts registration) and on every read here, so a
 * knowledge-bundle restore that replaced the main list heals on the next read.
 * The partial unique index on `(listId, kind) WHERE isPrimary = 1` is what
 * makes "at most one" hold under any writer; this module adds "at least one".
 *
 * NEVER DELETED. The store refuses to delete, demote, re-kind or move the card
 * (`OperatorCardProtectedError`), and every surface on top of it (the RPC,
 * `contacts_manage`, the Contacts page) goes through the store.
 */

import { DEFAULT_OPERATOR_NAME } from "../../canon/default-names.js";
import type { OperatorCardFacts } from "../../infra/operator-card-facts.js";
import { DEFAULT_TEAM_CHAT_DISPLAY, type TeamChatDisplayMode } from "../../infra/team-chat-display.js";
import { peekActiveContactMode, type ContactChannelCardRow } from "../../notifications/index.js";
import {
  createContact,
  getPrimaryContact,
  listContactCardChannelRows,
  listContacts,
  MAIN_LIST_ID,
  peekPrimaryOperatorTeamChatDisplay,
  readOperatorCardNotes,
  updateContact,
} from "./contacts.js";
import type { Contact } from "./types.js";

/**
 * Return the ordered `ContactChannelCardRow[]` for the primary operator card,
 * ensuring the operator card exists first via `ensureOperatorCard`.
 */
export function listOperatorCardChannelRows(): ContactChannelCardRow[] {
  return listContactCardChannelRows(ensureOperatorCard().id);
}

/**
 * The name a card starts with before the operator has given one: the default
 * operator name, Player One, which is also what every surface shows for them
 * until they give their own. A placeholder rather than a person: the A2A wire
 * does not send it as a name (`operatorCardName`), so a peer never learns a
 * made-up one.
 */
export const OPERATOR_CARD_PLACEHOLDER_NAME = DEFAULT_OPERATOR_NAME;

/**
 * The placeholder a card was created with before 2026-10-16. A card still
 * holding it is renamed to the current placeholder the next time it is read
 * (`ensureOperatorCard`), so the Contacts page shows Player One too (operator,
 * 2026-10-16). It stays in the placeholder set for any copy read elsewhere.
 */
export const LEGACY_OPERATOR_CARD_PLACEHOLDER_NAME = "Operator";

const OPERATOR_CARD_PLACEHOLDER_NAMES: ReadonlySet<string> = new Set([
  OPERATOR_CARD_PLACEHOLDER_NAME,
  LEGACY_OPERATOR_CARD_PLACEHOLDER_NAME,
]);

/**
 * The operator's card, created or adopted when there is none.
 *
 * Synchronous and cheap on the common path (one indexed read). A write only
 * when no card exists, which is once per instance and after a restore.
 */
export function ensureOperatorCard(): Contact {
  const existing = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
  if (existing) {
    if (existing.displayName.trim() === LEGACY_OPERATOR_CARD_PLACEHOLDER_NAME) {
      return updateContact(existing.id, { displayName: OPERATOR_CARD_PLACEHOLDER_NAME }) ?? existing;
    }
    return existing;
  }
  const operators = listContacts({ listId: MAIN_LIST_ID, kind: "operator", limit: 2 });
  if (operators.length === 1) {
    const promoted = updateContact(operators[0].id, { isPrimary: true });
    if (promoted) {
      return promoted;
    }
  }
  try {
    return createContact({
      listId: MAIN_LIST_ID,
      displayName: OPERATOR_CARD_PLACEHOLDER_NAME,
      kind: "operator",
      isPrimary: true,
    });
  } catch (error) {
    // Another writer made one between the read and the insert (the unique index
    // refused ours): theirs is the card.
    const raced = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
    if (raced) {
      return raced;
    }
    throw error;
  }
}

/** The operator's name as a person would be named, or undefined while it is a placeholder. */
export function operatorCardName(card: Pick<Contact, "displayName">): string | undefined {
  const name = card.displayName.trim();
  return name && !OPERATOR_CARD_PLACEHOLDER_NAMES.has(name) ? name : undefined;
}

/**
 * A name the operator gave, as the card holds it: one line with runs of
 * whitespace collapsed, since it is shown in chats and read out to
 * connections. Undefined when nothing is left. Every writer of the operator's
 * name takes it through this.
 */
export function operatorNameFromText(text: string): string | undefined {
  return text.replace(/\s+/gu, " ").trim() || undefined;
}

/**
 * Who the operator is, for every runtime reader: the one accessor. The chat's
 * user row, the sidebar, the A2A wire's human author and the Admin > User link
 * all read the operator through this (or its RPC, `contacts.operator.get`),
 * never Branding, which held these fields until 2026-09-23.
 *
 * AN OBJECT, NOT A NAME, so it can carry more of the card without its readers
 * changing shape. The notes for agents are deliberately NOT on it: this shape
 * travels to readers that show or send who the operator is, and the notes are
 * for this instance's own non-sandboxed agents only.
 */
export type OperatorIdentity = {
  /** The card's id: the key of its picture in the shared store, and the Contacts page link. */
  contactId: string;
  /** The card's short handle (`c-7kq2`). */
  handle: string;
  /** What to show for the operator here: the card's name, or Player One while it has none. */
  displayName: string;
  /** The name to tell someone else, or undefined while the card still has the placeholder. */
  name?: string;
  /** The line under the name, or undefined when there is none. */
  description?: string;
  /** The card's picture: a bare path this instance serves, or undefined. */
  avatarRef?: string;
  /**
   * The operator's time zone as set on the card (a canonical IANA name), or
   * undefined. The browser's hint is not here: it is not the card's
   * (`infra/operator-time-zone.ts` answers the zone agents are told).
   */
  timezone?: string;
};

export function getOperatorIdentity(): OperatorIdentity {
  const card = ensureOperatorCard();
  const name = operatorCardName(card);
  return {
    contactId: card.id,
    handle: card.handle,
    displayName: name ?? DEFAULT_OPERATOR_NAME,
    ...(name ? { name } : {}),
    ...(card.description ? { description: card.description } : {}),
    ...(card.avatarRef ? { avatarRef: card.avatarRef } : {}),
    ...(card.timezone ? { timezone: card.timezone } : {}),
  };
}

/**
 * Put the name the operator asked to be called on their card, the moment they
 * give it, replacing whatever it held: the operator's own word is the newest
 * fact. Written through `updateContact`, which emits `contacts.changed` for
 * the card; the UI reads the card again on that event, so the chat's user row
 * and the sidebar show the name at once, in the first-run chat as anywhere
 * else. Takes a name already through `operatorNameFromText`. Answers who the
 * operator now is.
 */
export function setOperatorName(name: string): OperatorIdentity {
  updateContact(ensureOperatorCard().id, { displayName: name });
  return getOperatorIdentity();
}

/**
 * What an agent's turn is told about the operator, read without creating a
 * card: the reader `infra/operator-card-facts.ts` is given at boot, on every
 * agent turn's path. The notes are here because this reader serves the
 * prompt of a non-sandboxed agent; the builder decides who sees them.
 */
export function readOperatorCardFactsFromStore(): OperatorCardFacts | undefined {
  const card = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
  if (!card) {
    return undefined;
  }
  const name = operatorCardName(card);
  const agentNotes = readOperatorCardNotes(card.id)?.agentNotes;
  let activeMode: OperatorCardFacts["activeMode"];
  try {
    const active = peekActiveContactMode(card.id);
    if (active?.modeName?.trim()) {
      const setBy = active.setBy.label?.trim() || active.setBy.id?.trim() || active.setBy.kind;
      activeMode = {
        name: active.modeName.trim(),
        ...(setBy ? { setBy } : {}),
        ...(active.endsAt ? { endsAt: active.endsAt } : {}),
      };
    } else {
      activeMode = null;
    }
  } catch {
    // Fail open: mode store errors must never take an agent turn down.
  }
  return {
    ...(name ? { name } : {}),
    ...(agentNotes ? { agentNotes } : {}),
    ...(card.timezone ? { timezone: card.timezone } : {}),
    ...(card.language ? { language: card.language } : {}),
    ...(activeMode !== undefined ? { activeMode } : {}),
  };
}

/**
 * How the operator's chats draw messages between agents: the card's value, or
 * the default (`compact`) when nobody has set one.
 */
export function readOperatorTeamChatDisplay(): TeamChatDisplayMode {
  return ensureOperatorCard().teamChatDisplay ?? DEFAULT_TEAM_CHAT_DISPLAY;
}

/**
 * Read the operator's instance-wide `team_chat_display` setting without
 * creating a card, returning the default (`compact`) when no card exists yet.
 */
export function peekOperatorTeamChatDisplay(): TeamChatDisplayMode {
  return peekPrimaryOperatorTeamChatDisplay() ?? DEFAULT_TEAM_CHAT_DISPLAY;
}

/**
 * Set how the operator's chats draw messages between agents. Written through
 * `updateContact`, which checks the mode (`OperatorCardFieldRefusal`) and
 * emits `contacts.changed` for the card, which is how an open chat hears of
 * it: the UI re-reads the card on that event. Answers the mode now in force.
 */
export function setOperatorTeamChatDisplay(mode: string): TeamChatDisplayMode {
  const card = ensureOperatorCard();
  const updated = updateContact(card.id, { teamChatDisplay: mode });
  return updated?.teamChatDisplay ?? DEFAULT_TEAM_CHAT_DISPLAY;
}

/**
 * Whether the app may fetch the operator's picture from gravatar.com: off
 * unless the operator turned it on (A-1125-41, Frank 25 Nov 2026). Off, the
 * app shows the card's picture or their initials and sends nothing to
 * Gravatar. A privacy setting the operator's own hand sets (Admin > User,
 * `contacts.update` on their card); no agent tool sets it.
 */
export function readOperatorGravatar(): boolean {
  return ensureOperatorCard().gravatar === true;
}
