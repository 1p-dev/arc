/**
 * Which side of the chat the tabs open on: the person's own layout setting for every chat, kept on the instance in
 * `ui.prefs` (the `panels.side` key) so it follows them to every browser, and read by the web UI and by the `panels`
 * tool's `side` action. The UI holds the same key and the same two words (`ui/src/lib/panels-side.ts`); the parity
 * test beside this file fails when either drifts. Wide screens only: a phone shows the tabs as a tab of its own, so
 * the setting has no meaning there.
 */
import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { patchUiPrefs, readUiPrefs } from "../ui-prefs/store.js";

export const PANELS_SIDES = ["right", "left"] as const;
export type PanelsSide = (typeof PANELS_SIDES)[number];

/** Right is where the tabs have always opened, and what a missing or unreadable value means. */
export const DEFAULT_PANELS_SIDE: PanelsSide = "right";
export const PANELS_SIDE_PREFS_KEY = "panels.side";

export function readPanelsSideValue(value: unknown): PanelsSide {
  return typeof value === "string" && (PANELS_SIDES as readonly string[]).includes(value)
    ? (value as PanelsSide)
    : DEFAULT_PANELS_SIDE;
}

export function readPanelsSide(db: DatabaseSync = getPlayerOneDb()): PanelsSide {
  return readPanelsSideValue(readUiPrefs(db)[PANELS_SIDE_PREFS_KEY]);
}

/** Sets the side, which every open browser takes at once (`ui.prefs.updated`). Returns what it was. */
export function setPanelsSide(
  side: PanelsSide,
  db: DatabaseSync = getPlayerOneDb(),
): { side: PanelsSide; previous: PanelsSide } {
  const previous = readPanelsSide(db);
  patchUiPrefs({ [PANELS_SIDE_PREFS_KEY]: side }, db);
  return { side, previous };
}
