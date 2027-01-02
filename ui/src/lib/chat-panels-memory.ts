import type { PanelTab } from "@/components/panels/types";
import { sessionKeyFromChatPath } from "./chat-routes";

/**
 * What this browser remembers of each chat's tabs (private-repo/1p/plans/panels/), readable before the runtime
 * answers and before the chat is mounted: whether the chat had tabs when this browser last read them (ruling 30, a
 * chat paints once at its final width), which cards and to-do lists were in them, and whether the person collapsed them with the flap. ChatArtifactWorkspace
 * keeps both; the shell reads them too, so the sidebar already floats on the first paint of a chat that shows tabs.
 */

/** Whether a chat had tabs when this browser last read them, so it paints at its final width before the runtime answers. */
const PANELS_SEEN_PREFIX = "player-one:panels-seen:";

export function readTabsSeen(sessionKey: string | undefined): boolean {
  if (!sessionKey) return false;
  try {
    return window.localStorage.getItem(PANELS_SEEN_PREFIX + sessionKey) === "1";
  } catch {
    return false;
  }
}

export function writeTabsSeen(sessionKey: string | undefined, seen: boolean): void {
  if (!sessionKey) return;
  try {
    if (seen) window.localStorage.setItem(PANELS_SEEN_PREFIX + sessionKey, "1");
    else window.localStorage.removeItem(PANELS_SEEN_PREFIX + sessionKey);
  } catch {
    // Storage unavailable: the chat may narrow once its tabs arrive.
  }
}

/** The cards and to-do lists this browser last saw in a chat's tabs, so each is a line in the chat from the first paint. */
const ITEM_TABS_SEEN_PREFIX = "player-one:panels-items:";

type ItemTabSeen = Pick<PanelTab, "id" | "kind" | "title" | "source">;

function isItemTabSeen(value: unknown): value is ItemTabSeen {
  const tab = value as Partial<ItemTabSeen> | null;
  return (
    !!tab &&
    typeof tab === "object" &&
    typeof tab.id === "string" &&
    typeof tab.kind === "string" &&
    typeof tab.title === "string" &&
    !!tab.source &&
    typeof tab.source === "object"
  );
}

export function readItemTabsSeen(sessionKey: string | undefined): readonly ItemTabSeen[] {
  if (!sessionKey) return [];
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(ITEM_TABS_SEEN_PREFIX + sessionKey) ?? "[]");
    return Array.isArray(stored) ? stored.filter(isItemTabSeen) : [];
  } catch {
    return [];
  }
}

export function writeItemTabsSeen(sessionKey: string | undefined, tabs: readonly ItemTabSeen[]): void {
  if (!sessionKey) return;
  try {
    if (tabs.length > 0) window.localStorage.setItem(ITEM_TABS_SEEN_PREFIX + sessionKey, JSON.stringify(tabs));
    else window.localStorage.removeItem(ITEM_TABS_SEEN_PREFIX + sessionKey);
  } catch {
    // Storage unavailable: an item in a tab may show in the chat until the tabs arrive.
  }
}

/** Whether a chat's tab stack is collapsed by the flap, per chat in this browser. */
const PANELS_COLLAPSED_PREFIX = "player-one:panels-collapsed:";

export function readPanelsCollapsed(sessionKey: string | undefined): boolean {
  if (!sessionKey) return false;
  try {
    return window.localStorage.getItem(PANELS_COLLAPSED_PREFIX + sessionKey) === "1";
  } catch {
    return false;
  }
}

export function writePanelsCollapsed(sessionKey: string | undefined, collapsed: boolean): void {
  if (!sessionKey) return;
  try {
    if (collapsed) window.localStorage.setItem(PANELS_COLLAPSED_PREFIX + sessionKey, "1");
    else window.localStorage.removeItem(PANELS_COLLAPSED_PREFIX + sessionKey);
  } catch {
    // Storage unavailable: the collapse lasts the page.
  }
}

/**
 * Whether the chat at this path will show its tabs on a desktop as it first paints: it had tabs when this browser
 * last read them, and they are not collapsed. The same rule ChatArtifactWorkspace paints by before the runtime
 * answers, read from the path alone, so the shell knows before the chat is drawn (it waits for the agent list).
 */
export function chatShowsTabsAtFirstPaint(pathname: string): boolean {
  const sessionKey = sessionKeyFromChatPath(pathname) ?? undefined;
  return readTabsSeen(sessionKey) && !readPanelsCollapsed(sessionKey);
}
