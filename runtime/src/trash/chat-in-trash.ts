/**
 * Whether a chat is in the Trash, for a path about to act on it as a live chat. A leaf, so the share door
 * (`sharing/chat-paused.ts`, on every share delivery) and the reset paths ask it without loading the Trash module.
 *
 * A reset of a chat whose generation the Trash holds is refused (`CHAT_IN_TRASH_RESET_MESSAGE`): it gives the chat's
 * store a new generation and archives the one the Trash holds, so the chat stays hidden and can never be restored
 * (`trash_restore_runtime_generation_conflict`). Restored first, it resets as any chat does. A newer chat on the same
 * key (imported after its old one went to the Trash) is not the trashed one, and resets.
 */

import { getTrashItem, isChatGenerationTrashed } from "./store.js";
import { CHAT_TRASH_TYPE } from "./types.js";

/** What a reset of a chat in the Trash answers, on every reset path. */
export const CHAT_IN_TRASH_RESET_MESSAGE = "This chat is in the Trash. Restore the chat from the Trash first.";

/** The refusal's code, for callers that tell it apart from other refusals. */
export const CHAT_IN_TRASH_CODE = "chat_in_trash";

/** Whether the Trash holds any chat at this key. */
export function isChatInTrash(sessionKey: string): boolean {
  if (!sessionKey.trim()) {
    return false;
  }
  try {
    return getTrashItem(CHAT_TRASH_TYPE, sessionKey) !== null;
  } catch {
    // An unreadable trash index cannot say the chat is trashed; the chat's own
    // row decides whether it exists at all.
    return false;
  }
}

/**
 * Whether the Trash holds this generation of the chat: the one a reset would replace and a restore needs. A key with no
 * generation has nothing to lose, and an unreadable Trash index cannot say the chat is there.
 */
export function isChatGenerationInTrash(sessionKey: string, sessionId: string | undefined): boolean {
  if (!sessionKey.trim() || !sessionId?.trim()) {
    return false;
  }
  try {
    return isChatGenerationTrashed(sessionKey.trim(), sessionId.trim());
  } catch {
    return false;
  }
}
