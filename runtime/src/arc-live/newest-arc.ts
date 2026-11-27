import type { DatabaseSync } from "node:sqlite";

/**
 * The top chat of the arc that wrote to the journal last (A-1123-01, the bare Live arc page), found here and not by
 * the page, leaving out the arcs of pretend projects (D-1127): while a test writes in one, the operator's own bare
 * Live arc must not open on it. The runtime's own start and finish rows count, so a coding harness that writes nothing
 * itself still puts its tree first.
 *
 * An entry carries the project its writer was filed in when it was written, so a pretend project's entries are passed
 * over in the query itself, however many a test wrote in a burst; the chats the arcs name are checked once more
 * against the stores (`skipChat`), for an arc whose root is filed in one but whose entry is not.
 */

/** Matching entries read, newest first, before it gives up. */
const SCAN_ENTRIES = 200;
/** The longest chat key taken from an entry; anything longer is no chat key. */
const CHAT_KEY_MAX = 512;

type Row = { arc: string | null; root_key: string | null };

function chatKeyOf(value: string | null): string | null {
  return typeof value === "string" && value.trim() && value.length <= CHAT_KEY_MAX ? value : null;
}

/** The arc an entry belongs to, by its top chat: its arc, else the root of its tree. */
export function newestArcChat(
  db: DatabaseSync,
  pretend: { projects: ReadonlySet<string>; skipChat: (chat: string) => boolean },
): string | null {
  const projects = [...pretend.projects];
  const outsidePretend =
    projects.length > 0 ? ` WHERE project IS NULL OR project NOT IN (${projects.map(() => "?").join(", ")})` : "";
  const rows = db
    .prepare(`SELECT arc, root_key FROM journal_entries${outsidePretend} ORDER BY at DESC, id DESC LIMIT ?`)
    .all(...projects, SCAN_ENTRIES) as Row[];
  const judged = new Map<string, boolean>();
  for (const row of rows) {
    const chat = chatKeyOf(row.arc) ?? chatKeyOf(row.root_key);
    if (chat === null) {
      continue;
    }
    const left = judged.get(chat) ?? pretend.skipChat(chat);
    judged.set(chat, left);
    if (!left) {
      return chat;
    }
  }
  return null;
}
