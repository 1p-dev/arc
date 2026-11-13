/**
 * The size of the chat's text, the operator's one choice for every chat (Frank, 2026-11-13: "a font-size setting for
 * the chat, it should be for all chats - it allows the user to make a small, default, large"). It sizes what is read
 * and written in a thread (the messages, the text typed in the chat input, the spoken lines quoted on a call) and
 * nothing around them: the controls beside the input, the input's own frame and buttons, and the cards keep their
 * sizes. Chat settings › All chats › Display sets it.
 *
 * Stored in the instance's ui.prefs (`chat.textSize`, the operator's own machine, as the status corner's widgets and
 * the chat folders are), so it follows the operator to every browser they sign in from, Default included as a choice
 * of its own. Mirrored in this browser (`aa:chatTextSize`) so the first paint is already the right size, and a choice
 * the instance has not yet taken is kept as unsent (`aa:chatTextSizeUnsent`) and sent when it is back, so a choice
 * made offline is not lost to the instance's older one. The document root carries it as `data-chat-text` (absent for
 * the default), which the rules in index.css read (`[data-chat-text]`).
 */

export const CHAT_TEXT_SIZES = ["small", "default", "large"] as const;
export type ChatTextSize = (typeof CHAT_TEXT_SIZES)[number];

export const DEFAULT_CHAT_TEXT_SIZE: ChatTextSize = "default";
export const CHAT_TEXT_SIZE_PREFS_KEY = "chat.textSize";
export const CHAT_TEXT_SIZE_STORAGE_KEY = "aa:chatTextSize";
/** A size chosen in this browser that the instance has not taken yet (`useChatTextSize`'s `sendChatTextSize`). */
export const CHAT_TEXT_SIZE_UNSENT_KEY = "aa:chatTextSizeUnsent";
/** The document root's attribute the size's rules read. */
export const CHAT_TEXT_SIZE_ATTRIBUTE = "data-chat-text";

/** The words for each size, in the order the choice shows them. */
export const CHAT_TEXT_SIZE_LABEL: Record<ChatTextSize, string> = {
  small: "Small",
  default: "Default",
  large: "Large",
};

/** A stored value as the size it means: anything unknown is the default. */
export function readChatTextSize(value: unknown): ChatTextSize {
  return typeof value === "string" && (CHAT_TEXT_SIZES as readonly string[]).includes(value)
    ? (value as ChatTextSize)
    : DEFAULT_CHAT_TEXT_SIZE;
}

export function readChatTextSizeMirror(): ChatTextSize | null {
  try {
    const raw = window.localStorage.getItem(CHAT_TEXT_SIZE_STORAGE_KEY);
    return raw === null ? null : readChatTextSize(raw);
  } catch {
    return null;
  }
}

export function writeChatTextSizeMirror(size: ChatTextSize): void {
  try {
    if (size === DEFAULT_CHAT_TEXT_SIZE) window.localStorage.removeItem(CHAT_TEXT_SIZE_STORAGE_KEY);
    else window.localStorage.setItem(CHAT_TEXT_SIZE_STORAGE_KEY, size);
  } catch {
    /* storage refused: the server copy still holds */
  }
}

export function readUnsentChatTextSize(): ChatTextSize | null {
  try {
    const raw = window.localStorage.getItem(CHAT_TEXT_SIZE_UNSENT_KEY);
    return raw === null ? null : readChatTextSize(raw);
  } catch {
    return null;
  }
}

/** Marks `size` as not yet taken by the instance, or, with null, as taken. */
export function writeUnsentChatTextSize(size: ChatTextSize | null): void {
  try {
    if (size === null) window.localStorage.removeItem(CHAT_TEXT_SIZE_UNSENT_KEY);
    else window.localStorage.setItem(CHAT_TEXT_SIZE_UNSENT_KEY, size);
  } catch {
    /* storage refused: a write that fails is then this tab's only */
  }
}

/** Puts the size on the document root, where the stylesheet reads it; the default takes the attribute away. */
export function applyChatTextSize(size: ChatTextSize, root: HTMLElement = document.documentElement): void {
  if (size === DEFAULT_CHAT_TEXT_SIZE) root.removeAttribute(CHAT_TEXT_SIZE_ATTRIBUTE);
  else root.setAttribute(CHAT_TEXT_SIZE_ATTRIBUTE, size);
}

/**
 * The size this tab shows: one value for the whole page, so the root, the choice in the modal and anything else that
 * reads it agree. It starts from this browser's mirror (the first paint) and takes the server's value when
 * `ChatTextSizeSync` reads it; a change goes on the root and into the mirror at once.
 */
let current: ChatTextSize = typeof window === "undefined" ? DEFAULT_CHAT_TEXT_SIZE : (readChatTextSizeMirror() ?? DEFAULT_CHAT_TEXT_SIZE);
const listeners = new Set<() => void>();

export function getChatTextSize(): ChatTextSize {
  return current;
}

export function subscribeChatTextSize(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Shows `size` in this tab: the root, the mirror, and everything reading it. Writes nothing to the server. */
export function showChatTextSize(size: ChatTextSize): void {
  if (typeof document !== "undefined") applyChatTextSize(size);
  writeChatTextSizeMirror(size);
  if (size === current) return;
  current = size;
  for (const listener of listeners) listener();
}

/** The first paint: the size this browser last saw, before the server answers. */
export function applyChatTextSizeMirror(): void {
  if (typeof document === "undefined") return;
  applyChatTextSize(current);
}
