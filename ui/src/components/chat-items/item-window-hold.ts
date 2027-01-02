import { isConfigured } from "@/gateway/settings";
import { readItemWindowAddress, type ItemWindowAddress } from "@/lib/item-window-routes";
import { chatItemKey } from "./chat-item";
import { holdItemWindow, itemWindowsWork, onItemWindowMessage } from "./item-windows";

/**
 * An item's window's hold on its item. It is taken as the page starts (main.tsx), long before the page draws: that waits
 * for the sign-in and the connection, and a chat page gives a window that reloads one second before the item is back in
 * the chat.
 */
export type ItemWindowHold = {
  /** False when another window has the item. */
  mine: Promise<boolean>;
  /** Told once the chat has taken the item back, also when it did so before anyone listened. */
  onComeBack: (listener: () => void) => void;
  release: () => void;
};

const nameOf = ({ item, chat, from }: ItemWindowAddress) => JSON.stringify([chat, chatItemKey(item), from]);

function takeHold({ item, chat, from }: ItemWindowAddress): ItemWindowHold {
  const key = chatItemKey(item);
  const until = new AbortController();
  let called = false;
  let listener: (() => void) | null = null;
  const offMessages = onItemWindowMessage(chat, (message) => {
    if (message.type !== "come-back" || message.key !== key) return;
    called = true;
    listener?.();
  });
  return {
    mine: holdItemWindow({ chat, key, from }, until.signal),
    onComeBack: (next) => {
      listener = next;
      if (called) next();
    },
    release: () => {
      listener = null;
      offMessages();
      until.abort();
    },
  };
}

let early: { name: string; hold: ItemWindowHold } | null = null;

/** As the page starts: takes the hold when the address is an item's window, and someone is signed in to see it. */
export function holdItemWindowEarly({ pathname, search }: Pick<Location, "pathname" | "search">): void {
  const at = itemWindowsWork() && isConfigured() ? readItemWindowAddress(pathname, search) : null;
  if (at) early = { name: nameOf(at), hold: takeHold(at) };
}

/** The hold for the window's page: the one taken as the page started, or a new one. */
export function claimItemWindowHold(at: ItemWindowAddress): ItemWindowHold {
  const taken = early;
  early = null;
  if (taken?.name === nameOf(at)) return taken.hold;
  taken?.hold.release();
  return takeHold(at);
}
