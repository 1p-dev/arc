import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import type { PanelsApi } from "@/components/panels/usePanels";
import { usePresentation } from "@/contexts/PresentationContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { readItemTabsSeen, writeItemTabsSeen } from "@/lib/chat-panels-memory";
import { ITEM_WINDOW_FEATURES, itemWindowHref } from "@/lib/item-window-routes";
import { requestChatReveal, requestPanelsReveal } from "@/lib/panels-reveal";
import { isSidekickPresentation } from "@/lib/presentation";
import { chatItemKey, chatItemOfTab, type ChatItemPlace, type ChatItemTab } from "./chat-item";
import { ChatItemsContext, type ChatItemPlaces } from "./chat-items-context";
import { expectFocusAfterMove, forgetFocusAfterMove } from "./focus-after-move";
import { itemWindowsWork } from "./item-windows";
import { openItemTab } from "./open-item-tab";
import { useItemWindows } from "./useItemWindows";

const NO_TABS: readonly ChatItemTab[] = [];

/** The tabs that hold an item, as this browser keeps them: what they show and nothing else of the tab. */
function itemTabsOf(tabs: PanelsApi["state"]["tabs"]): ChatItemTab[] {
  return tabs.filter((tab) => chatItemOfTab(tab) !== null).map(({ id, kind, title, source }) => ({ id, kind, title, source }));
}

/** A phone on its side is wide enough for the computer's layout, and still has no windows to open. */
const PHONE_ON_ITS_SIDE = "(pointer: coarse) and (max-height: 500px)";

/** Whether this page can open a window that it then knows of: not on a phone, nor in Sidekick, whose windows are its own. */
function useOpensWindows(): boolean {
  const isMobile = useIsMobile();
  const presentation = usePresentation();
  return !isMobile && !isSidekickPresentation(presentation) && itemWindowsWork() && !window.matchMedia?.(PHONE_ON_ITS_SIDE)?.matches;
}

/**
 * Tells the chat page's items where each of them is shown (`chat-items-context.ts`), from the chat's own tabs and from
 * the windows open in this browser. Nothing about an item is stored: a tab closed by its cross, or on another device,
 * and a window that has gone put the item back in the chat by themselves.
 *
 * Until the runtime has answered, what this browser last saw decides, as it does for the chat's width, so an item in a
 * tab is a line from the first paint and never the whole item that then shrinks.
 */
export function ChatItemsProvider({
  sessionKey,
  panels,
  showsTabs,
  readOnly,
  children,
}: {
  sessionKey: string | undefined;
  panels: PanelsApi;
  /** The page draws the chat's tabs. Where it does not, an item in one must stay readable in the chat. */
  showsTabs: boolean;
  /** Nothing can be moved in a chat that is only read. */
  readOnly: boolean;
  children: ReactNode;
}) {
  const [seen, setSeen] = useState(() => ({ sessionKey, tabs: readItemTabsSeen(sessionKey) }));
  if (seen.sessionKey !== sessionKey) setSeen({ sessionKey, tabs: readItemTabsSeen(sessionKey) });
  const { state, loaded, open, focus, close } = panels;
  const known = useMemo(() => itemTabsOf(state.tabs), [state.tabs]);
  useEffect(() => {
    if (loaded) writeItemTabsSeen(sessionKey, known);
  }, [sessionKey, loaded, known]);

  const shown = !showsTabs ? NO_TABS : loaded ? known : seen.tabs;
  const tabs = useMemo(() => {
    const byItem = new Map<string, ChatItemTab>();
    for (const tab of shown) {
      const item = chatItemOfTab(tab);
      if (item) byItem.set(chatItemKey(item), tab);
    }
    return byItem;
  }, [shown]);

  const { windows, opened, bringBack: closeWindow } = useItemWindows(sessionKey);
  const bringBack = useCallback(
    (key: string) => {
      expectFocusAfterMove(key);
      closeWindow(key);
    },
    [closeWindow],
  );
  const move = useCallback<ChatItemPlaces["move"]>(
    async (movable, to) => {
      if (!sessionKey) return;
      const { item } = movable;
      const key = chatItemKey(item);
      const tab = tabs.get(key);
      const from = movable.from ?? tab?.source.from ?? windows.get(key)?.from;
      const closeTab = () => {
        if (tab) close(tab.id);
      };
      if (to === "window") {
        if (windows.has(key)) return;
        // Not `noopener`: the window starts with a copy of this page's session storage, where a card's draft is.
        const at = window.open(itemWindowHref({ item, chat: sessionKey, from }), "_blank", ITEM_WINDOW_FEATURES);
        if (!at) {
          toast.error("Your browser blocked the window.");
          return;
        }
        expectFocusAfterMove(key);
        opened(from === undefined ? { key } : { key, from }, at);
        closeTab();
        return;
      }
      if (to === "panel" && !tab) {
        expectFocusAfterMove(key);
        if (!(await openItemTab({ open }, { ...movable, from }))) {
          forgetFocusAfterMove();
          return;
        }
        requestPanelsReveal(sessionKey);
      }
      if (windows.has(key)) bringBack(key);
      if (to === "chat" && tab) {
        expectFocusAfterMove(key);
        closeTab();
        requestChatReveal(sessionKey);
      }
    },
    [sessionKey, tabs, windows, opened, bringBack, open, close],
  );

  const opensWindows = useOpensWindows();
  const value = useMemo<ChatItemPlaces | null>(() => {
    if (!sessionKey) return null;
    const offered: ChatItemPlace[] = readOnly ? [] : !showsTabs ? ["chat"] : opensWindows ? ["chat", "panel", "window"] : ["chat", "panel"];
    return { sessionKey, tabs, windows, offered, move, bringBack, focusTab: focus };
  }, [sessionKey, readOnly, showsTabs, opensWindows, tabs, windows, move, bringBack, focus]);
  return <ChatItemsContext.Provider value={value}>{children}</ChatItemsContext.Provider>;
}
