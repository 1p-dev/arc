import type { DatabaseSync } from "node:sqlite";
import { getChatCatalogDb } from "../chat-catalog/store.js";
import { loadConfig } from "../config/io.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { resolveSessionStoreAgentId, resolveSessionStoreKey } from "../gateway/session-utils.lookup.js";
import { sqlParams } from "../player-one-db/orchestration-store.js";
import { CHAT_TRASH_TYPE } from "./types.js";

/**
 * A chat that never ran: its catalogue row (`session_index`) binds no generation (`sessionId = ''`) and records nothing
 * that happened in it (no message, no text, no person's activity), the runtime store holds no entry for its key, and
 * Trash holds no record of it. Nothing of it is on disk, so the row is all there is.
 *
 * A spawn refused before its first turn leaves one (issue #166, lane T's live check on a test instance, 22 Nov 2026):
 * the spawn names the chat and files it under its starter's project, which writes the row, then its ephemeral
 * `sessions.delete` removes the store entry and nothing else. The row then read as a child whose transcript had gone
 * missing, and Trash refused its starting chat (`trash_chat_tree_partially_missing`).
 *
 * The ephemeral delete removes such a row (`removeNeverRunChat`), and a Trash move of the tree around one already left
 * behind removes it with the move (`deleteNeverRunChatRows`), as it treats a child with no row at all. A row that binds
 * a generation, a key the runtime store still holds even without a generation, and a chat with a Trash record are not
 * this state: each keeps the handling it had. Nor is a row left blank by a chat that did run (a crash before its
 * generation was bound, then its store entry pruned): what it recorded happening keeps it, so its transcript is never
 * orphaned by a delete that skipped the Trash.
 */

/**
 * The row of a chat that never ran, as SQL: the check and the delete share it, so the delete can remove only what the
 * check saw. Read by the row's own columns, never by what is missing elsewhere.
 */
const NEVER_RAN_ROW = `sessionId = ''
  AND messageCount = 0
  AND COALESCE(firstText, '') = ''
  AND COALESCE(lastText, '') = ''
  AND firstTextAt IS NULL
  AND lastTextAt IS NULL
  AND lastExternalUserAt IS NULL`;

/** Whether the runtime store holds the key, found as the gateway finds it: the store of the agent the key names. */
function runtimeStoreHolds(sessionKey: string): boolean {
  const cfg = loadConfig();
  const storeKey = resolveSessionStoreKey({ cfg, sessionKey });
  const storePath = resolveStorePath(cfg.session?.store, { agentId: resolveSessionStoreAgentId(cfg, storeKey) });
  return Boolean(
    SessionStore.get(storePath, storeKey) ??
    (storeKey === sessionKey ? undefined : SessionStore.get(storePath, sessionKey)),
  );
}

/** Whether the chat at `sessionKey` never ran; a store that cannot be read answers no. */
export function isNeverRunChat(sessionKey: string, db: DatabaseSync = getChatCatalogDb()): boolean {
  if (
    !db.prepare(`SELECT 1 FROM session_index WHERE sessionKey = ? AND ${NEVER_RAN_ROW}`).get(...sqlParams(sessionKey))
  ) {
    return false;
  }
  if (
    db
      .prepare("SELECT 1 FROM trash_index WHERE entityType = ? AND entityKey = ?")
      .get(...sqlParams(CHAT_TRASH_TYPE, sessionKey))
  ) {
    return false;
  }
  try {
    return !runtimeStoreHolds(sessionKey);
  } catch {
    return false;
  }
}

/**
 * Deletes the rows of chats that never ran, with their project rows, inside the caller's transaction. Re-checks each
 * first and throws `trash_chat_never_run_changed:<key>` when one has started or been filed since, so the caller rolls
 * back rather than remove a chat that now exists.
 */
export function deleteNeverRunChatRows(db: DatabaseSync, sessionKeys: readonly string[]): void {
  const removeRow = db.prepare(`DELETE FROM session_index WHERE sessionKey = ? AND ${NEVER_RAN_ROW}`);
  const removeProject = db.prepare("DELETE FROM session_projects WHERE session_key = ?");
  for (const sessionKey of sessionKeys) {
    if (!isNeverRunChat(sessionKey, db) || Number(removeRow.run(...sqlParams(sessionKey)).changes ?? 0) !== 1) {
      throw new Error(`trash_chat_never_run_changed:${sessionKey}`);
    }
    removeProject.run(...sqlParams(sessionKey));
  }
}

/** Removes the row of a chat that never ran, in its own transaction; answers whether there was one to remove. */
export function removeNeverRunChat(sessionKeyValue: string): boolean {
  const sessionKey = sessionKeyValue.trim();
  const db = getChatCatalogDb();
  if (!sessionKey || !isNeverRunChat(sessionKey, db)) {
    return false;
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!isNeverRunChat(sessionKey, db)) {
      db.exec("ROLLBACK");
      return false;
    }
    deleteNeverRunChatRows(db, [sessionKey]);
    db.exec("COMMIT");
    return true;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
