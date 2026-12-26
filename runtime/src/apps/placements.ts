/**
 * Where the operator placed Arc apps: on the menu as Pages (`page`), in the tabs' add menu as Side panels (`panel`),
 * on the Dashboard as tiles (`tile`) and as Windows of their own URL (`window`). The operator's own layout, so it is
 * kept in `ui.prefs` under `apps.placements`, the store `panels.side` and the chat folders use: it follows them to
 * every browser and the backup already carries it. Per operator, not per project: the menu and the Dashboard are
 * global.
 *
 * `apps.placements` stays version 1 (`page: AppRef[]`). Configurable pages live in their own reserved `ui.prefs` key,
 * `apps.pages` (`{ v: 1, pages: AppPage[] }`, `pages.ts`), while `apps.placements.page` mirrors the `onMenu: true`
 * one-item app pages in page order, updated in the same DB transaction. An older build's writes to `apps.placements`
 * never touch `apps.pages` and are reconciled on read.
 *
 * One writer: this module, through `updateUiPrefs`. `ui.prefs.set` refuses both `apps.placements` and `apps.pages`
 * (`RESERVED_UI_PREFS_KEYS`). A change is announced as `apps.changed` (`events.ts`), which the menu, the pages and the
 * tabs follow by reading again: `updateAppPages` emits it, and the service does for `updateAppPlacements`.
 *
 * Reads forgive, as `parsePanelsState` does: a stored value that does not parse reads as nothing placed, and a bad
 * line is dropped on its own. A ref to an app that is gone is kept (a project restore brings it back) and answered
 * as `missing` by the service.
 */

import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { readUiPrefs, updateUiPrefs, type UiPrefs } from "../ui-prefs/store.js";
import { getAppCredentialStore, type AppCredentialStore } from "./app-credential.js";
import { emitAppsChanged } from "./events.js";
import {
  APP_PAGES_PREFS_KEY,
  ensureDashboardPage,
  fillMissingPageTitles,
  findSiteWideAppItem,
  mirrorPageRefs,
  pagesEqual,
  pagesFromRefs,
  parseAppPages,
  readAppRef,
  readProjectId,
  reconcilePagesWithRefs,
  syncPagesFromRefs,
} from "./pages.js";
import {
  APP_PLACES,
  appRefKey,
  emptyPlaceLists,
  sameAppRef,
  type AppPage,
  type AppPlace,
  type AppRef,
} from "./types.js";

export { readAppRef, readProjectId };

export const APP_PLACEMENTS_PREFS_KEY = "apps.placements";
/** The most apps in one place. */
export const APP_PLACEMENTS_MAX = 20;

/** One ordered list per place (v1). A stored value from before a place existed reads that place as empty. */
export type AppPlacements = { v: 1 } & Record<AppPlace, AppRef[]>;

/** Nothing placed. Never mutated: every change here makes a new value. */
export const EMPTY_APP_PLACEMENTS: AppPlacements = { v: 1, ...emptyPlaceLists<AppRef>() };

/**
 * What an installation shows before the operator has placed or unplaced anything: Live arc on the menu as a page, its
 * way in from the sidebar beside the Dashboard. Once the operator changes the placements, their stored value is the one
 * read, so an app they take off the menu stays off.
 */
export const DEFAULT_APP_PLACEMENTS: AppPlacements = {
  ...EMPTY_APP_PLACEMENTS,
  page: [{ source: "arc", name: "arc-live" }],
};

/** The stored placements, or the defaults while nothing was ever stored. */
function storedOrDefault(stored: unknown): AppPlacements {
  return stored === undefined ? DEFAULT_APP_PLACEMENTS : parseAppPlacements(stored);
}

