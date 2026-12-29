/**
 * Configurable sidebar pages: stored in `ui.prefs` under `apps.pages` (`{ v: 1, pages: AppPage[] }`), reserved with
 * one writer (`updateAppPages` / `updateAppPlacements` in `placements.ts`) and carried by the backup like other
 * `ui.prefs` keys.
 *
 * Kept separate from `apps.placements` (which stays v1 `page: AppRef[]` as a mirror of the `onMenu: true` one-item app
 * pages) so a rolled-back build still draws Live arc and single-app pages and its placements writes never destroy
 * multi-item pages. Pure parsers, reconciliation, mirroring and title-filling live here so there is no import cycle
 * with `placements.ts`.
 */

import { ICONS } from "../canon/a2ui-chat-catalogue.mjs";
import { assertProjectId } from "../projects/store.js";
import { isAppName } from "./manifest.js";
import {
  APP_PAGE_ID_PATTERN,
  APP_PAGE_ITEMS_MAX,
  APP_PAGE_TITLE_MAX_CHARS,
  APP_PAGES_MAX,
  ARC_PAGE_IDS,
  PAGE_ITEM_SCOPES,
  appRefKey,
  sameAppRef,
  type AppPage,
  type AppRef,
  type ArcPageId,
  type PageItem,
  type PageItemScope,
  type PageItemWhat,
} from "./types.js";

export const APP_PAGES_PREFS_KEY = "apps.pages";

export const DASHBOARD_PAGE_ID: ArcPageId = "dashboard";

export const LIVE_ARC_APP_REF: AppRef = { source: "arc", name: "arc-live" };

export type AppPagesState = { v: 1; boardMigrated?: true; pages: AppPage[] };

export function storedAppPages(pages: AppPage[]): AppPagesState {
  return { v: 1, boardMigrated: true, pages };
}

export function isStoredAppPagesBoardMigrated(value: unknown): boolean {
  return isPlainObject(value) && value.boardMigrated === true;
}

export const EMPTY_APP_PAGES: AppPagesState = { v: 1, pages: [] };

export function isBuiltInPageId(id: string): boolean {
  return id === DASHBOARD_PAGE_ID;
}

/**
 * The built-in Dashboard page's default set: the Kanban board first, then the live Running page, then Live arc's four
 * views, all scoped to the selected project. Returns a fresh copy so callers cannot mutate a shared template.
 */
export function defaultDashboardPage(): AppPage {
  return {
    id: DASHBOARD_PAGE_ID,
    title: "Dashboard",
    onMenu: true,
    items: [
      {
        id: "board",
        title: "Board",
        scope: "project",
        what: { kind: "arc", page: "board" },
      },
      {
        id: "running",
        title: "Running",
        scope: "project",
        what: { kind: "arc", page: "dashboard" },
      },
      {
        id: "activity",
        title: "Activity",
        scope: "project",
        what: { kind: "app", ref: { ...LIVE_ARC_APP_REF }, view: "activity" },
      },
      {
        id: "organization",
        title: "Organization",
        scope: "project",
        what: { kind: "app", ref: { ...LIVE_ARC_APP_REF }, view: "organization" },
      },
      {
        id: "tasks",
        title: "Tasks",
        scope: "project",
        what: { kind: "app", ref: { ...LIVE_ARC_APP_REF }, view: "tasks" },
      },
      {
        id: "decisions",
        title: "Decisions",
        scope: "project",
        what: { kind: "app", ref: { ...LIVE_ARC_APP_REF }, view: "decisions" },
      },
    ],
  };
}

/**
 * Non-destructive one-time upgrade for an already-customized Dashboard page: prepends the Board tab (picking a free id
 * if `"board"` is taken), renames an untouched `"Dashboard"` tab pointing to `arc/dashboard` to `"Running"`, and keeps
 * every custom tab intact. Leaves the page untouched if Board is already present or the page is already at max items.
 */
