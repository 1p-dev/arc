/**
 * How an app opens in the side panel, by the person's choice (A-1123-01; Frank, 25 Nov 2026, 13:08: "i'd like the
 * whole live app to open as a sidepanel itself, rather than individually on tabs, both ways - can we make this system
 * flexible, so people can decide with their agents"): the whole app, or one of its tabs on its own. Per app, in
 * ui.prefs under `apps.panelView`, beside the placements, so it follows the operator to every browser and the backup
 * carries it. The Apps page writes it through `ui.prefs.set`; an agent through the `apps` tool's `prefer`, on the
 * operator's own turns. Nothing here is a permission: a stored value that does not read is the default, the whole app.
 */

import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { readUiPrefs, updateUiPref } from "../ui-prefs/store.js";
import { appRefKey, type AppRef } from "./types.js";

export const APP_PANEL_VIEW_PREFS_KEY = "apps.panelView";

/** The whole app, its own tabs inside; or one tab, which the app shows alone (`?tab=<id>&single=1`). */
export type AppPanelView = { panel: "whole" } | { panel: "tab"; tab: string };

/** An app's own name for one of its tabs, as it reads it from its view (`tab=<id>`). */
export const APP_TAB_PATTERN = /^[a-z][a-z0-9-]{0,23}$/;

/** One stored entry, or null when it does not read. */
export function readAppPanelViewEntry(value: unknown): AppPanelView | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const entry = value as { panel?: unknown; tab?: unknown };
  if (entry.panel === "whole") {
    return { panel: "whole" };
  }
  if (entry.panel === "tab" && typeof entry.tab === "string" && APP_TAB_PATTERN.test(entry.tab)) {
    return { panel: "tab", tab: entry.tab };
  }
  return null;
}

/** The stored value, forgiving: an entry that does not read is dropped. Keyed by `appRefKey`. */
export function parseAppPanelViews(value: unknown): Record<string, AppPanelView> {
  const out: Record<string, AppPanelView> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return out;
  }
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const entry = readAppPanelViewEntry(raw);
    if (entry && key.length <= 120) {
      out[key] = entry;
    }
  }
  return out;
}

export function readAppPanelView(ref: AppRef, db: DatabaseSync = getPlayerOneDb()): AppPanelView {
  return parseAppPanelViews(readUiPrefs(db)[APP_PANEL_VIEW_PREFS_KEY])[appRefKey(ref)] ?? { panel: "whole" };
}

/** Sets one app's choice, in one transaction with the rest of the stored value. */
export function setAppPanelView(ref: AppRef, view: AppPanelView, db: DatabaseSync = getPlayerOneDb()): AppPanelView {
  updateUiPref(APP_PANEL_VIEW_PREFS_KEY, (stored) => ({ ...parseAppPanelViews(stored), [appRefKey(ref)]: view }), db);
  return view;
}
