import { isRowDamaged } from "../../config/sessions/damaged-row.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { getStoredSessionRowStrict, normalizeStoreSessionKey } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";

export type SessionRowForSideWork =
  | { state: "read"; row: SessionEntry | undefined }
  /** The row is there but damaged, or the session store did not answer: a pool picked for the chat is not known. */
  | { state: "unreadable" };

/**
 * A chat's own stored row, for work that pays from the chat's pool but holds only its key (a tool's own model run, a
 * helper job, a side call). The ordinary read answers a row it cannot read as no row, or with an older one under another
 * spelling of the key, and the work would then be paid from a pool nobody chose for the chat.
 *
 * A chat with no row yet reads as none, whatever became of the import of an older `sessions.json`.
 */
export function readSessionRowForSideWork(storePath: string, sessionKey: string): SessionRowForSideWork {
  // First, as it also imports an older `sessions.json` that is still waiting.
  const entry = SessionStore.get(storePath, sessionKey);
  const key = sessionKey.trim();
  if (entry && key === normalizeStoreSessionKey(key)) {
    return { state: "read", row: entry };
  }
  const stored = getStoredSessionRowStrict(storePath, key);
  if (stored.state === "found") {
    return { state: "read", row: stored.entry };
  }
  if (stored.state !== "missing") {
    return { state: "unreadable" };
  }
  // With no row of its own that reads, a damaged one under another spelling of the key may be the chat's.
  return !entry && isRowDamaged(storePath, key) ? { state: "unreadable" } : { state: "read", row: entry };
}
