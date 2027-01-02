import { onTypingChanged, readKeptTyping } from "@/components/ui-cards/chat/kept-typing";
import { onItemWindowMessage, sendItemWindowMessage } from "./item-windows";

/**
 * In a card's own window: passes what is typed into the card to the chat pages that have its line, on each change and
 * whenever such a page asks, so a window that is closed or crashes loses nothing. The way there needs none of this: the
 * window starts with a copy of the storage of the page that opened it.
 */
export function shareTyping({ chat, key, uiId }: { chat: string; key: string; uiId: string }): () => void {
  const send = (kept: Record<string, string>) => sendItemWindowMessage({ type: "typed", chat, key, kept });
  let last = JSON.stringify(readKeptTyping(uiId));
  const offChanges = onTypingChanged(uiId, () => {
    const kept = readKeptTyping(uiId);
    const now = JSON.stringify(kept);
    if (now === last) return;
    last = now;
    send(kept);
  });
  const offMessages = onItemWindowMessage(chat, (message) => {
    if (message.type !== "ask" || message.key !== key) return;
    const kept = readKeptTyping(uiId);
    // Nothing typed here says nothing about what the page has.
    if (Object.keys(kept).length > 0) send(kept);
  });
  return () => {
    offChanges();
    offMessages();
  };
}
