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

/** The shape: `{ appName }`, an app's name as its manifest allows it. */
export function parseAppTabSource(raw: Record<string, unknown>): { ok: true; source: PanelAppSource } | PanelRefusal {
  const appName = raw.appName;
  if (typeof appName !== "string" || !APP_NAME_PATTERN.test(appName)) {
    return refuse("invalid_source", "An app tab needs appName, the name of one of Arc's own apps (apps list).");
  }
  return { ok: true, source: { appName } };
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
  return { ok: true, source: { appName: source.appName } };
}
