/**
 * What was typed into a card, kept from its press until the card is answered or closed. The press ends the card's draft
 * (host/draft.ts), and an answer can still be refused, or its turn dropped, after the mount that sent it has gone to a
 * tab or back: the card is then open again, and its next mount reads this. Kept beside the draft in this tab's
 * sessionStorage and as the draft was written, so it holds a card's declared fields and never a secret. This file is in
 * the chat page's eager graph, and the draft store, which writes it, in the card chunk.
 */
import { KEPT_PREFIX, onForgetAllTyping, typingChanged } from "./kept-typing";

const PREFIX = KEPT_PREFIX.sent;

/** In-memory fallback used only when `sessionStorage` is unavailable or throws, as the draft's is. */
const memoryFallback = new Map<string, string>();
onForgetAllTyping(() => memoryFallback.clear());

const keyOf = (uiId: string, revision: number | string) => `${PREFIX}${uiId}:${revision}`;

export function keepSentDraft(uiId: string, revision: string, draft: string): void {
  try {
    window.sessionStorage.setItem(keyOf(uiId, revision), draft);
  } catch {
    memoryFallback.set(keyOf(uiId, revision), draft);
  }
}

export function readSentDraft(uiId: string, revision: number): string | null {
  const key = keyOf(uiId, revision);
  try {
    return window.sessionStorage.getItem(key) ?? memoryFallback.get(key) ?? null;
  } catch {
    return memoryFallback.get(key) ?? null;
  }
}

/** Forgets what was sent for the card, whatever its revision, or every one but `keep`'s. */
export function dropSentDrafts(uiId: string, keep?: number): void {
  const goes = (key: string) => key.startsWith(`${PREFIX}${uiId}:`) && (keep === undefined || key !== keyOf(uiId, keep));
  for (const key of [...memoryFallback.keys()]) if (goes(key)) memoryFallback.delete(key);
  try {
    for (const key of Object.keys(window.sessionStorage)) if (goes(key)) window.sessionStorage.removeItem(key);
  } catch {
    // Blocked: nothing was written there either.
  }
  typingChanged(uiId);
}
