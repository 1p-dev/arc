/**
 * Where an Arc app is shown by address. Layer 1 has Arc's own apps only, each a page inside the app shell at
 * `/apps/arc/<name>`, and a window of its own with no shell at `/apps/window/arc/<name>` (the pop-out); a project's
 * apps follow at `/apps/project/<projectId>/<name>`. The address carries the app's name and the view it shows (its
 * query) only: the instance the runtime mints for it is never shown or shared.
 */

export const APP_PAGE_PREFIX = "/apps";

/** An app's name as the runtime's manifest allows it (`APP_NAME_PATTERN`); the runtime checks it again on every call. */
const APP_NAME = /^[a-z][a-z0-9-]{0,39}$/;

export function isAppName(value: unknown): value is string {
  return typeof value === "string" && APP_NAME.test(value);
}

/** The page for one of Arc's own apps, or null when the name is not an app's. */
export function arcAppPageHref(name: string): string | null {
  return isAppName(name) ? `${APP_PAGE_PREFIX}/arc/${name}` : null;
}

/** An app's own window, at the view `query` (already read by `app-view.ts`), or null when the name is not an app's. */
export function arcAppWindowHref(name: string, query = ""): string | null {
  if (!isAppName(name)) return null;
  const search = new URLSearchParams(query).toString();
  return `${APP_PAGE_PREFIX}/window/arc/${name}${search ? `?${search}` : ""}`;
}

/** The features an app's window opens with: a window of its own, not a tab, sized for the map. */
export const APP_WINDOW_FEATURES = "popup,width=1200,height=800";

/**
 * The frame's address: the instance's `src`, with the page's own query passed on, so an app reads what it was opened
 * with (`?chat=<sessionKey>`) from its own location. The query is rebuilt, never pasted.
 */
export function appFrameSrc(src: string, pageSearch: string): string {
  const query = new URLSearchParams(pageSearch).toString();
  return query ? `${src}?${query}` : src;
}
