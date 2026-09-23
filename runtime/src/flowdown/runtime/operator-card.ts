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

import { createContact, getPrimaryContact, listContacts, MAIN_LIST_ID, updateContact } from "./contacts.js";
import type { Contact } from "./types.js";

/**
 * The name a card starts with before the operator has given one. A placeholder
 * rather than a person: the A2A wire does not send it as a name
 * (`operatorCardName`), so a peer never learns a made-up one.
 */
export const OPERATOR_CARD_PLACEHOLDER_NAME = "Operator";

/**
 * The operator's card, created or adopted when there is none.
 *
 * Synchronous and cheap on the common path (one indexed read). A write only
 * when no card exists, which is once per instance and after a restore.
 */
export function ensureOperatorCard(): Contact {
  const existing = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
  if (existing) {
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

/** The operator's name as a person would be named, or undefined while it is the placeholder. */
export function operatorCardName(card: Pick<Contact, "displayName">): string | undefined {
  const name = card.displayName.trim();
  return name && name !== OPERATOR_CARD_PLACEHOLDER_NAME ? name : undefined;
}
