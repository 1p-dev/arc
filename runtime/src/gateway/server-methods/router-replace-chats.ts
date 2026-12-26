/**
 * The chats set to a router's accounts, as the confirm before its address is replaced says them. Pure and with no
 * imports, so the gateway's message and the agent tool's confirm share one wording.
 */

export type RouterReplaceChats = {
  /** Every chat somebody set to one of the router's accounts, helpers included. */
  total: number;
  /** How many of them another chat started. They are counted, not named. */
  helpers: number;
  /** The first few of the others, by title. */
  named: Array<{ sessionKey: string; title?: string }>;
  /** The chats could not all be read, so the count may be short. */
  incomplete?: true;
};

/** The most chats one confirm names; the count always covers all of them. */
export const ROUTER_REPLACE_CHATS_NAMED = 5;

/** How the web app names a chat with no title, so both confirms call it the same. */
const UNTITLED_CHAT = "New Chat";

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

/** The chats in a gateway answer, or undefined when it has none to say. */
export function parseRouterReplaceChats(raw: unknown): RouterReplaceChats | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const value = raw as Record<string, unknown>;
  const named: RouterReplaceChats["named"] = [];
  for (const chat of Array.isArray(value.named) ? value.named : []) {
    const { sessionKey, title } = (chat ?? {}) as { sessionKey?: unknown; title?: unknown };
    if (typeof sessionKey === "string" && sessionKey.trim()) {
      named.push({ sessionKey, ...(typeof title === "string" && title.trim() ? { title: title.trim() } : {}) });
    }
  }
  return {
    total: count(value.total),
    helpers: count(value.helpers),
    named: named.slice(0, ROUTER_REPLACE_CHATS_NAMED),
    ...(value.incomplete === true ? { incomplete: true as const } : {}),
  };
}

/** "3 chats are set to them now: “A”, “B” and 1 started by another chat.", or "" when there is nothing to say. */
export function routerReplaceChatsLine(chats: RouterReplaceChats | undefined): string {
  if (!chats) {
    return "";
  }
  const unread = chats.incomplete ? "Not all chats could be read, so there may be more." : "";
  if (chats.total === 0) {
    return unread;
  }
  const more = Math.max(0, chats.total - chats.helpers - chats.named.length);
  const parts = [
    ...chats.named.map((chat) => `“${chat.title ?? UNTITLED_CHAT}”`),
    ...(more > 0 ? [`${more} more`] : []),
    ...(chats.helpers > 0 ? [`${chats.helpers} started by another chat`] : []),
  ];
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts.join("");
  const line = `${chats.total === 1 ? "1 chat is" : `${chats.total} chats are`} set to them now: ${list}.`;
  return unread ? `${line} ${unread}` : line;
}