export function applyDashboardBoardUpgrade(pages: readonly AppPage[]): { pages: AppPage[]; changed: boolean } {
  const index = pages.findIndex((page) => page.id === DASHBOARD_PAGE_ID);
  if (index < 0) {
    return { pages: [...pages], changed: false };
  }
  const dash = pages[index];
  if (dash.items.some((item) => item.what.kind === "arc" && item.what.page === "board")) {
    return { pages: [...pages], changed: false };
  }
  if (dash.items.length >= APP_PAGE_ITEMS_MAX) {
    return { pages: [...pages], changed: false };
  }
  const taken = new Set(dash.items.map((item) => item.id));
  let boardId = "board";
  if (taken.has(boardId)) {
    boardId = "kanban-board";
    for (let n = 2; taken.has(boardId); n += 1) {
      boardId = `board-${n}`;
    }
  }
  const boardItem: PageItem = {
    id: boardId,
    title: "Board",
    scope: "project",
    what: { kind: "arc", page: "board" },
  };
  const updatedItems: PageItem[] = [
    boardItem,
    ...dash.items.map((item) =>
      item.what.kind === "arc" && item.what.page === "dashboard" && item.title === "Dashboard"
        ? { ...item, title: "Running" }
        : item,
    ),
  ];
  const nextPages = pages.map((page, i) => (i === index ? { ...page, items: updatedItems } : page));
  return { pages: nextPages, changed: true };
}

/**
 * Ensures the built-in Dashboard page is always present with `onMenu: true` (drawn by the existing Dashboard sidebar
 * row, never mirrored into `apps.placements`). If missing, prepends the default Dashboard page while keeping total
 * pages within `APP_PAGES_MAX`.
 */
