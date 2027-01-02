import { NEW_CHAT_TITLE } from "@/components/session-helpers";
import { ADMIN_NAV, MAIN_NAV, activeNavNode } from "@/components/nav/nav-tree";
import { isSidekickViewPath, parseChatRoute } from "@/lib/chat-routes";
import { isItemWindowPath } from "@/lib/item-window-routes";

/**
 * The browser tab's title (operator, 2026-10-28). A chat leads with the
 * conversation, because that is what tells one chat tab from another:
 * `Conversation | Instance`. Every other page leads with the installation,
 * because "Dashboard" is the same word on every installation the operator has
 * open: `Instance | Page`.
 */
export const DOCUMENT_TITLE_SEPARATOR = " | ";

/** Pages that are real destinations but have no menu row to name them. */
const UNLISTED_PAGE_LABELS: Readonly<Record<string, string>> = {
  "/search": "Search",
  "/trash": "Trash",
  "/activity": "Activity",
  "/new-chat": "New chat",
};

const NAV_TREE = [...MAIN_NAV, ...ADMIN_NAV];

export interface DocumentTitleInput {
  /** The installation's name from Branding (`siteName`). */
  instanceName: string;
  pathname: string;
  /** The open chat's display title, or null while its row has not loaded. */
  chatTitle: string | null;
}

/**
 * The title for `pathname`, or null where the page sets its own: the Sidekick
 * viewer window names the file it shows, because its title bar is the only
 * chrome it has, and so does the window of a card or a to-do list.
 */
export function documentTitle({ instanceName, pathname, chatTitle }: DocumentTitleInput): string | null {
  if (isSidekickViewPath(pathname) || isItemWindowPath(pathname)) return null;
  const chat = parseChatRoute(pathname);
  if (chat.kind === "newChat") return chatFirst(NEW_CHAT_TITLE, instanceName);
  // Until the chat's row arrives the tab shows the installation alone, rather
  // than flashing "New Chat" over a chat that has a name.
  if (chat.kind === "session") return chatTitle ? chatFirst(chatTitle, instanceName) : instanceName;
  const label = activeNavNode(NAV_TREE, pathname)?.label ?? unlistedPageLabel(pathname);
  return label ? `${instanceName}${DOCUMENT_TITLE_SEPARATOR}${label}` : instanceName;
}

function chatFirst(chatTitle: string, instanceName: string): string {
  return `${chatTitle}${DOCUMENT_TITLE_SEPARATOR}${instanceName}`;
}

function unlistedPageLabel(pathname: string): string | null {
  const route = Object.keys(UNLISTED_PAGE_LABELS).find((path) => pathname === path || pathname.startsWith(path + "/"));
  return route ? UNLISTED_PAGE_LABELS[route] : null;
}
