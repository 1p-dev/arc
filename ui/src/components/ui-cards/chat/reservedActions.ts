/**
 * The canon's two reserved action names, for the chat's eager code: the
 * answer bubble and the rows about a card (DISMISS_ACTION and REOPEN_ACTION in
 * runtime/src/canon/a2ui-chat-catalogue.mjs). Everything in the cards chunk
 * imports them from the canon through host/canon.ts. This file exists because
 * importing the canon here would move the whole catalogue, about 11 KB gzip,
 * into every chat's first load, and the chat page's eager graph carries
 * nothing of ui-cards but chat/ (host/eager-graph.test.ts). The types are the
 * canon's own (a type import is erased from the build), so a renamed action
 * fails the typecheck, and reservedActions.test.ts compares the values.
 */
import type { DISMISS_ACTION as CANON_DISMISS, REOPEN_ACTION as CANON_REOPEN } from "../host/canon";

/** Closes a card without an answer. */
export const DISMISS_ACTION: typeof CANON_DISMISS = "dismiss";

/** Withdraws an answer so the card can be answered again (DECISIONS 27). */
export const REOPEN_ACTION: typeof CANON_REOPEN = "reopen";
