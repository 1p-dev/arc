/**
 * An app tab's source: one of Arc's own apps, shown live beside the chat in its sandboxed frame (the org view's part
 * 1, T-e88024a710e7). Layer 1 opens Arc's own apps only; a project's app opens once the person has approved it, which
 * is layer 3, so a tab names an Arc app by its name alone (`appName`).
 *
 * The tab only names the app. The page that draws it opens the app itself, on its own connection
 * (`apps.session.mint`), so a tab authorises nothing: the runtime checks again when the page mints, as it does for a
 * page or a window.
 */

import { APP_NAME_PATTERN } from "../apps/manifest.js";
import { getApp } from "../apps/registry.js";
import type { AppEntry, AppRef } from "../apps/types.js";
import type { PanelRefusal } from "./state.js";
import type { PanelAppSource } from "./types.js";

/** Its place in the manifest: an app is opened in a tab only when it says it is made for one. */
export const APP_PANEL_PLACE = "panel";

export type AppTabDeps = { getApp?: (ref: AppRef) => Promise<AppEntry | null> };

function refuse(code: string, message: string): PanelRefusal {
  return { ok: false, code, message };
}

/** A view's query: name=value pairs of plain words, at most 512 characters, as an app reads its own view. */
const APP_QUERY =
  /^(?:[a-z][a-zA-Z0-9_-]{0,31}=[^&=\s\u0000-\u001f\u007f]{0,200})(?:&[a-z][a-zA-Z0-9_-]{0,31}=[^&=\s\u0000-\u001f\u007f]{0,200}){0,15}$/;

/**
 * The shape: `{ appName, query? }`, an app's name as its manifest allows it, and the view to open at: one of its tabs
 * alone (`tab=decisions&single=1`) where the person chose that (`apps/panel-view.ts`). The page still checks the view
 * as it checks any view an app sends; the app reads it as its own address's query.
 */
export function parseAppTabSource(raw: Record<string, unknown>): { ok: true; source: PanelAppSource } | PanelRefusal {
  const appName = raw.appName;
  if (typeof appName !== "string" || !APP_NAME_PATTERN.test(appName)) {
    return refuse("invalid_source", "An app tab needs appName, the name of one of Arc's own apps (apps list).");
  }
  const query = raw.query;
  if (query === undefined || query === "") {
    return { ok: true, source: { appName } };
  }
  if (typeof query !== "string" || query.length > 512 || !APP_QUERY.test(query)) {
    return refuse(
      "invalid_source",
      "An app tab's query is name=value pairs joined by &, such as tab=decisions&single=1.",
    );
  }
  return { ok: true, source: { appName, query } };
}

/** The app is there, reads, and is made for a side panel. */
export async function resolveAppTabSource(
  source: PanelAppSource,
  deps: AppTabDeps = {},
): Promise<{ ok: true; source: PanelAppSource } | PanelRefusal> {
  const entry = await (deps.getApp ?? getApp)({ source: "arc", name: source.appName });
  if (!entry) {
    return refuse("app_not_found", `There is no app ${source.appName}.`);
  }
  if (!entry.ok) {
    return refuse("invalid_app", `The app ${source.appName} does not read.`);
  }
  if (!entry.manifest.places.includes(APP_PANEL_PLACE)) {
    return refuse("app_not_for_panel", `The app ${source.appName} is not made to open in a side panel.`);
  }
  return { ok: true, source: { appName: source.appName, ...(source.query ? { query: source.query } : {}) } };
}

/** An Arc app page's address: `/apps/arc/<name>`, on this site or as an absolute address of it. */
const ARC_APP_PAGE = /^\/apps\/arc\/([a-z][a-z0-9-]{0,39})\/?$/;

/**
 * The app tab a URL tab of an Arc app's own page stands for, or null for any other address. The page is the Control
 * UI, which no frame may hold (`X-Frame-Options: DENY`, `gateway/control-ui.ts`, and rightly: it is the operator's
 * page), so a side panel asked to show it shows the app itself, in its own sandboxed frame, as an app tab (A-1123-01:
 * "can we put the live app in the side panel preview", Frank, 25 Nov 2026, 10:49). The path names the app: an absolute
 * address names its host for the browser, and the app opened is always this installation's own. Its query is the
 * app's view, kept on the tab.
 */
export function appTabForUrl(raw: unknown): PanelAppSource | null {
  if (typeof raw !== "string" || raw.length > 2048) {
    return null;
  }
  let path: string;
  let query: string;
  try {
    const parsed = new URL(raw, "http://same-site.invalid");
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    path = parsed.pathname;
    query = parsed.search.slice(1);
  } catch {
    return null;
  }
  const name = ARC_APP_PAGE.exec(path)?.[1];
  if (!name) {
    return null;
  }
  // The page's query is the app's view (`?tab=organization&single=1`): kept when it reads as one, dropped otherwise.
  return query && query.length <= 512 && APP_QUERY.test(query) ? { appName: name, query } : { appName: name };
}