/** Reads `apps.pages` from a `ui.prefs` snapshot, deriving from v1 `page` refs when absent and reconciling when present. */
function readPagesFromPrefs(prefs: UiPrefs): AppPage[] {
  const placements = storedOrDefault(prefs[APP_PLACEMENTS_PREFS_KEY]);
  const storedPages = prefs[APP_PAGES_PREFS_KEY];
  if (storedPages === undefined) {
    return ensureDashboardPage(pagesFromRefs(placements.page));
  }
  return ensureDashboardPage(reconcilePagesWithRefs(parseAppPages(storedPages).pages, placements.page));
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

/** Reads configurable pages, deriving from v1 `apps.placements.page` when absent and reconciling when present. */
export function readAppPages(db: DatabaseSync = getPlayerOneDb()): AppPage[] {
  return readPagesFromPrefs(readUiPrefs(db));
}

export type UpdateAppPlacementsOptions = {
  /** Resolves an app's manifest title for any upgraded/placed page whose title is still empty before writing. */
  resolveTitle?: (ref: AppRef) => string | undefined;
  /** Credential store whose stale site-wide sessions are revoked when page items leave `scope: "site"`. */
  sessions?: AppCredentialStore;
};

/** Revokes any live site-wide credential whose stored page item no longer grants `scope: "site"` to its app. */
function revokeStaleSiteWideSessions(pages: readonly AppPage[], sessions?: AppCredentialStore): void {
  (sessions ?? getAppCredentialStore()).revokeSiteWideUnless(
    (record) => findSiteWideAppItem(pages, record.ref, record.siteWidePageId, record.siteWideItemId) !== null,
  );
}

/**
 * Reads, changes and writes `apps.placements` (v1) and `apps.pages` in one DB transaction. `change` answers the new
 * placements, or a refusal that leaves the stored values as they were. Never writes an empty page or item title to
 * `apps.pages`: any empty title is filled from `options.resolveTitle` (cut to 24 characters) or the page's id.
 */
export function updateAppPlacements<R extends { ok: boolean; placements?: AppPlacements }>(
  change: (current: AppPlacements) => R,
  db: DatabaseSync = getPlayerOneDb(),
  options?: UpdateAppPlacementsOptions,
): R {
  let result: R | undefined;
  let writtenPages: AppPage[] = [];
  const update = (prefs: UiPrefs): UiPrefs => {
    const currentPlacements = storedOrDefault(prefs[APP_PLACEMENTS_PREFS_KEY]);
    const currentPages = readPagesFromPrefs(prefs);
    const next = change(currentPlacements);
    const nextPlacements = next.ok && next.placements ? next.placements : currentPlacements;
    const syncedPages = ensureDashboardPage(syncPagesFromRefs(currentPages, nextPlacements.page));
    const filledPages = fillMissingPageTitles(syncedPages, options?.resolveTitle);
    writtenPages = filledPages;
    const mirroredPlacements: AppPlacements = {
      ...nextPlacements,
      page: mirrorPageRefs(filledPages, APP_PLACEMENTS_MAX),
    };
    result = next.ok && next.placements ? { ...next, placements: mirroredPlacements } : next;
    return {
      [APP_PLACEMENTS_PREFS_KEY]: mirroredPlacements,
      [APP_PAGES_PREFS_KEY]: { v: 1, pages: filledPages },
    };
  };
  updateUiPrefs(update, db, { emit: false });
  revokeStaleSiteWideSessions(writtenPages, options?.sessions);
  return result as R;
}

/**
 * Reads, changes and writes `apps.pages` and its v1 `apps.placements.page` mirror in one DB transaction. Never writes
 * an empty page or item title. Emits `apps.changed` when the stored pages or mirrored placements changed.
 */
export function updateAppPages<R extends { ok: boolean; pages?: AppPage[] }>(
  change: (current: AppPage[]) => R,
  db: DatabaseSync = getPlayerOneDb(),
  options?: UpdateAppPlacementsOptions,
): R {
  let result: R | undefined;
  let changed = false;
  let writtenPages: AppPage[] | undefined;
  const update = (prefs: UiPrefs): UiPrefs => {
    const currentPlacements = storedOrDefault(prefs[APP_PLACEMENTS_PREFS_KEY]);
    const currentPages = readPagesFromPrefs(prefs);
    const next = change(currentPages);
    if (!next.ok || next.pages === undefined) {
      result = next;
      return {};
    }
    const filledPages = fillMissingPageTitles(ensureDashboardPage(next.pages), options?.resolveTitle);
    writtenPages = filledPages;
    const mirroredPlacements: AppPlacements = {
      ...currentPlacements,
      page: mirrorPageRefs(filledPages, APP_PLACEMENTS_MAX),
    };
    const filledCurrent = fillMissingPageTitles(currentPages, options?.resolveTitle);
    changed = !pagesEqual(filledCurrent, filledPages) || !placementsEqual(currentPlacements, mirroredPlacements);
    result = { ...next, pages: filledPages };
    return {
      [APP_PAGES_PREFS_KEY]: { v: 1, pages: filledPages },
      [APP_PLACEMENTS_PREFS_KEY]: mirroredPlacements,
    };
  };
  updateUiPrefs(update, db, { emit: false });
  if (writtenPages) {
    revokeStaleSiteWideSessions(writtenPages, options?.sessions);
  }
  if (changed) {
    emitAppsChanged();
  }
  return result as R;
}
