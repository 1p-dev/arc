import type { DatabaseSync } from "node:sqlite";
import { getChatCatalogDb } from "../chat-catalog/store.js";
import { loadConfig } from "../config/io.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { sqlParams } from "../player-one-db/orchestration-store.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { CHAT_TRASH_TYPE } from "./types.js";

/**
 * A chat that never ran: its catalogue row (`session_index`) binds no generation (`sessionId = ''`), the runtime store
 * holds no entry for its key, and Trash holds no record of it. Nothing of it is on disk, so the row is all there is.
 *
 * A spawn refused before its first turn leaves one (issue #166, lane T's live check on a test instance, 22 Nov 2026):
 * the spawn names the chat and files it under its starter's project, which writes the row, then its ephemeral
 * `sessions.delete` removes the store entry and nothing else. The row then read as a child whose transcript had gone
 * missing, and Trash refused its starting chat (`trash_chat_tree_partially_missing`).
 *
 * The ephemeral delete removes such a row (`removeNeverRunChat`), and a Trash move of the tree around one already left
 * behind removes it with the move (`deleteNeverRunChatRows`), as it treats a child with no row at all. A row that binds
 * a generation, a key the runtime store still holds even without a generation, and a chat with a Trash record are not
 * this state: each keeps the handling it had.
 */

type CatalogueRow = { agentId: string | null; sessionId: string | null };

/** Whether the chat at `sessionKey` never ran; a store that cannot be read answers no. */
export function isNeverRunChat(sessionKey: string, db: DatabaseSync = getChatCatalogDb()): boolean {
  const row = db
    .prepare("SELECT agentId, sessionId FROM session_index WHERE sessionKey = ?")
    .get(...sqlParams(sessionKey)) as CatalogueRow | undefined;
  if (!row || (row.sessionId ?? "").trim()) {
    return false;
  }
  if (
    db
      .prepare("SELECT 1 FROM trash_index WHERE entityType = ? AND entityKey = ?")
      .get(...sqlParams(CHAT_TRASH_TYPE, sessionKey))
  ) {
    return false;
  }
  const agentId = row.agentId?.trim() || parseAgentSessionKey(sessionKey)?.agentId || "main";
  try {
    return !SessionStore.get(resolveStorePath(loadConfig().session?.store, { agentId }), sessionKey);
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
  const removeRow = db.prepare("DELETE FROM session_index WHERE sessionKey = ? AND sessionId = ''");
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
