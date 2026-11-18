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

import { isChatInTrash } from "../trash/chat-in-trash.js";

export function isShareChatPaused(sessionKey: string): boolean {
  return isChatInTrash(sessionKey);
}
