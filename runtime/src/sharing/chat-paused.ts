/**
 * Whether a share chat is paused: while the chat sits in Trash, nothing a
 * member sends starts a turn there (security review finding 25). Passive rows
 * still land, so a restore loses nothing; Always is cleared by files-and-wake
 * the first time an arrival meets the trashed chat, so a restore never turns
 * it back on by itself.
 *
 * A leaf, because the share door in `gateway/session-input-runtime.ts` asks it
 * on every share delivery.
 */

import { getTrashItem } from "../trash/store.js";

export function isShareChatPaused(sessionKey: string): boolean {
  if (!sessionKey.trim()) {
    return false;
  }
  try {
    return getTrashItem("chat", sessionKey) !== null;
  } catch {
    // An unreadable trash index cannot say the chat is trashed; the chat's own
    // row decides whether it exists at all.
    return false;
  }
}
