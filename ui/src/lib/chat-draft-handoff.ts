import { readComposerDraft, writeComposerDraft } from "./composer-drafts";

/**
 * Text handed to a chat's composer from elsewhere in Arc, never sent by itself: an app's "Answer in the chat" (the org
 * view's hard-to-undo choices), which opens the asking chat with the answer written for the person to read and send.
 *
 * The text joins the chat's saved draft (`composer-drafts.ts`), after whatever the person had already written, so a
 * composer that mounts for the chat restores it, in this window or another. A composer already open for that chat is
 * told by an event on this window (`CHAT_DRAFT_OFFERED_EVENT`, carrying the offered text alone) and joins it to what
 * the person has typed there, saved or not, unless the person is typing in that composer at that moment: then it waits
 * until they leave it (`useOfferedDraft.ts`), since nothing moves under their hands.
 */

export const CHAT_DRAFT_OFFERED_EVENT = "player-one:chat-draft-offered";

/** The offered text alone; an open composer joins it to its own. */
export type ChatDraftOffered = { sessionKey: string; text: string };

/** The most an offered text may take a draft to: past it nothing more is added, however it is offered. */
export const DRAFT_APP_MAX_CHARS = 4000;

/**
 * The draft as it reads with `offered` after what was already there. A text already there as a paragraph of its own is
 * not added again, wherever it stands, so two texts offered in turn leave one copy of each and a draft cannot be made
 * to grow by asking again.
 */
export function joinedDraft(existing: string | null | undefined, offered: string): string {
  const before = existing?.trimEnd() ?? "";
  if (!before) return offered;
  if (before.split(/\n{2,}/).some((paragraph) => paragraph.trim() === offered.trim())) return before;
  if (before.length >= DRAFT_APP_MAX_CHARS) return before;
  return `${before}\n\n${offered}`;
}

/** Puts `text` in the chat's composer draft and tells an open composer for the chat. */
export function offerChatDraft(sessionKey: string, text: string, target: Window = window): void {
  writeComposerDraft(sessionKey, joinedDraft(readComposerDraft(sessionKey), text));
  target.dispatchEvent(new CustomEvent<ChatDraftOffered>(CHAT_DRAFT_OFFERED_EVENT, { detail: { sessionKey, text } }));
}

/**
 * Keeps a message that wasn't sent as its chat's draft, for a chat whose box has closed meanwhile. It is offered, so a
 * box opened for the chat since then takes it too; after a draft past the most an offer adds to, it is still kept.
 */
export function keepMessageAsDraft(sessionKey: string, text: string): void {
  const before = readComposerDraft(sessionKey);
  if (before && before.length >= DRAFT_APP_MAX_CHARS) writeComposerDraft(sessionKey, `${before}\n\n${text}`);
  else offerChatDraft(sessionKey, text);
}