export function ensureDashboardPage(pages: readonly AppPage[]): AppPage[] {
  const index = pages.findIndex((page) => page.id === DASHBOARD_PAGE_ID);
  if (index >= 0) {
    const existing = pages[index];
    if (existing.onMenu) {
      return [...pages];
    }
    return pages.map((page, i) => (i === index ? { ...page, onMenu: true } : page));
  }
  return [defaultDashboardPage(), ...pages].slice(0, APP_PAGES_MAX);
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** A project id in the shape the project store requires, or null. */
export function readProjectId(value: unknown): string | null {
  try {
    return assertProjectId(value);
  } catch {
    return null;
  }
}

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

export function isPageIcon(value: unknown): value is string {
  return typeof value === "string" && ICONS.includes(value);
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

/** Builds a one-item page for an app ref (used by v1 derivation, reconcile, and `placeApp` on `page`). */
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

/**
 * If `page` is a whole-app one-item page (no specific view) that mirrors into v1 `apps.placements.page`, returns its
 * `AppRef`; otherwise null. The built-in Dashboard page is never mirrored into `apps.placements` even if edited down
 * to one app item.
 */
export function singleAppPageRef(page: AppPage): AppRef | null {
  if (isBuiltInPageId(page.id) || page.items.length !== 1) {
    return null;
  }
  const only = page.items[0];
  if (only.what.kind !== "app" || only.what.view !== undefined) {
    return null;
  }
  return only.what.ref;
}

/** Derives a valid slug from a page title (used when `apps.pages.create` omits `id`). */
export function slugFromPageTitle(title: string): string {
  const cleaned = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const prefixed = /^[a-z]/.test(cleaned) ? cleaned : cleaned.length > 0 ? `page-${cleaned}` : "page";
  return prefixed.slice(0, 40).replace(/-+$/, "") || "page";
}

/** Derives a unique valid page slug from `base` (appending `-2`, `-3`, ... only on collision). */
export function uniquePageId(base: string, seen: ReadonlySet<string>): string {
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

/** Whether a stored `apps.pages` value (when present) parses cleanly as `{ v: 1, pages: AppPage[] }`. */
export function isStoredAppPagesReadable(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  if (!isPlainObject(value) || value.v !== 1 || !Array.isArray(value.pages)) {
    return false;
  }
  return (value.pages as unknown[]).every((entry) => readAppPage(entry) !== null);
}

/** Parses stored `apps.pages` (`{ v: 1, pages: AppPage[] }`), forgiving: bad lines and repeats are dropped, caps hold. */
export function parseAppPages(value: unknown): AppPagesState {
  const raw = isPlainObject(value) ? value : {};
  const list = Array.isArray(raw.pages) ? (raw.pages as unknown[]) : [];
  const pages: AppPage[] = [];
  const seenIds = new Set<string>();
  for (const entry of list) {
    const page = readAppPage(entry);
    if (page && !seenIds.has(page.id) && pages.length < APP_PAGES_MAX) {
      seenIds.add(page.id);
      pages.push(page);
    }
  }
  return { v: 1, pages };
}

/** Derives one-item pages from v1 `apps.placements.page` refs in order, with empty titles left for the service/writer. */
export function pagesFromRefs(refs: readonly AppRef[]): AppPage[] {
  const pages: AppPage[] = [];
  const seenRefs = new Set<string>();
  const seenIds = new Set<string>([DASHBOARD_PAGE_ID]);
  for (const ref of refs) {
    const key = appRefKey(ref);
    if (seenRefs.has(key) || pages.length >= APP_PAGES_MAX) {
      continue;
    }
    seenRefs.add(key);
    const id = uniquePageId(ref.name, seenIds);
    seenIds.add(id);
    pages.push(singleAppPage(ref, { id, title: "" }));
  }
  return pages;
}

/**
 * The v1 `apps.placements.page` mirror: app refs of the one-item whole-app pages with `onMenu: true`, in page order.
 */
export function mirrorPageRefs(pages: readonly AppPage[], max = APP_PAGES_MAX): AppRef[] {
  const refs: AppRef[] = [];
  const seen = new Set<string>();
  for (const page of pages) {
    if (!page.onMenu) {
      continue;
    }
    const ref = singleAppPageRef(page);
    if (ref && !seen.has(appRefKey(ref)) && refs.length < max) {
      seen.add(appRefKey(ref));
      refs.push(ref);
    }
  }
  return refs;
}

/**
 * Reconciles stored `apps.pages` against v1 `apps.placements.page` so writes from an older build survive rollback:
 * - Multi-item, empty, arc, view-pinned, and hidden (`onMenu: false`) pages are never removed.
 * - A one-item whole-app page with `onMenu: true` whose ref is gone from `v1Refs` is removed (an old build unplaced it).
 * - A ref in `v1Refs` that matches a hidden (`onMenu: false`) one-item page promotes it back to `onMenu: true`.
 * - Any other ref in `v1Refs` with no one-item page gets one appended (an old build placed it), up to `APP_PAGES_MAX`.
 */
export function reconcilePagesWithRefs(storedPages: readonly AppPage[], v1Refs: readonly AppRef[]): AppPage[] {
  const v1Keys = new Set(v1Refs.map(appRefKey));
  const out: AppPage[] = [];
  const presentKeys = new Set<string>();
  const seenIds = new Set<string>();

  for (const page of storedPages) {
    const ref = singleAppPageRef(page);
    if (ref !== null) {
      const key = appRefKey(ref);
      if (page.onMenu) {
        if (!v1Keys.has(key)) {
          continue;
        }
        presentKeys.add(key);
        seenIds.add(page.id);
        out.push(page);
        continue;
      }
      // Hidden (`onMenu: false`) one-item page: keep it untouched, or re-show it if an older build placed it.
      if (v1Keys.has(key) && !presentKeys.has(key)) {
        presentKeys.add(key);
        seenIds.add(page.id);
        out.push({ ...page, onMenu: true });
        continue;
      }
      seenIds.add(page.id);
      out.push(page);
      continue;
    }
    seenIds.add(page.id);
    out.push(page);
  }

  for (const ref of v1Refs) {
    const key = appRefKey(ref);
    if (presentKeys.has(key) || out.length >= APP_PAGES_MAX) {
      continue;
    }
    presentKeys.add(key);
    const id = uniquePageId(ref.name, seenIds);
    seenIds.add(id);
    out.push(singleAppPage(ref, { id, title: "" }));
  }

  return out;
}

/**
 * Syncs `pages` to a new ordered v1 `page` ref list (from `placeApp`/`unplaceApp`): preserves non-mirrored pages
 * (multi-item, empty, arc, view-pinned, `onMenu: false`) in place and updates/reorders the mirrored one-item pages to
 * match `nextRefs`.
 */
export function syncPagesFromRefs(currentPages: readonly AppPage[], nextRefs: readonly AppRef[]): AppPage[] {
  const nextKeys = new Set(nextRefs.map(appRefKey));
  const existingByKey = new Map<string, AppPage>();
  const usedIds = new Set<string>();

  type Slot = { mirrored: true } | { mirrored: false; page: AppPage };
  const slots: Slot[] = [];

  for (const page of currentPages) {
    const ref = singleAppPageRef(page);
    if (ref !== null) {
      const key = appRefKey(ref);
      if (page.onMenu) {
        if (!existingByKey.has(key)) {
          existingByKey.set(key, page);
        }
        slots.push({ mirrored: true });
        continue;
      }
      if (nextKeys.has(key) && !existingByKey.has(key)) {
        existingByKey.set(key, { ...page, onMenu: true });
        slots.push({ mirrored: true });
        continue;
      }
    }
    usedIds.add(page.id);
    slots.push({ mirrored: false, page });
  }

  const orderedMirrored: AppPage[] = [];
  const seenNext = new Set<string>();
  for (const ref of nextRefs) {
    const key = appRefKey(ref);
    if (seenNext.has(key)) {
      continue;
    }
    seenNext.add(key);
    const existing = existingByKey.get(key);
    if (existing) {
      usedIds.add(existing.id);
      orderedMirrored.push(existing);
    } else {
      const id = uniquePageId(ref.name, usedIds);
      usedIds.add(id);
      orderedMirrored.push(singleAppPage(ref, { id, title: "" }));
    }
  }

  const out: AppPage[] = [];
  let cursor = 0;
  for (const slot of slots) {
    if (!slot.mirrored) {
      if (out.length < APP_PAGES_MAX) {
        out.push(slot.page);
      }
    } else if (cursor < orderedMirrored.length && out.length < APP_PAGES_MAX) {
      out.push(orderedMirrored[cursor]);
      cursor += 1;
    }
  }
  while (cursor < orderedMirrored.length && out.length < APP_PAGES_MAX) {
    out.push(orderedMirrored[cursor]);
    cursor += 1;
  }
  return out;
}

/**
 * Fills any empty titles on upgraded or newly placed pages before writing so nothing ever stores `title: ""`.
 * Each empty title gets its app's manifest title (cut to 24 characters), or the page/item id if the app is missing.
 */
export function fillMissingPageTitles(
  pages: readonly AppPage[],
  resolveTitle?: (ref: AppRef) => string | undefined,
): AppPage[] {
  let changed = false;
  const next = pages.map((page) => {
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
  return changed ? next : [...pages];
}

export function pageItemWhatEqual(a: PageItemWhat, b: PageItemWhat): boolean {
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

/**
 * Returns items in `nextItems` with `scope: "site"` not already covered by an existing `scope: "site"` item with the
 * same `what` target. Used to gate non-owner site-scope writes behind an approval card and to log new/changed grants.
 */
export function newlySiteScopedItems(
  nextItems: readonly PageItem[],
  existingItems: readonly PageItem[] = [],
): PageItem[] {
  const existingSite = existingItems.filter((item) => item.scope === "site");
  return nextItems.filter(
    (item) => item.scope === "site" && !existingSite.some((prev) => pageItemWhatEqual(prev.what, item.what)),
  );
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

export function pagesEqual(a: readonly AppPage[], b: readonly AppPage[]): boolean {
  return a.length === b.length && a.every((page, i) => appPageEqual(page, b[i]));
}

/**
 * Looks up a stored page item by `(pageId, itemId)` and returns `{ pageId, itemId }` ONLY when the item exists,
 * targets `ref` (`what.kind === "app"` with matching app ref), and has `scope === "site"`. Pure: reads stored
 * pages only, never trusting any scope claim from a frame or request.
 */
export function findSiteWideAppItem(
  pages: readonly AppPage[],
  ref: AppRef,
  pageId: unknown,
  itemId: unknown,
): { pageId: string; itemId: string } | null {
  if (!isPageId(pageId) || !isPageId(itemId)) {
    return null;
  }
  const page = pages.find((entry) => entry.id === pageId);
  if (!page) {
    return null;
  }
  const item = page.items.find((entry) => entry.id === itemId);
  if (!item || item.scope !== "site" || item.what.kind !== "app" || !sameAppRef(item.what.ref, ref)) {
    return null;
  }
  return { pageId, itemId };
}
