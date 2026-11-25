/**
 * Where the operator placed Arc apps: on the menu as Pages (`page`), in the tabs' add menu as Side panels (`panel`),
 * on the Dashboard as tiles (`tile`) and as Windows of their own URL (`window`). The operator's own layout, so it is kept in `ui.prefs` under
 * `apps.placements`, the store `panels.side` and the chat folders use: it follows them to every browser and the
 * backup already carries it. Per operator, not per project: the menu and the Dashboard are global.
 *
 * One writer: this module, through `updateUiPref`. `ui.prefs.set` refuses the key (`RESERVED_UI_PREFS_KEYS`).
 *
 * Reads forgive, as `parsePanelsState` does: a stored value that does not parse reads as nothing placed, and a bad
 * line is dropped on its own. A ref to an app that is gone is kept (a project restore brings it back) and answered
 * as `missing` by the service.
 */

import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { assertProjectId } from "../projects/store.js";
import { readUiPrefs, updateUiPref } from "../ui-prefs/store.js";
import { isAppName } from "./manifest.js";
import { APP_PLACES, appRefKey, emptyPlaceLists, sameAppRef, type AppPlace, type AppRef } from "./types.js";

export const APP_PLACEMENTS_PREFS_KEY = "apps.placements";
/** The most apps in one place. */
export const APP_PLACEMENTS_MAX = 20;

/** One ordered list per place. A stored value from before a place existed reads that place as empty. */
export type AppPlacements = { v: 1 } & Record<AppPlace, AppRef[]>;

/** Nothing placed. Never mutated: every change here makes a new value. */
export const EMPTY_APP_PLACEMENTS: AppPlacements = { v: 1, ...emptyPlaceLists<AppRef>() };

/**
 * What an installation shows before the operator has placed or unplaced anything: Live arc on the menu as a page, as
 * Frank's shape for the org view has it ("on the menu as an app", 23 Nov 2026, 21:34). Once the operator changes the
 * placements, their stored value is the one read, so an app they take off the menu stays off.
 */
export const DEFAULT_APP_PLACEMENTS: AppPlacements = {
  ...EMPTY_APP_PLACEMENTS,
  page: [{ source: "arc", name: "arc-live" }],
};

/** The stored placements, or the defaults while nothing was ever stored. */
function storedOrDefault(stored: unknown): AppPlacements {
  return stored === undefined ? DEFAULT_APP_PLACEMENTS : parseAppPlacements(stored);
}

/** A ref from outside (a stored value, an RPC frame, a tool call), or null. */
export function readAppRef(value: unknown): AppRef | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const name = raw.name;
  if (!isAppName(name)) {
    return null;
  }
  if (raw.source === "arc") {
    return { source: "arc", name };
  }
  if (raw.source === "project") {
    const projectId = readProjectId(raw.projectId);
    return projectId ? { source: "project", projectId, name } : null;
  }
  return null;
}

/** A project id in the shape the project store requires, or null. */
export function readProjectId(value: unknown): string | null {
  try {
    return assertProjectId(value);
  } catch {
    return null;
  }
}

export function isAppPlace(value: unknown): value is AppPlace {
  return typeof value === "string" && (APP_PLACES as readonly string[]).includes(value);
}

/** The stored value, forgiving: bad lines dropped, duplicates dropped, each place capped. */
export function parseAppPlacements(value: unknown): AppPlacements {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const out: AppPlacements = { v: 1, ...emptyPlaceLists<AppRef>() };
  for (const place of APP_PLACES) {
    const list = Array.isArray(raw[place]) ? (raw[place] as unknown[]) : [];
    const seen = new Set<string>();
    for (const item of list) {
      const ref = readAppRef(item);
      if (ref && !seen.has(appRefKey(ref)) && out[place].length < APP_PLACEMENTS_MAX) {
        seen.add(appRefKey(ref));
        out[place].push(ref);
      }
    }
  }
  return out;
}

export type PlaceResult = { ok: true; placements: AppPlacements } | { ok: false; code: "place_full"; message: string };

/**
 * Places `ref` in `place`: at `position` (0-based, clamped; the end by default), or where `replaces` stood (the
 * "version" swap). An app already there moves to the new position. Pure.
 */
export function placeApp(
  current: AppPlacements,
  params: { ref: AppRef; place: AppPlace; position?: number; replaces?: AppRef },
): PlaceResult {
  const list = current[params.place].filter((item) => !sameAppRef(item, params.ref));
  let index = list.length;
  if (params.replaces) {
    const at = list.findIndex((item) => sameAppRef(item, params.replaces as AppRef));
    if (at >= 0) {
      list.splice(at, 1);
      index = at;
    }
  }
  if (typeof params.position === "number" && Number.isInteger(params.position)) {
    index = Math.max(0, Math.min(params.position, list.length));
  }
  if (list.length >= APP_PLACEMENTS_MAX) {
    return {
      ok: false,
      code: "place_full",
      message: `At most ${APP_PLACEMENTS_MAX} apps fit in one place; take one out first.`,
    };
  }
  list.splice(index, 0, params.ref);
  return { ok: true, placements: { ...current, [params.place]: list } };
}

/** Takes `ref` out of `place`, or out of every place when none is named. Pure. */
export function unplaceApp(current: AppPlacements, params: { ref: AppRef; place?: AppPlace }): AppPlacements {
  const next: AppPlacements = { ...current };
  for (const place of params.place ? [params.place] : APP_PLACES) {
    next[place] = current[place].filter((item) => !sameAppRef(item, params.ref));
  }
  return next;
}

/** Whether two placements hold the same apps in the same order in every place. Pure. */
export function placementsEqual(a: AppPlacements, b: AppPlacements): boolean {
  const keys = (refs: AppRef[]) => JSON.stringify(refs.map(appRefKey));
  return APP_PLACES.every((place) => keys(a[place]) === keys(b[place]));
}

/** Which places hold `ref`. */
export function placesOf(current: AppPlacements, ref: AppRef): AppPlace[] {
  return APP_PLACES.filter((place) => current[place].some((item) => sameAppRef(item, ref)));
}

export function readAppPlacements(db: DatabaseSync = getPlayerOneDb()): AppPlacements {
  return storedOrDefault(readUiPrefs(db)[APP_PLACEMENTS_PREFS_KEY]);
}

/**
 * Reads, changes and writes the placements in one transaction. `change` answers the new value, or a refusal that
 * leaves the stored value as it was.
 */
export function updateAppPlacements<R extends { ok: boolean; placements?: AppPlacements }>(
  change: (current: AppPlacements) => R,
  db: DatabaseSync = getPlayerOneDb(),
): R {
  let result: R | undefined;
  updateUiPref(
    APP_PLACEMENTS_PREFS_KEY,
    (stored) => {
      const current = storedOrDefault(stored);
      result = change(current);
      return result.ok && result.placements ? result.placements : current;
    },
    db,
  );
  return result as R;
}
