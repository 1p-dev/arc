/**
 * Arc apps (private-repo/1p/plans/panels/ phase 4, part 1): a folder holding an `index.html` and an `app.json`
 * manifest, shown on the operator's menu as a Page, beside a chat as a Side panel tab, or on the Dashboard as a tile.
 * "Arc app" keeps them apart from hosting's managed apps (`host-app`).
 *
 * Two sources: Arc's own starting points, shipped read-only in `runtime/assets/apps/`, and each project's `apps/`
 * folder in its default workspace. A ref names one app in one source and never becomes a path by itself
 * (`folders.ts` is the one place a ref turns into a directory).
 */

export const APP_SOURCES = ["arc", "project"] as const;
export type AppSource = (typeof APP_SOURCES)[number];

/** Where an app can be placed. The operator's words: Page, Side panel, Dashboard. */
export const APP_PLACES = ["page", "panel", "tile"] as const;
export type AppPlace = (typeof APP_PLACES)[number];

export type AppRef = { source: "arc"; name: string } | { source: "project"; projectId: string; name: string };

export type AppManifest = {
  name: string;
  title: string;
  description: string;
  places: AppPlace[];
  methods: string[];
  version?: string;
  icon?: string;
};

/**
 * One row of the registry: an app that reads, or the problems that keep it from reading. `trust` says where it came
 * from and grants nothing: every app, Arc's own included, starts with no access and asks the operator once (part 2).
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
