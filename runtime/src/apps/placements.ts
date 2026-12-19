/**
 * Where the operator placed Arc apps: on the menu as configurable Pages (`page`), in the tabs' add menu as Side panels
 * (`panel`), on the Dashboard as tiles (`tile`) and as Windows of their own URL (`window`). The operator's own layout,
 * so it is kept in `ui.prefs` under `apps.placements`, the store `panels.side` and the chat folders use: it follows
 * them to every browser and the backup already carries it. Per operator, not per project: the menu and the Dashboard
 * are global.
 *
 * One writer: this module, through `updateUiPref`. `ui.prefs.set` refuses the key (`RESERVED_UI_PREFS_KEYS`).
 *
 * Storage version 2: `page` holds `AppPage[]` (each a named, ordered list of 0 or more items), while `panel`, `tile`
 * and `window` keep `AppRef[]`. A version 1 value reads as version 2 on load: each placed app becomes a one-item page
 * with `onMenu: true`, in the same order, with a slug id from the app name and an empty title left for the service to
 * fill. Nothing ever writes an empty title back: `updateAppPlacements` fills any remaining empty title from its app's
 * manifest title (cut to 24 characters), or the page's id when the app is missing.
 *
 * Reads forgive, as `parsePanelsState` does: a stored value that does not parse reads as nothing placed, and a bad
 * line is dropped on its own. A ref to an app that is gone is kept (a project restore brings it back) and answered
 * as `missing` by the service.
 */

import type { DatabaseSync } from "node:sqlite";
import { ICONS } from "../canon/a2ui-chat-catalogue.mjs";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { assertProjectId } from "../projects/store.js";
import { readUiPrefs, updateUiPref } from "../ui-prefs/store.js";
import { isAppName } from "./manifest.js";
import {
  APP_PAGE_ID_PATTERN,
  APP_PAGE_ITEMS_MAX,
  APP_PAGE_TITLE_MAX_CHARS,
  APP_PAGES_MAX,
  APP_PLACES,
  ARC_PAGE_IDS,
  PAGE_ITEM_SCOPES,
  appRefKey,
  sameAppRef,
  type AppPage,
  type AppPlace,
  type AppRef,
  type ArcPageId,
  type PageItem,
  type PageItemScope,
  type PageItemWhat,
} from "./types.js";

export const APP_PLACEMENTS_PREFS_KEY = "apps.placements";
/** The most apps in one place (for `panel`, `tile`, `window`; `page` uses `APP_PAGES_MAX`). */
export const APP_PLACEMENTS_MAX = 20;

/** Places that keep a bare list of app refs (every place other than `page`, which holds `AppPage[]`). */
export type RefAppPlace = Exclude<AppPlace, "page">;
export const REF_APP_PLACES = ["panel", "tile", "window"] as const satisfies readonly RefAppPlace[];

/** One ordered list per place: `page` holds configurable pages, other places hold bare app refs. */
export type AppPlacements = {
  v: 2;
  page: AppPage[];
  panel: AppRef[];
  tile: AppRef[];
  window: AppRef[];
};

/** Nothing placed. Never mutated: every change here makes a new value. */
export const EMPTY_APP_PLACEMENTS: AppPlacements = {
  v: 2,
  page: [],
  panel: [],
  tile: [],
  window: [],
};

/**
 * What an installation shows before the operator has placed or unplaced anything: Live arc on the menu as a one-item
 * page, its way in from the sidebar beside the Dashboard. Once the operator changes the placements, their stored value
 * is the one read, so an app they take off the menu stays off.
 */
export const DEFAULT_APP_PLACEMENTS: AppPlacements = {
  ...EMPTY_APP_PLACEMENTS,
  page: [
    {
      id: "arc-live",
      title: "Live arc",
      onMenu: true,
      items: [
        {
          id: "arc-live",
          title: "Live arc",
          scope: "project",
          what: { kind: "app", ref: { source: "arc", name: "arc-live" } },
        },
      ],
    },
  ],
};

