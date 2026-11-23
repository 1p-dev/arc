import { readComposerDraft, writeComposerDraft } from "./composer-drafts";

/**
 * Text handed to a chat's composer from elsewhere in Arc, never sent by itself: an app's "Answer in the chat" (the org
 * view's hard-to-undo choices), which opens the asking chat with the answer written for the person to read and send.
 *
 * The text joins the chat's saved draft (`composer-drafts.ts`), after whatever the person had already written, so a
 * composer that mounts for the chat restores it, in this window or another. A composer already open for that chat is
 * told by an event on this window (`CHAT_DRAFT_OFFERED_EVENT`, carrying the offered text alone) and joins it to what
 * the person has typed there, saved or not.
 */

export const CHAT_DRAFT_OFFERED_EVENT = "player-one:chat-draft-offered";

/** The offered text alone; an open composer joins it to its own. */
export type ChatDraftOffered = { sessionKey: string; text: string };

/** The draft as it reads with `offered` after what was already there. */
export function joinedDraft(existing: string | null | undefined, offered: string): string {
  const before = existing?.trimEnd() ?? "";
  if (!before) return offered;
  if (before.endsWith(offered)) return before;
  return `${before}\n\n${offered}`;
}

/** Puts `text` in the chat's composer draft and tells an open composer for the chat. */
export function offerChatDraft(sessionKey: string, text: string, target: Window = window): void {
  writeComposerDraft(sessionKey, joinedDraft(readComposerDraft(sessionKey), text));
  target.dispatchEvent(new CustomEvent<ChatDraftOffered>(CHAT_DRAFT_OFFERED_EVENT, { detail: { sessionKey, text } }));
}
