import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { takeKeptTyping } from "@/components/ui-cards/chat/kept-typing";
import { rememberVaultAgain } from "@/components/ui-cards/chat/vault-again";
import { requestPanelsReveal } from "@/lib/panels-reveal";
import { cardOfKey } from "./chat-item";
import { itemWindowsWork, onItemWindowMessage, watchItemWindows, type ItemWindowWatch, type ShownWindow } from "./item-windows";

const NONE: ReadonlyMap<string, ShownWindow> = new Map();

/** This chat's items that are in a window of their own in this browser, by the item's key (`item-windows.ts`). */
export function useItemWindows(chat: string | undefined): Pick<ItemWindowWatch, "opened" | "bringBack"> & { windows: ReadonlyMap<string, ShownWindow> } {
  const [known, setKnown] = useState({ chat, windows: NONE });
  const watch = useRef<ItemWindowWatch | null>(null);
  useEffect(() => {
    if (!chat || !itemWindowsWork()) return;
    const watching = watchItemWindows(
      chat,
      (windows) => setKnown((now) => (now.chat === chat && now.windows.size === 0 && windows.size === 0 ? now : { chat, windows })),
      (key, kept) => {
        const uiId = cardOfKey(key);
        if (uiId) takeKeptTyping(uiId, kept);
      },
    );
    watch.current = watching;
    // A window put its item in a tab: the tabs come forward here, as they do for a move made on this page.
    const offMessages = onItemWindowMessage(chat, (message) => {
      if (message.type === "beside") requestPanelsReveal(chat);
      if (message.type === "refused") {
        if (typeof message.words === "string") toast.error(message.words);
        const uiId = cardOfKey(message.key);
        const again = message.vaultAgain;
        if (uiId && again && Number.isInteger(again.round) && Number.isInteger(again.revision) && Array.isArray(again.names)) {
          const names = again.names.filter((name): name is string => typeof name === "string" && name.length > 0);
          if (names.length > 0) rememberVaultAgain(uiId, again.round, again.revision, names);
        }
      }
    });
    return () => {
      watch.current = null;
      watching.stop();
      offMessages();
    };
  }, [chat]);
  const opened = useCallback<ItemWindowWatch["opened"]>((shown, at) => watch.current?.opened(shown, at), []);
  const bringBack = useCallback<ItemWindowWatch["bringBack"]>((key) => watch.current?.bringBack(key), []);
  return { windows: known.chat === chat ? known.windows : NONE, opened, bringBack };
}
