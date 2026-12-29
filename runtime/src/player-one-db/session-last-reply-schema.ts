import type { DatabaseSync } from "node:sqlite";

/** Set in `player_one_meta` once the one-time last-reply fill has looked at every chat. */
export const LAST_REPLY_FILL_DONE_META_KEY = "sidebar_last_reply_fill_v1";
/** Resumable cursor for the one-time last-reply fill in `player_one_meta`. */
export const LAST_REPLY_FILL_CURSOR_META_KEY = "sidebar_last_reply_fill_v1_cursor";

/**
 * The start of the last reply of a chat's own agent, for the second line of its
 * row in the chat list. `sidebar/last-reply.ts` decides what may stand here;
 * `lastText` beside it is the last message of anybody.
 *
 * Both are null until the agent replies, and are written together. Additive and
 * nullable: an older build ignores them.
 *
 * They belong to one conversation. A row that is given another one (a reset, a
 * repoint, an import onto a key that was in use) loses them, by a trigger, so no
 * writer of `sessionId` has to remember it. A row's first id is not a change.
 */
export function ensureSessionLastReplyColumns(db: DatabaseSync): { alreadyPresent: boolean } {
  const columns = db.prepare("PRAGMA table_info(session_index)").all() as Array<{ name: string }>;
  const hasLastReply = columns.some((column) => column.name === "lastReply");
  const hasLastReplyAt = columns.some((column) => column.name === "lastReplyAt");
  if (!hasLastReply) {
    db.exec("ALTER TABLE session_index ADD COLUMN lastReply TEXT");
  }
  if (!hasLastReplyAt) {
    db.exec("ALTER TABLE session_index ADD COLUMN lastReplyAt TEXT");
  }
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_session_index_last_reply_conversation
    AFTER UPDATE OF sessionId ON session_index
    WHEN OLD.sessionId <> '' AND NEW.sessionId <> OLD.sessionId
    BEGIN
      UPDATE session_index SET lastReply = NULL, lastReplyAt = NULL WHERE sessionKey = NEW.sessionKey;
    END;
  `);
  return { alreadyPresent: hasLastReply || hasLastReplyAt };
}
