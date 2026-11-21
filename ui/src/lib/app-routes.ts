/**
 * Where an Arc app is shown by address. Layer 1 has Arc's own apps only, each a page inside the app shell at
 * `/apps/arc/<name>`; a project's apps follow at `/apps/project/<projectId>/<name>`. The address carries the app's
 * name only: the instance the runtime mints for it is never shown or shared.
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

/**
 * The frame's address: the instance's `src`, with the page's own query passed on, so an app reads what it was opened
 * with (`?chat=<sessionKey>`) from its own location. The query is rebuilt, never pasted.
 */
export function appFrameSrc(src: string, pageSearch: string): string {
  const query = new URLSearchParams(pageSearch).toString();
  return query ? `${src}?${query}` : src;
}
