/**
 * Which desktop and drawer sidebar layout the person uses: the left icon ribbon beside the list (default), or
 * Compact Sidebar (a single-column sidebar with the menu above the chats and no left ribbon). Both share the
 * two-line chat list, search box and quick filters.
 *
 * Kept on the instance's ui.prefs (`sidebar.layout`, read by the runtime's `apps/sidebar-layout.ts`; a parity test
 * beside it pins the key and the two values), so it follows the person to every browser they sign in from. Mirrored
 * in this browser (`aa:sidebarLayout`) so the first paint uses the chosen layout with no flash.
 */

export const SIDEBAR_LAYOUTS = ["ribbon", "compact"] as const;
export type SidebarLayout = (typeof SIDEBAR_LAYOUTS)[number];

export const DEFAULT_SIDEBAR_LAYOUT: SidebarLayout = "ribbon";
export const SIDEBAR_LAYOUT_PREFS_KEY = "sidebar.layout";
export const SIDEBAR_LAYOUT_STORAGE_KEY = "aa:sidebarLayout";
/** A layout chosen in this browser that the instance has not taken yet (`useSidebarLayout`'s `sendSidebarLayout`). */
export const SIDEBAR_LAYOUT_UNSENT_KEY = "aa:sidebarLayoutUnsent";

/** A stored value as the layout it means: anything unknown is the default. */
export function readSidebarLayout(value: unknown): SidebarLayout {
  return typeof value === "string" && (SIDEBAR_LAYOUTS as readonly string[]).includes(value)
    ? (value as SidebarLayout)
    : DEFAULT_SIDEBAR_LAYOUT;
}

export function readSidebarLayoutMirror(): SidebarLayout | null {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_LAYOUT_STORAGE_KEY);
    return raw === null ? null : readSidebarLayout(raw);
  } catch {
    return null;
  }
}

export function writeSidebarLayoutMirror(layout: SidebarLayout): void {
  try {
    if (layout === DEFAULT_SIDEBAR_LAYOUT) window.localStorage.removeItem(SIDEBAR_LAYOUT_STORAGE_KEY);
    else window.localStorage.setItem(SIDEBAR_LAYOUT_STORAGE_KEY, layout);
  } catch {
    /* storage refused: the server copy still holds */
  }
}

export function readUnsentSidebarLayout(): SidebarLayout | null {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_LAYOUT_UNSENT_KEY);
    return raw === null ? null : readSidebarLayout(raw);
  } catch {
    return null;
  }
}

/** Marks `layout` as not yet taken by the instance, or, with null, as taken. */
export function writeUnsentSidebarLayout(layout: SidebarLayout | null): void {
  try {
    if (layout === null) window.localStorage.removeItem(SIDEBAR_LAYOUT_UNSENT_KEY);
    else window.localStorage.setItem(SIDEBAR_LAYOUT_UNSENT_KEY, layout);
  } catch {
    /* storage refused: a write that fails is then this tab's only */
  }
}

/**
 * The layout this tab shows: one value for the whole page, so the sidebar, the chat header clearance, the Inbox page
 * and the Appearance switch agree. It starts from this browser's mirror and takes the server's value when
 * `SidebarLayoutSync` reads it; a change goes into the mirror at once.
 */
let current: SidebarLayout =
  typeof window === "undefined" ? DEFAULT_SIDEBAR_LAYOUT : (readSidebarLayoutMirror() ?? DEFAULT_SIDEBAR_LAYOUT);
const listeners = new Set<() => void>();

export function getSidebarLayout(): SidebarLayout {
  return current;
}

export function subscribeSidebarLayout(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Shows `layout` in this tab: the mirror, and everything reading it. Writes nothing to the server. */
export function showSidebarLayout(layout: SidebarLayout): void {
  writeSidebarLayoutMirror(layout);
  if (layout === current) return;
  current = layout;
  for (const listener of listeners) listener();
}