/** The stored placements, or the defaults while nothing was ever stored. */
function storedOrDefault(stored: unknown): AppPlacements {
  return stored === undefined ? DEFAULT_APP_PLACEMENTS : parseAppPlacements(stored);
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** A ref from outside (a stored value, an RPC frame, a tool call), or null. */
export function readAppRef(value: unknown): AppRef | null {
  if (!isPlainObject(value)) {
    return null;
  }
  const name = value.name;
  if (!isAppName(name)) {
    return null;
  }
  if (value.source === "arc") {
    return { source: "arc", name };
  }
  if (value.source === "project") {
    const projectId = readProjectId(value.projectId);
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

export function isPageId(value: unknown): value is string {
  return typeof value === "string" && APP_PAGE_ID_PATTERN.test(value);
}

export function isPageTitle(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !/[\r\n]/.test(value) &&
    value.trim().length > 0 &&
    value.length <= APP_PAGE_TITLE_MAX_CHARS
  );
}

export function isPageItemScope(value: unknown): value is PageItemScope {
  return typeof value === "string" && (PAGE_ITEM_SCOPES as readonly string[]).includes(value);
}

export function isArcPageId(value: unknown): value is ArcPageId {
  return typeof value === "string" && (ARC_PAGE_IDS as readonly string[]).includes(value);
}

/** Builds a valid non-empty title up to `APP_PAGE_TITLE_MAX_CHARS`, falling back to `fallbackId` when blank. */
export function clampPageTitle(raw: string | undefined, fallbackId: string): string {
  if (typeof raw === "string") {
    const cleaned = raw.replace(/[\r\n]+/g, " ").trim();
    if (cleaned.length > 0) {
      const cut = cleaned.slice(0, APP_PAGE_TITLE_MAX_CHARS).trim();
      if (cut.length > 0) {
        return cut;
      }
    }
  }
  return fallbackId.slice(0, APP_PAGE_TITLE_MAX_CHARS);
}

/** Builds a one-item page for an app ref (used by v1 upgrades and `placeApp` on `page`). */
export function singleAppPage(ref: AppRef, options: { id?: string; title?: string } = {}): AppPage {
  const id = options.id ?? ref.name;
  const title = options.title ?? "";
  return {
    id,
    title,
    onMenu: true,
    items: [
      {
        id: ref.name,
        title,
        scope: "project",
        what: { kind: "app", ref },
      },
    ],
  };
}

/** If `page` is a whole-app one-item page (no specific view), returns its `AppRef`; otherwise null. */
export function singleAppPageRef(page: AppPage): AppRef | null {
  if (page.items.length !== 1) {
    return null;
  }
  const only = page.items[0];
  if (only.what.kind !== "app" || only.what.view !== undefined) {
    return null;
  }
  return only.what.ref;
}

/** Derives a unique valid page slug from `base` (appending `-2`, `-3`, ... only on collision). */
function uniquePageId(base: string, seen: ReadonlySet<string>): string {
  if (!seen.has(base)) {
    return base;
  }
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const maxPrefix = Math.max(1, 40 - suffix.length);
    const prefix = base.slice(0, maxPrefix).replace(/-+$/, "") || base[0] || "p";
    const candidate = `${prefix}${suffix}`;
    if (!seen.has(candidate)) {
      return candidate;
    }
  }
}

export function readPageItemWhat(value: unknown): PageItemWhat | null {
  if (!isPlainObject(value)) {
    return null;
  }
  if (value.kind === "arc") {
    return isArcPageId(value.page) ? { kind: "arc", page: value.page } : null;
  }
  if (value.kind === "app") {
    const ref = readAppRef(value.ref);
    if (!ref) {
      return null;
    }
    if (value.view !== undefined) {
      if (!isPageId(value.view)) {
        return null;
      }
      return { kind: "app", ref, view: value.view };
    }
    return { kind: "app", ref };
  }
  return null;
}

export function readPageItem(value: unknown): PageItem | null {
  if (!isPlainObject(value)) {
    return null;
  }
  if (!isPageId(value.id) || !isPageTitle(value.title) || !isPageItemScope(value.scope)) {
    return null;
  }
  const what = readPageItemWhat(value.what);
  if (!what) {
    return null;
  }
  return {
    id: value.id,
    title: value.title.trim(),
    scope: value.scope,
    what,
  };
}

export function readAppPage(value: unknown): AppPage | null {
  if (!isPlainObject(value)) {
    return null;
  }
  if (!isPageId(value.id) || !isPageTitle(value.title) || typeof value.onMenu !== "boolean") {
    return null;
  }
  if (!Array.isArray(value.items)) {
    return null;
  }
  const items: PageItem[] = [];
  const seenItems = new Set<string>();
  for (const rawItem of value.items) {
    const item = readPageItem(rawItem);
    if (item && !seenItems.has(item.id) && items.length < APP_PAGE_ITEMS_MAX) {
      seenItems.add(item.id);
      items.push(item);
    }
  }
  const icon = typeof value.icon === "string" && ICONS.includes(value.icon) ? value.icon : undefined;
  return {
    id: value.id,
    title: value.title.trim(),
    ...(icon !== undefined ? { icon } : {}),
    onMenu: value.onMenu,
    items,
  };
}

/**
 * Fills any empty titles on upgraded or newly placed pages before writing so nothing ever stores `title: ""`.
 * Each empty title gets its app's manifest title (cut to 24 characters), or the page/item id if the app is missing.
 */
export function fillMissingPageTitles(
  placements: AppPlacements,
  resolveTitle?: (ref: AppRef) => string | undefined,
): AppPlacements {
  let changed = false;
  const pages = placements.page.map((page) => {
    const itemsNeedFill = page.items.some((item) => item.title.trim().length === 0);
    const pageNeedsFill = page.title.trim().length === 0;
    if (!itemsNeedFill && !pageNeedsFill) {
      return page;
    }
    changed = true;
    const items = itemsNeedFill
      ? page.items.map((item) => {
          if (item.title.trim().length > 0) {
            return item;
          }
          const manifestTitle = item.what.kind === "app" ? resolveTitle?.(item.what.ref) : undefined;
          return { ...item, title: clampPageTitle(manifestTitle, item.id) };
        })
      : page.items;
    const ref = singleAppPageRef(page);
    const title = pageNeedsFill ? clampPageTitle(ref ? resolveTitle?.(ref) : undefined, page.id) : page.title;
    return { ...page, title, items };
  });
  return changed ? { ...placements, page: pages } : placements;
}

/** The stored value, forgiving: bad lines dropped, duplicates dropped, caps hold, v1 reads as v2. */
export function parseAppPlacements(value: unknown): AppPlacements {
  const raw = isPlainObject(value) ? value : {};
  const out: AppPlacements = { v: 2, page: [], panel: [], tile: [], window: [] };

  const pageList = Array.isArray(raw.page) ? (raw.page as unknown[]) : [];
  if (raw.v === 2) {
    const seenIds = new Set<string>();
    for (const entry of pageList) {
      const page = readAppPage(entry);
      if (page && !seenIds.has(page.id) && out.page.length < APP_PAGES_MAX) {
        seenIds.add(page.id);
        out.page.push(page);
      }
    }
  } else {
    const seenRefs = new Set<string>();
    const seenIds = new Set<string>();
    for (const entry of pageList) {
      const ref = readAppRef(entry);
      if (ref && !seenRefs.has(appRefKey(ref)) && out.page.length < APP_PAGES_MAX) {
        seenRefs.add(appRefKey(ref));
        const id = uniquePageId(ref.name, seenIds);
        seenIds.add(id);
        out.page.push(singleAppPage(ref, { id, title: "" }));
      }
    }
  }

  for (const place of REF_APP_PLACES) {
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
 * "version" swap). An app already there moves to the new position. On `page`, operates on one-item pages so the Apps
 * page's On the menu switch and `apps place` keep working unchanged. Pure.
 */
export function placeApp(
  current: AppPlacements,
  params: { ref: AppRef; place: AppPlace; position?: number; replaces?: AppRef },
): PlaceResult {
  if (params.place === "page") {
    const existing = current.page.find((page) => {
      const ref = singleAppPageRef(page);
      return ref !== null && sameAppRef(ref, params.ref);
    });
    const list = current.page.filter((page) => {
      const ref = singleAppPageRef(page);
      return ref === null || !sameAppRef(ref, params.ref);
    });
    let index = list.length;
    if (params.replaces) {
      const at = list.findIndex((page) => {
        const ref = singleAppPageRef(page);
        return ref !== null && sameAppRef(ref, params.replaces as AppRef);
      });
      if (at >= 0) {
        list.splice(at, 1);
        index = at;
      }
    }
    if (typeof params.position === "number" && Number.isInteger(params.position)) {
      index = Math.max(0, Math.min(params.position, list.length));
    }
    if (list.length >= APP_PAGES_MAX) {
      return {
        ok: false,
        code: "place_full",
        message: `At most ${APP_PAGES_MAX} apps fit in one place; take one out first.`,
      };
    }
    const usedIds = new Set(list.map((page) => page.id));
    const entry: AppPage = existing
      ? { ...existing, onMenu: true }
      : singleAppPage(params.ref, { id: uniquePageId(params.ref.name, usedIds), title: "" });
    list.splice(index, 0, entry);
    return { ok: true, placements: { ...current, page: list } };
  }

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

/** Takes `ref` out of `place` (one-item pages on `page`), or out of every place when none is named. Pure. */
export function unplaceApp(current: AppPlacements, params: { ref: AppRef; place?: AppPlace }): AppPlacements {
  const next: AppPlacements = { ...current };
  for (const place of params.place ? [params.place] : APP_PLACES) {
    if (place === "page") {
      next.page = current.page.filter((page) => {
        const ref = singleAppPageRef(page);
        return ref === null || !sameAppRef(ref, params.ref);
      });
    } else {
      next[place] = current[place].filter((item) => !sameAppRef(item, params.ref));
    }
  }
  return next;
}

function pageItemWhatEqual(a: PageItemWhat, b: PageItemWhat): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === "arc" && b.kind === "arc") {
    return a.page === b.page;
  }
  if (a.kind === "app" && b.kind === "app") {
    return sameAppRef(a.ref, b.ref) && a.view === b.view;
  }
  return false;
}

function pageItemEqual(a: PageItem, b: PageItem): boolean {
  return a.id === b.id && a.title === b.title && a.scope === b.scope && pageItemWhatEqual(a.what, b.what);
}

function appPageEqual(a: AppPage, b: AppPage): boolean {
  if (a.id !== b.id || a.title !== b.title || a.icon !== b.icon || a.onMenu !== b.onMenu) {
    return false;
  }
  if (a.items.length !== b.items.length) {
    return false;
  }
  return a.items.every((item, i) => pageItemEqual(item, b.items[i]));
}

/** Whether two placements hold the same pages and apps in the same order in every place. Pure. */
export function placementsEqual(a: AppPlacements, b: AppPlacements): boolean {
  if (a.page.length !== b.page.length || !a.page.every((page, i) => appPageEqual(page, b.page[i]))) {
    return false;
  }
  const keys = (refs: AppRef[]) => JSON.stringify(refs.map(appRefKey));
  return REF_APP_PLACES.every((place) => keys(a[place]) === keys(b[place]));
}

/** Which places hold `ref` (one-item pages for `page`). */
export function placesOf(current: AppPlacements, ref: AppRef): AppPlace[] {
  return APP_PLACES.filter((place) =>
    place === "page"
      ? current.page.some((page) => {
          const only = singleAppPageRef(page);
          return only !== null && sameAppRef(only, ref);
        })
      : current[place].some((item) => sameAppRef(item, ref)),
  );
}

export function readAppPlacements(db: DatabaseSync = getPlayerOneDb()): AppPlacements {
  return storedOrDefault(readUiPrefs(db)[APP_PLACEMENTS_PREFS_KEY]);
}

export type UpdateAppPlacementsOptions = {
  /** Resolves an app's manifest title for any page still holding an empty title before writing. */
  resolveTitle?: (ref: AppRef) => string | undefined;
};

/**
 * Reads, changes and writes the placements in one transaction. `change` answers the new value, or a refusal that
 * leaves the stored value as it was. Never writes an empty page or item title back: any empty title is filled from
 * `options.resolveTitle` (cut to 24 characters) or the page's id when the app is missing.
 */
export function updateAppPlacements<R extends { ok: boolean; placements?: AppPlacements }>(
  change: (current: AppPlacements) => R,
  db: DatabaseSync = getPlayerOneDb(),
  options?: UpdateAppPlacementsOptions,
): R {
  let result: R | undefined;
  updateUiPref(
    APP_PLACEMENTS_PREFS_KEY,
    (stored) => {
      const current = storedOrDefault(stored);
      const next = change(current);
      const toWrite = next.ok && next.placements ? next.placements : current;
      const filled = fillMissingPageTitles(toWrite, options?.resolveTitle);
      result = next.ok && next.placements ? { ...next, placements: filled } : next;
      return filled;
    },
    db,
  );
  return result as R;
}
