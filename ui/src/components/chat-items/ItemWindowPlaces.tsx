import { useMemo, type ReactNode } from "react";
import { usePanels } from "@/components/panels/usePanels";
import type { ItemWindowAddress } from "@/lib/item-window-routes";
import { chatItemKey } from "./chat-item";
import { ChatItemsContext, type ChatItemPlaces } from "./chat-items-context";
import { openItemTab } from "./open-item-tab";

const NO_TABS: ChatItemPlaces["tabs"] = new Map();
const nothing = () => undefined;

/** The places of the one item in a window of its own: it is here, and moving it closes the window. */
export function ItemWindowPlaces({
  at,
  leave,
  holdOpen,
  children,
}: {
  at: ItemWindowAddress;
  leave: (to: "chat" | "panel") => void;
  holdOpen: NonNullable<ChatItemPlaces["holdOpen"]>;
  children: ReactNode;
}) {
  const { item, chat, from } = at;
  const { open } = usePanels(chat);
  const value = useMemo<ChatItemPlaces>(() => {
    const key = chatItemKey(item);
    return {
      sessionKey: chat,
      tabs: NO_TABS,
      windows: new Map([[key, { key, from }]]),
      offered: ["chat", "panel", "window"],
      move: async (movable, to) => {
        if (to === "chat") leave("chat");
        // The window stays until the tab is there: a refusal leaves the item where it is.
        if (to === "panel" && (await openItemTab({ open }, { ...movable, from }))) leave("panel");
      },
      bringBack: nothing,
      focusTab: nothing,
      holdOpen,
    };
  }, [item, chat, from, open, leave, holdOpen]);
  return <ChatItemsContext.Provider value={value}>{children}</ChatItemsContext.Provider>;
}
