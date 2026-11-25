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

/**
 * The window's host-side parameter: the chat the tab it popped out of sat beside. Upper case, so a view (`app-view.ts`,
 * lower-case names only) can never carry it: the project the window opens in is read from this chat by the host, and
 * the app, which chooses its view, has no say in it.
 */
export const APP_WINDOW_HOST_CHAT = "Chat";

/**
 * An app's own window, at the view `query` (already read by `app-view.ts`), or null when the name is not an app's.
 * `hostChat` is the chat the host opened it for, put outside the view under `APP_WINDOW_HOST_CHAT`.
 */
export function arcAppWindowHref(name: string, query = "", hostChat?: string | null): string | null {
  if (!isAppName(name)) return null;
  const params = new URLSearchParams(query);
  params.delete(APP_WINDOW_HOST_CHAT);
  if (hostChat) params.set(APP_WINDOW_HOST_CHAT, hostChat);
  const search = params.toString();
  // The trailing slash puts the window inside its app's install scope (`/apps/window/arc/<name>/`, runtime
  // apps/app-install.ts), and keeps `arc-live`'s scope off `arc-live-two`'s window.
  return `${APP_PAGE_PREFIX}/window/arc/${name}/${search ? `?${search}` : ""}`;
}

/**
 * Where the runtime serves an Arc app's own web manifest (runtime apps/app-install.ts), which the app's window names so
 * that the browser installs that app, scoped to its window, and not the whole of Arc. Null when the name is not an app's.
 */
export function arcAppManifestHref(name: string): string | null {
  return isAppName(name) ? `/__apps__/arc/${name}/manifest.webmanifest` : null;
}

/** A window's address as the window reads it: the host's chat, and the view alone, which is all the app is given. */
export function splitAppWindowSearch(search: string): { hostChat: string | null; view: string } {
  const params = new URLSearchParams(search);
  const hostChat = params.get(APP_WINDOW_HOST_CHAT);
  params.delete(APP_WINDOW_HOST_CHAT);
  return { hostChat: hostChat ? hostChat : null, view: params.toString() };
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
