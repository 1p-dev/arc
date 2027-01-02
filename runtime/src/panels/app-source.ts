/**
 * An app tab's source: an app of this installation, shown live beside the chat in its sandboxed frame (the org view's
 * part 1, T-e88024a710e7): one of Arc's own by its name alone (`appName`), or a project's by its name and project
 * (`projectId`), which opens as Arc's own do, with no approval step (A-1126-04; Frank's ruling, the plan repo
 * D-1125-app-reach-in-org-view).
 *
 * The tab only names the app. The page that draws it opens the app itself, on its own connection
 * (`apps.session.mint`), so a tab authorises nothing: the runtime checks again when the page mints, as it does for a
 * page or a window.
 */

import { APP_NAME_PATTERN } from "../apps/manifest.js";
import { readProjectId } from "../apps/placements.js";
import { getApp } from "../apps/registry.js";
import type { AppEntry, AppRef } from "../apps/types.js";
import type { PanelRefusal } from "./state.js";
import type { PanelAppSource } from "./types.js";

/** Its place in the manifest: an app is opened in a tab only when it says it is made for one. */
export const APP_PANEL_PLACE = "panel";

export type AppTabDeps = {
  getApp?: (ref: AppRef) => Promise<AppEntry | null>;
  /** The chat's own project id, for resolving an app by name alone when no projectId is given. */
  chatProjectId?: string | null;
};

function refuse(code: string, message: string): PanelRefusal {
  return { ok: false, code, message };
}

/** A view's query: name=value pairs of plain words, at most 512 characters, as an app reads its own view. */
const APP_QUERY =
  /^(?:[a-z][a-zA-Z0-9_-]{0,31}=[^&=\s\p{Cc}]{0,200})(?:&[a-z][a-zA-Z0-9_-]{0,31}=[^&=\s\p{Cc}]{0,200}){0,15}$/u;

/**
 * The shape: `{ appName, query? }`, an app's name as its manifest allows it, and the view to open at: one of its tabs
 * alone (`tab=decisions&single=1`) where the person chose that (`apps/panel-view.ts`). The page still checks the view
 * as it checks any view an app sends; the app reads it as its own address's query.
 */
export function parseAppTabSource(raw: Record<string, unknown>): { ok: true; source: PanelAppSource } | PanelRefusal {
  const appName = raw.appName;
  if (typeof appName !== "string" || !APP_NAME_PATTERN.test(appName)) {
    return refuse(
      "invalid_source",
      "An app tab needs appName, the name of an app (apps list), and projectId for a project's app.",
    );
  }
  // A project's app names its project; an id in any other shape than the store's is refused, never taken as Arc's.
  let project: { projectId?: string } = {};
  if (raw.projectId !== undefined) {
    const projectId = readProjectId(raw.projectId);
    if (!projectId) {
      return refuse("invalid_source", "An app tab's projectId is the id of the project whose app it is.");
    }
    project = { projectId };
  }
  const query = raw.query;
  if (query === undefined || query === "") {
    return { ok: true, source: { appName, ...project } };
  }
  if (typeof query !== "string" || query.length > 512 || !APP_QUERY.test(query)) {
    return refuse(
      "invalid_source",
      "An app tab's query is name=value pairs joined by &, such as tab=decisions&single=1.",
    );
  }
  return { ok: true, source: { appName, ...project, query } };
}

/** The app is there, reads, and is made for a side panel. */
export async function resolveAppTabSource(
  source: PanelAppSource,
  deps: AppTabDeps = {},
): Promise<{ ok: true; source: PanelAppSource } | PanelRefusal> {
  const readApp = deps.getApp ?? getApp;
  const chatProjectId = deps.chatProjectId ? readProjectId(deps.chatProjectId) : null;
  let projectId = source.projectId;
  let entry: AppEntry | null;
  if (projectId) {
    entry = await readApp({ source: "project", projectId, name: source.appName });
  } else {
    const projectEntry = chatProjectId
      ? await readApp({ source: "project", projectId: chatProjectId, name: source.appName })
      : null;
    const arcEntry = await readApp({ source: "arc", name: source.appName });
    if (projectEntry && arcEntry && chatProjectId) {
      return refuse(
        "ambiguous_app",
        `Both this project (${chatProjectId}) and Arc have an app named ${source.appName}. Ask which one to open: pass projectId "${chatProjectId}" for this project's app, or open kind "url" with "/apps/arc/${source.appName}" for Arc's.`,
      );
    }
    if (projectEntry && chatProjectId) {
      projectId = chatProjectId;
      entry = projectEntry;
    } else {
      entry = arcEntry;
    }
  }
  if (!entry) {
    return refuse(
      "app_not_found",
      `There is no app ${source.appName}. Use apps list to see this project's apps and Arc's own.`,
    );
  }
  if (!entry.ok) {
    return refuse("invalid_app", `The app ${source.appName} does not read.`);
  }
  if (!entry.manifest.places.includes(APP_PANEL_PLACE)) {
    return refuse("app_not_for_panel", `The app ${source.appName} is not made to open in a side panel.`);
  }
  return {
    ok: true,
    source: {
      appName: source.appName,
      ...(projectId ? { projectId } : {}),
      ...(source.query ? { query: source.query } : {}),
    },
  };
}

/** An Arc app page's address: `/apps/arc/<name>`, on this site or as an absolute address of it. */
const ARC_APP_PAGE = /^\/apps\/arc\/([a-z][a-z0-9-]{0,39})\/?$/;
/** A project app's page: `/apps/project/<projectId>/<name>` (the project id is checked as the store's shape after). */
const PROJECT_APP_PAGE = /^\/apps\/project\/([^/]{1,128})\/([a-z][a-z0-9-]{0,39})\/?$/;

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
  let app: { appName: string; projectId?: string } | null = null;
  const arc = ARC_APP_PAGE.exec(path);
  if (arc) {
    app = { appName: arc[1] };
  } else {
    const project = PROJECT_APP_PAGE.exec(path);
    const projectId = project ? readProjectId(project[1]) : null;
    if (project && projectId) {
      app = { appName: project[2], projectId };
    }
  }
  if (!app) {
    return null;
  }
  // The page's query is the app's view (`?tab=organization&single=1`): kept when it reads as one, dropped otherwise.
  return query && query.length <= 512 && APP_QUERY.test(query) ? { ...app, query } : app;
}
