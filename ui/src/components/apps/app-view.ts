import { APP_PORT_KINDS, APP_THEME_MODES, type AppThemeMode } from "./app-frame-protocol";

/**
 * What an app shows now, as the query its own address would carry (`?chat=<key>&tab=organization`): the app says it
 * with `{ t: "view", query }`, and its host keeps it where that place keeps state (a panel tab's saved view, the
 * window's own address), so a reload, a hidden tab and a pop-out come back to the same view.
 *
 * The query is the app's own words, so it is read strictly and rebuilt, never pasted: at most `APP_VIEW_MAX_PARAMS`
 * names of plain characters, each value plain text of at most `APP_VIEW_VALUE_MAX_CHARS`. It goes only onto the app's
 * own frame address and its window route, both of which the page builds itself (`lib/app-routes.ts`).
 */

export const APP_VIEW_MAX_CHARS = 1024;
export const APP_VIEW_MAX_PARAMS = 12;
export const APP_VIEW_VALUE_MAX_CHARS = 512;
const PARAM_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
/** Declared view slug, matching the runtime's `APP_PAGE_ID_PATTERN`. */
const COUNT_VIEW_NAME = /^[a-z][a-z0-9-]{0,39}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** A query as this page will keep it, rebuilt; null when it is not one. The empty query is a view too: the default. */
export function readAppViewQuery(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > APP_VIEW_MAX_CHARS) return null;
  const params = new URLSearchParams(raw.startsWith("?") ? raw.slice(1) : raw);
  const out = new URLSearchParams();
  let count = 0;
  for (const [name, value] of params) {
    count += 1;
    if (count > APP_VIEW_MAX_PARAMS || !PARAM_NAME.test(name) || value.length > APP_VIEW_VALUE_MAX_CHARS || CONTROL.test(value)) return null;
    out.append(name, value);
  }
  return out.toString();
}

/** The query a `{ t: "view", query }` message carries, or null when the message is not exactly that. */
export function readAppViewMessage(data: unknown): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const message = data as Record<string, unknown>;
  if (message.t !== APP_PORT_KINDS.view || Object.keys(message).length !== 2) return null;
  return readAppViewQuery(message.query);
}

/** The view and count a `{ t: "count", view, n }` message carries, or null when the message is not exactly that. */
export function readAppCountMessage(data: unknown): { view: string; n: number } | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const message = data as Record<string, unknown>;
  if (message.t !== APP_PORT_KINDS.count || Object.keys(message).length !== 3) return null;
  const { view, n } = message;
  if (typeof view !== "string" || !COUNT_VIEW_NAME.test(view)) return null;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return null;
  return { view, n };
}

/** Whether a message is exactly `{ t: "popout" }`. */
export function isAppPopoutMessage(data: unknown): boolean {
  return Boolean(data) && typeof data === "object" && !Array.isArray(data) && (data as { t?: unknown }).t === APP_PORT_KINDS.popout && Object.keys(data as object).length === 1;
}

/** Arc's look as the frame is told it: the theme the person chose, as resolved. */
export function appThemeMode(resolvedTheme: string | undefined): AppThemeMode {
  return resolvedTheme === "dark" ? APP_THEME_MODES[1] : APP_THEME_MODES[0];
}
