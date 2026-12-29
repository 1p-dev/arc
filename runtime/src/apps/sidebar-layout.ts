/**
 * Which sidebar layout the operator uses: the left icon ribbon beside the list (default), or Compact Sidebar
 * (a single-column sidebar without the left ribbon). Kept in `ui.prefs` under `sidebar.layout` so it follows
 * the operator to every browser, and read by the `apps` tool so agents know when the ribbon is hidden.
 *
 * The web UI holds the same key and values (`ui/src/lib/sidebar-layout.ts`); the parity test beside this file
 * fails if either drifts.
 */

import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { readUiPrefs } from "../ui-prefs/store.js";

export const SIDEBAR_LAYOUTS = ["ribbon", "compact"] as const;
export type SidebarLayout = (typeof SIDEBAR_LAYOUTS)[number];

/** The left ribbon is the default, and what a missing or unreadable value means. */
export const DEFAULT_SIDEBAR_LAYOUT: SidebarLayout = "ribbon";
export const SIDEBAR_LAYOUT_PREFS_KEY = "sidebar.layout";

export function readSidebarLayoutValue(value: unknown): SidebarLayout {
  return typeof value === "string" && (SIDEBAR_LAYOUTS as readonly string[]).includes(value)
    ? (value as SidebarLayout)
    : DEFAULT_SIDEBAR_LAYOUT;
}

export function readSidebarLayout(db: DatabaseSync = getPlayerOneDb()): SidebarLayout {
  return readSidebarLayoutValue(readUiPrefs(db)[SIDEBAR_LAYOUT_PREFS_KEY]);
}
