import type { ChatItem } from "@/components/chat-items/chat-item";

/**
 * The address of a window that shows one item of a chat, a card or a to-do list, and nothing else of Arc:
 * `/items/window/card/<uiId>?chat=<chat>` and `/items/window/todo?chat=<chat>&list=<name>`. It carries identifiers
 * alone, never what the item holds: the window is a page of Arc, which signs in and reads the item itself.
 */
const PREFIX = "/items/window";

/** Its own window, not a tab, about as wide as a reply; the person may resize it. */
export const ITEM_WINDOW_FEATURES = "popup,width=560,height=640";

export type ItemWindowAddress = {
  item: ChatItem;
  chat: string;
  /** A to-do list: the call it was moved from, where the transcript keeps its line. */
  from?: string;
};

export function isItemWindowPath(pathname: string): boolean {
  return pathname === PREFIX || pathname.startsWith(`${PREFIX}/`);
}

export function itemWindowHref({ item, chat, from }: ItemWindowAddress): string {
  const query = new URLSearchParams({ chat });
  if (item.kind === "card") return `${PREFIX}/card/${encodeURIComponent(item.uiId)}?${query}`;
  if (item.list !== undefined) query.set("list", item.list);
  if (from !== undefined) query.set("from", from);
  return `${PREFIX}/todo?${query}`;
}

/** As the runtime takes the id of the call a list was moved from (`todo-source.ts`): one bounded, plain line. */
const isCallId = (value: string | null): value is string => value !== null && value.trim() !== "" && value.length <= 200 && !/\p{Cc}/u.test(value);

/** What the address names, or null when it names no item of an agent's chat. */
export function readItemWindowAddress(pathname: string, search: string): ItemWindowAddress | null {
  const query = new URLSearchParams(search);
  const chat = query.get("chat");
  if (!chat || !/^agent:[^:]/.test(chat) || !isItemWindowPath(pathname)) return null;
  const [kind, id, ...rest] = pathname.slice(PREFIX.length + 1).replace(/\/$/, "").split("/");
  if (rest.length > 0) return null;
  if (kind === "card") {
    const uiId = decoded(id);
    return uiId?.startsWith("ui_") ? { item: { kind: "card", uiId }, chat } : null;
  }
  if (kind !== "todo" || id !== undefined) return null;
  const list = query.get("list");
  const from = query.get("from");
  return { item: list ? { kind: "todo", list } : { kind: "todo" }, chat, ...(isCallId(from) ? { from } : {}) };
}

function decoded(part: string | undefined): string | null {
  try {
    return part ? decodeURIComponent(part) : null;
  } catch {
    return null;
  }
}
