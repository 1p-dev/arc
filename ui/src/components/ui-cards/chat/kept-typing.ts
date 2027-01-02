/**
 * What this tab keeps of a person's typing in a card, whoever wrote it there: the draft (host/draft.ts), what was sent and
 * not yet answered (sent-draft.ts), the files taken off a list (host/removed-files.ts), and the binding names of vault
 * fields a refused press or capture must ask for again (vault-again.ts). All of it is in this tab's sessionStorage, by
 * the card's id and its revision or round, and none of it ever holds a secret value or ticket.
 *
 * A card in a window of its own is typed into there, and that window's storage is its own. So the window follows the
 * changes here and passes them on, and the chat page takes them (chat-items/typing-in-window.ts). This file is in the chat
 * page's eager graph; the stores that write are in the card chunk.
 */
export const KEPT_PREFIX = { draft: "uc-draft:", sent: "uc-sent:", files: "uc-files:", vaultAgain: "uc-vault-again:" } as const;

/** The stored entries of one card, as they are stored. */
export type KeptTyping = Record<string, string>;

const listeners = new Map<string, Set<() => void>>();

/** Told by a store after each change to what it keeps of the card. */
export function typingChanged(uiId: string): void {
  for (const listener of [...(listeners.get(uiId) ?? [])]) listener();
}

export function onTypingChanged(uiId: string, listener: () => void): () => void {
  const own = listeners.get(uiId) ?? new Set();
  listeners.set(uiId, own);
  own.add(listener);
  return () => {
    own.delete(listener);
    if (own.size === 0 && listeners.get(uiId) === own) listeners.delete(uiId);
  };
}

const forgetters = new Set<() => void>();

/** A store keeps the typing in memory too, where this tab's storage is blocked: told when all of it is to go. */
export function onForgetAllTyping(forget: () => void): void {
  forgetters.add(forget);
}

const takers = new Set<(uiId: string) => void>();

/** Told after another page's entries replace this card's entries in sessionStorage, so live subscribers re-read. */
export function onTypingTaken(listener: (uiId: string) => void): () => void {
  takers.add(listener);
  return () => takers.delete(listener);
}

/** Forgets the typing in every card, in this tab. */
export function forgetAllTyping(): void {
  try {
    for (const key of Object.keys(window.sessionStorage)) {
      if (Object.values(KEPT_PREFIX).some((prefix) => key.startsWith(prefix))) window.sessionStorage.removeItem(key);
    }
  } catch {
    // Blocked: nothing was written there either.
  }
  for (const forget of forgetters) forget();
}

/** Whether the key is one of this card's: a prefix above, the card's id and a number. */
function isKeptKey(uiId: string, key: string): boolean {
  return Object.values(KEPT_PREFIX).some((prefix) => key.startsWith(`${prefix}${uiId}:`) && /^\d+$/.test(key.slice(prefix.length + uiId.length + 1)));
}

export function readKeptTyping(uiId: string): KeptTyping {
  const kept: KeptTyping = {};
  try {
    for (const key of Object.keys(window.sessionStorage).sort()) if (isKeptKey(uiId, key)) kept[key] = window.sessionStorage.getItem(key) ?? "";
  } catch {
    // Storage unavailable: the typing stays on the open page alone.
  }
  return kept;
}

/** Puts what another page of this browser keeps of the card in place of what is kept here. */
export function takeKeptTyping(uiId: string, from: unknown): void {
  if (!from || typeof from !== "object" || Array.isArray(from)) return;
  const taken = Object.entries(from).filter((entry): entry is [string, string] => isKeptKey(uiId, entry[0]) && typeof entry[1] === "string");
  try {
    for (const key of Object.keys(readKeptTyping(uiId))) window.sessionStorage.removeItem(key);
    for (const [key, value] of taken) window.sessionStorage.setItem(key, value);
  } catch {
    // Storage unavailable or full: the card comes back as the runtime has it.
  }
  for (const listener of [...takers]) listener(uiId);
}
