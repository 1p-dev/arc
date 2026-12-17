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

export type AppManifest = {
  name: string;
  title: string;
  description: string;
  places: AppPlace[];
  version?: string;
  icon?: string;
};

/**
 * One row of the registry: an app that reads, or the problems that keep it from reading. `trust` says where it came
 * from: Arc's own apps (`arc`) and a project's (`project`) are both this installation's own and act as the operator's
 * own UI does, with no approval step (Frank's ruling, the plan repo D-1125-app-reach-in-org-view; A-1126-04). An app from
 * outside this installation, when there is such a source, is told apart in one place only, `appIsThisInstallations`
 * (`permissions/installation.ts`).
 */
export type AppEntry =
  | { ref: AppRef; key: string; ok: true; manifest: AppManifest; trust: AppSource }
  | { ref: AppRef; key: string; ok: false; problems: string[] };

/** A ref's stable key: `arc/<name>` or `project/<projectId>/<name>`. */
export function appRefKey(ref: AppRef): string {
  return ref.source === "arc" ? `arc/${ref.name}` : `project/${ref.projectId}/${ref.name}`;
}

export function sameAppRef(a: AppRef, b: AppRef): boolean {
  return appRefKey(a) === appRefKey(b);
}
