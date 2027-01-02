import { createContext, useCallback, useContext, useMemo } from "react";
import type { PanelsApi } from "@/components/panels/usePanels";
import { chatItemKey, chatItemOfTab, todoListOfKey, type ChatItem, type ChatItemPlace, type ChatItemTab } from "./chat-item";
import type { ShownWindow } from "./item-windows";

/**
 * Where this chat's items are shown. Provided by the chat page (`ChatItemsProvider`) and by an item's own window
 * (`ItemWindowPlaces`): an item drawn in the Inbox, a side chat or any other place finds null here, stays where it is
 * and has no icon.
 */
export type ChatItemPlaces = {
  sessionKey: string;
  /** The chat's tabs that hold an item, by the item's key. Empty where the page shows no tabs. */
  tabs: ReadonlyMap<string, ChatItemTab>;
  /** The items in a window of their own in this browser, by the item's key. */
  windows: ReadonlyMap<string, ShownWindow>;
  /** The places the person may move an item to here. Fewer than two, and there is nothing to choose. */
  offered: readonly ChatItemPlace[];
  /** Moves an item to another of the places offered. A move that is refused leaves it where it was and says why. */
  move: (movable: MovableItem, to: ChatItemPlace) => Promise<void>;
  /** Closes the item's window: it is back where it was before. */
  bringBack: (key: string) => void;
  focusTab: PanelsApi["focus"];
  /**
   * In an item's own window: an answer in it has not been sent yet, or now has, or was refused in these words. The window
   * stays until then.
   */
  holdOpen?: (unsent: boolean, refused?: string) => void;
};

export const ChatItemsContext = createContext<ChatItemPlaces | null>(null);

export function useChatItemPlaces(): ChatItemPlaces | null {
  return useContext(ChatItemsContext);
}

/** Where the item is shown now. The one place that decides it: a window of it in this browser, else its tab, else the chat. */
export function useItemPlace(item: ChatItem): ChatItemPlace {
  const places = useChatItemPlaces();
  const key = chatItemKey(item);
  if (places?.windows.has(key)) return "window";
  return places?.tabs.has(key) ? "panel" : "chat";
}

/** The lists shown outside the transcript, each with the call its line stands at. The unnamed list is "". */
export function useMovedTodoLists(): ReadonlyMap<string, string | undefined> {
  const places = useChatItemPlaces();
  const tabs = places?.tabs;
  const windows = places?.windows;
  return useMemo(() => {
    const moved = new Map<string, string | undefined>();
    for (const tab of tabs?.values() ?? []) {
      const item = chatItemOfTab(tab);
      if (item?.kind === "todo") moved.set(item.list ?? "", tab.source.from);
    }
    for (const { key, from } of windows?.values() ?? []) {
      const list = todoListOfKey(key);
      if (list !== null) moved.set(list, from);
    }
    return moved;
  }, [tabs, windows]);
}

export type MovableItem = {
  item: ChatItem;
  title: string;
  /** A to-do list: the call it is drawn at, where the transcript keeps its line. */
  from?: string;
  /** The agent showed it in a tab: the chat has only its line, so it cannot be moved into the chat. */
  onlyLineInChat?: boolean;
};

/** The places this item may be moved to, the one it is in among them. */
export function useOfferedPlaces({ onlyLineInChat }: MovableItem): readonly ChatItemPlace[] {
  const offered = useChatItemPlaces()?.offered;
  return useMemo(
    () => (offered ?? []).filter((place) => !(onlyLineInChat && place === "chat")),
    [offered, onlyLineInChat],
  );
}

export function useMoveItem(movable: MovableItem): (to: ChatItemPlace) => Promise<void> {
  const move = useChatItemPlaces()?.move;
  const { item, title, from } = movable;
  const key = chatItemKey(item);
  return useCallback(
    async (to) => move?.({ item, title, from }, to),
    // `item` is told by its key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [move, key, title, from],
  );
}
