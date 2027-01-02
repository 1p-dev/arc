/**
 * Arc apps (private-repo/1p/plans/panels/ phase 4, part 1): a folder holding an `index.html` and an `app.json`
 * manifest, shown on the operator's menu as a Page, beside a chat as a Side panel tab, on the Dashboard as a tile, or
 * in a Window of its own.
 * "Arc app" keeps them apart from hosting's managed apps (`host-app`).
 *
 * Two sources: Arc's own starting points, shipped read-only in `runtime/assets/apps/`, and each project's `apps/`
 * folder in its default workspace. A ref names one app in one source and never becomes a path by itself
 * (`folders.ts` is the one place a ref turns into a directory).
 */

export const APP_SOURCES = ["arc", "project"] as const;
export type AppSource = (typeof APP_SOURCES)[number];

/**
 * Where an app can be placed. The operator's words: Page, Side panel, Dashboard, Window (its own URL, opened in a
 * separate browser window the operator can drag to any screen).
 */
export const APP_PLACES = ["page", "panel", "tile", "window"] as const;
export type AppPlace = (typeof APP_PLACES)[number];

/** One empty list per place, built from `APP_PLACES` so a new place needs no other edit. */
export function emptyPlaceLists<T>(): Record<AppPlace, T[]> {
  return Object.fromEntries(APP_PLACES.map((place) => [place, [] as T[]])) as Record<AppPlace, T[]>;
}

export type AppRef = { source: "arc"; name: string } | { source: "project"; projectId: string; name: string };

/** The most configurable pages an operator may keep on the menu or in the Pages list. */
export const APP_PAGES_MAX = 20;
/** The most tabs (items) one page may hold. */
export const APP_PAGE_ITEMS_MAX = 12;
/** Valid slug for a page id, item id, or app view id: URL segment shaped. */
export const APP_PAGE_ID_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
/** Maximum length of a page title, tab title, or manifest view title (one line, required). */
export const APP_PAGE_TITLE_MAX_CHARS = 24;

export const PAGE_ITEM_SCOPES = ["project", "site"] as const;
export type PageItemScope = (typeof PAGE_ITEM_SCOPES)[number];

/** Real main-app pages that can sit inside a configurable page as a tab (never rebuilt in a frame). */
export const ARC_PAGE_IDS = ["board", "dashboard"] as const;
export type ArcPageId = (typeof ARC_PAGE_IDS)[number];

export type ArcPageTarget = { kind: "arc"; page: ArcPageId };
export type AppPageItemTarget = { kind: "app"; ref: AppRef; view?: string };
export type PageItemWhat = ArcPageTarget | AppPageItemTarget;

export type PageItem = {
  id: string;
  title: string;
  scope: PageItemScope;
  what: PageItemWhat;
};

/** One configurable sidebar page: a named, ordered list of 0 or more items. */
export type AppPage = {
  id: string;
  title: string;
  icon?: string;
  onMenu: boolean;
  items: PageItem[];
};

export type AppManifestView = {
  id: string;
  title: string;
};

export type AppManifest = {
  name: string;
  title: string;
  description: string;
  places: AppPlace[];
  version?: string;
  icon?: string;
  views?: AppManifestView[];
};

/**
 * One row of the registry: an app that reads, or the problems that keep it from reading. `trust` says where it came
 * from: Arc's own apps (`arc`) and a project's (`project`) are both this installation's own and act as the operator's
 * own UI does, with no approval step (Frank's ruling, the plan repo D-1125-app-reach-in-org-view; A-1126-04). An app from
 * outside this installation, when there is such a source, is told apart in one place only, `appIsThisInstallations`
 * (`permissions/installation.ts`).
 */
export type AppEntry =
  | { ref: AppRef; key: string; ok: true; manifest: AppManifest; trust: AppSource; revision?: string }
  | { ref: AppRef; key: string; ok: false; problems: string[] };

/** A ref's stable key: `arc/<name>` or `project/<projectId>/<name>`. */
export function appRefKey(ref: AppRef): string {
  return ref.source === "arc" ? `arc/${ref.name}` : `project/${ref.projectId}/${ref.name}`;
}

export function sameAppRef(a: AppRef, b: AppRef): boolean {
  return appRefKey(a) === appRefKey(b);
}
