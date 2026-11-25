/**
 * How an app opens, by the person's choice. Two choices live here, both in ui.prefs: how an app sits in the side panel
 * (whole, or one tab alone), and where the Organisation pop-up's Full map opens Live arc (below).
 *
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

/**
 * Where "Open full map" in the Organisation pop-up opens Live arc (Frank, 25 Nov 2026, 14:48: "it should open in
 * preview pane" and "we need a setting for that in our session/global settings modal"): the preview pane beside the
 * chat (the default), a pop-out window, or a browser tab. One value for every chat, and a chat's own over it, kept in
 * ui.prefs under `apps.fullMapOpens` as `{ all?, chats: { <sessionKey>: target } }`. Set in Chat settings (This chat
 * and All chats) and by the agent with the `apps` tool's `prefer`, on the operator's word.
 */
export const FULL_MAP_OPENS_PREFS_KEY = "apps.fullMapOpens";
export const FULL_MAP_TARGETS = ["panel", "window", "browser"] as const;
export type FullMapTarget = (typeof FULL_MAP_TARGETS)[number];
/** The most chats that keep a choice of their own; past it the oldest written goes, as it is a layout preference. */
export const FULL_MAP_CHATS_MAX = 200;

export type FullMapOpens = { all?: FullMapTarget; chats: Record<string, FullMapTarget> };

export function isFullMapTarget(value: unknown): value is FullMapTarget {
  return typeof value === "string" && (FULL_MAP_TARGETS as readonly string[]).includes(value);
}

export function parseFullMapOpens(value: unknown): FullMapOpens {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const chats: Record<string, FullMapTarget> = {};
  const stored =
    raw.chats && typeof raw.chats === "object" && !Array.isArray(raw.chats)
      ? (raw.chats as Record<string, unknown>)
      : {};
  for (const [key, target] of Object.entries(stored).slice(-FULL_MAP_CHATS_MAX)) {
    if (key.length <= 512 && isFullMapTarget(target)) {
      chats[key] = target;
    }
  }
  return { ...(isFullMapTarget(raw.all) ? { all: raw.all } : {}), chats };
}

/** Where Full map opens from this chat: the chat's own choice, else every chat's, else the preview pane. */
export function fullMapTargetFor(opens: FullMapOpens, sessionKey: string | undefined): FullMapTarget {
  return (sessionKey ? opens.chats[sessionKey] : undefined) ?? opens.all ?? "panel";
}

/** Sets every chat's choice (`chat` absent), or one chat's (null to follow every chat's again). */
export function setFullMapOpens(
  change: { target: FullMapTarget | null; chat?: string },
  db: DatabaseSync = getPlayerOneDb(),
): FullMapOpens {
  let result: FullMapOpens = { chats: {} };
  updateUiPref(
    FULL_MAP_OPENS_PREFS_KEY,
    (stored) => {
      const current = parseFullMapOpens(stored);
      if (change.chat === undefined) {
        const { all: _old, ...rest } = current;
        result = change.target ? { ...rest, all: change.target } : rest;
      } else {
        const { [change.chat]: _gone, ...others } = current.chats;
        const chats = change.target ? { ...others, [change.chat]: change.target } : others;
        const kept = Object.fromEntries(Object.entries(chats).slice(-FULL_MAP_CHATS_MAX));
        result = { ...(current.all ? { all: current.all } : {}), chats: kept };
      }
      return result;
    },
    db,
  );
  return result;
}

export function readFullMapOpens(db: DatabaseSync = getPlayerOneDb()): FullMapOpens {
  return parseFullMapOpens(readUiPrefs(db)[FULL_MAP_OPENS_PREFS_KEY]);
}
