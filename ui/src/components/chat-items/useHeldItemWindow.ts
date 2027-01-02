import { useCallback, useEffect, useRef, useState } from "react";
import { readStoredVaultAgain } from "@/components/ui-cards/chat/vault-again";
import { chatItemKey } from "./chat-item";
import { claimItemWindowHold, type ItemWindowHold } from "./item-window-hold";
import { itemWindowsWork, sendItemWindowMessage } from "./item-windows";
import type { ItemWindowAddress } from "@/lib/item-window-routes";

/**
 * `here`: this window shows the item. `elsewhere`: another one does. `left`: the item has gone to the chat or to a tab.
 * `gone`: there is nothing to show, and the window holds nothing.
 */
export type HeldItemWindow = "opening" | "here" | "elsewhere" | "left" | "gone";

function askFirst(event: BeforeUnloadEvent): void {
  event.preventDefault();
  event.returnValue = "";
}

/**
 * This window's hold on its item, for as long as it shows it, and the way out of it: `leave` closes the window. While an
 * answer in it is unsent (`holdOpen`) the window waits with closing, and the browser asks a person who closes it.
 */
export function useHeldItemWindow({ item, chat, from }: ItemWindowAddress): {
  held: HeldItemWindow;
  leave: (to: "chat" | "panel") => void;
  letGo: () => void;
  holdOpen: (unsent: boolean, refused?: string) => void;
} {
  const key = chatItemKey(item);
  const cardUiId = item.kind === "card" ? item.uiId : null;
  const [held, setHeld] = useState<HeldItemWindow>(() => (itemWindowsWork() ? "opening" : "here"));
  const hold = useRef<ItemWindowHold | null>(null);

  const unsent = useRef(false);
  const closing = useRef(false);

  const close = useCallback(() => {
    closing.current = unsent.current;
    if (closing.current) return;
    hold.current?.release();
    // Seen only where the browser won't let the page close a window that the person opened by its address.
    setHeld("left");
    window.close();
  }, []);

  const holdOpen = useCallback(
    (now: boolean, refused?: string) => {
      if (now === unsent.current) return;
      unsent.current = now;
      if (now) window.addEventListener("beforeunload", askFirst);
      else window.removeEventListener("beforeunload", askFirst);
      if (now || !closing.current) return;
      // The window goes, and with it the card that says why. Pass only refused vault field names (never values) so the
      // card already mounted back in the chat still requires them even though `typed` messages stopped on come-back.
      if (refused) {
        const again = cardUiId ? readStoredVaultAgain(cardUiId) : null;
        sendItemWindowMessage({
          type: "refused",
          chat,
          key,
          words: refused,
          ...(again ? { vaultAgain: { round: again.round, revision: again.revision, names: [...again.names] } } : {}),
        });
      }
      close();
    },
    [chat, key, cardUiId, close],
  );
  useEffect(() => () => window.removeEventListener("beforeunload", askFirst), []);

  useEffect(() => {
    if (!itemWindowsWork()) return;
    let left = false;
    const claimed = claimItemWindowHold({ item, chat, from });
    hold.current = claimed;
    void claimed.mine.then((mine) => {
      if (!left) setHeld(mine ? "here" : "elsewhere");
    });
    claimed.onComeBack(() => {
      left = !unsent.current;
      close();
    });
    return () => {
      left = true;
      claimed.release();
    };
    // `item` is told by its key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat, key, from, close]);

  const leave = useCallback(
    (to: "chat" | "panel") => {
      sendItemWindowMessage({ type: to === "chat" ? "come-back" : "beside", chat, key });
      close();
    },
    [chat, key, close],
  );
  /** The address names nothing this window may show: the chat must not go on saying that it is here. */
  const letGo = useCallback(() => {
    hold.current?.release();
    setHeld("gone");
    sendItemWindowMessage({ type: "come-back", chat, key });
  }, [chat, key]);
  return { held, leave, letGo, holdOpen };
}
