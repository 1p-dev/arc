import type { DatabaseSync } from "node:sqlite";

/**
 * The top chat of the arc that wrote to the journal last (A-1123-01, the bare Live arc page), found here and not by
 * the page, leaving out the arcs of pretend projects (D-1127): while a test writes in one, the operator's own bare
 * Live arc must not open on it. The runtime's own start and finish rows count, so a coding harness that writes nothing
 * itself still puts its tree first.
 */

/** Entries read, newest first, before it gives up: a run of a test's entries cannot hide the arc behind it. */
const SCAN_ENTRIES = 200;
/** The longest chat key taken from an entry; anything longer is no chat key. */
const CHAT_KEY_MAX = 512;

type Row = { arc: string | null; root_key: string | null };

function chatKeyOf(value: string | null): string | null {
  return typeof value === "string" && value.trim() && value.length <= CHAT_KEY_MAX ? value : null;
}

/** The arc an entry belongs to, by its top chat: its arc, else the root of its tree. */
export function newestArcChat(db: DatabaseSync, skip: (chat: string) => boolean): string | null {
  const rows = db
    .prepare("SELECT arc, root_key FROM journal_entries ORDER BY at DESC, id DESC LIMIT ?")
    .all(SCAN_ENTRIES) as Row[];
  const judged = new Map<string, boolean>();
  for (const row of rows) {
    const chat = chatKeyOf(row.arc) ?? chatKeyOf(row.root_key);
    if (chat === null) {
      continue;
    }
    const left = judged.get(chat) ?? skip(chat);
    judged.set(chat, left);
    if (!left) {
      return chat;
    }
  }
  return null;
}
