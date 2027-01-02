import { APP_PLACE_LABEL } from "@/components/apps/app-place-moves";
import type { PanelTab } from "@/components/panels/types";

/**
 * A thing in a chat that can be shown somewhere else: its line in the transcript, its tab and its menu all know it by
 * this. Always inside its own chat. A further kind of thing is a further member here.
 */
export type ChatItem = { kind: "card"; uiId: string } | { kind: "todo"; list?: string };

/** Where an item is shown. It is in one place at a time. */
export type ChatItemPlace = "chat" | "panel" | "window";

export const CHAT_ITEM_PLACE_LABEL: Record<ChatItemPlace, string> = {
  chat: "In the chat",
  panel: APP_PLACE_LABEL.panel,
  window: APP_PLACE_LABEL.window,
};

/** What a tab says about the item it holds: enough to know the item is there before the runtime has answered. */
export type ChatItemTab = Pick<PanelTab, "id" | "kind" | "title" | "source">;

export function chatItemKey(item: ChatItem): string {
  return item.kind === "card" ? `card:${item.uiId}` : `todo:${item.list ?? ""}`;
}

/** The list a key stands for ("" is the unnamed one), or null for the key of something else. */
export function todoListOfKey(key: string): string | null {
  return key.startsWith("todo:") ? key.slice("todo:".length) : null;
}

/** The card a key stands for, or null for the key of something else. */
export function cardOfKey(key: string): string | null {
  return key.startsWith("card:") ? key.slice("card:".length) : null;
}

/** The item a tab holds, or null for a tab that shows something else. */
export function chatItemOfTab(tab: ChatItemTab): ChatItem | null {
  if (tab.kind === "card" && tab.source.uiId) return { kind: "card", uiId: tab.source.uiId };
  if (tab.kind === "todo") return tab.source.list === undefined ? { kind: "todo" } : { kind: "todo", list: tab.source.list };
  return null;
}

/** A to-do list's title: its name, or the word the chat's unnamed list goes by. */
export function todoListTitle(list: string | undefined): string {
  return list ?? "To-do";
}
