/**
 * Install one of Arc's own apps as an app of its own (A-1124-17; Frank, 24 Nov 2026: "i want to install apps on the PC
 * / mac soon as PWAs"; 25 Nov 15:00: "install app" in the app menu). Each Arc app gets a web manifest and an icon,
 * scoped to its window's address (`/apps/window/arc/<name>/`, the window place's page in the web UI), so the browser
 * installs it as that app ("Live arc"), not as the whole of Arc, whose own manifest (`branding/manifest.ts`) is scoped
 * to `/`: the most specific scope wins.
 *
 * Served without the bearer token, as a browser loads a manifest and its icons (`/__apps__/arc/<name>/...`). It names
 * only Arc's own apps (source `arc`), only by a name the catalogue's own check passes (`isAppName`), and only an app
 * the catalogue reads (`getApp`); anything else is a 404. The app's title and description reach the manifest through
 * the JSON writer, and the icon's letter through the XML escaper, never as text spliced into either.
 *
 * Installing changes nothing about trust: the installed app is the same window page on Arc's own origin, which mints a
 * fresh app credential over its own device connection on every start (`apps/app-session-rpc.ts`), and keeps none.
 */

import type { ServerResponse } from "node:http";
import { escapeXml } from "../branding/defaults.js";
import { DEFAULT_THEME_COLOR } from "../branding/spec.js";
import { isAppName } from "./manifest.js";
import { getApp } from "./registry.js";
import type { AppManifest } from "./types.js";

/** The route's own prefix: everything under it is answered here, a 404 for anything it does not serve. */
export const APP_INSTALL_ROUTE = "/__apps__";
export const APP_INSTALL_PREFIX = `${APP_INSTALL_ROUTE}/arc/`;
export const APP_INSTALL_MANIFEST_FILE = "manifest.webmanifest";
export const APP_INSTALL_ICON_FILE = "icon.svg";

/** The window page's address for an Arc app, with the trailing slash its manifest scope needs (`ui/src/lib/app-routes.ts`). */
export function appWindowScope(name: string): string {
  return `/apps/window/arc/${name}/`;
}

/** Where an Arc app's manifest is served. */
export function appManifestHref(name: string): string {
  return `${APP_INSTALL_PREFIX}${name}/${APP_INSTALL_MANIFEST_FILE}`;
}

/**
 * The web manifest for one Arc app: its title and description, standalone, and its window's address as the id, the
 * start and the scope. A trailing slash on the scope, so `arc-live` never claims `arc-live-two`'s window.
 */
export function buildAppWebManifest(
  manifest: Pick<AppManifest, "name" | "title" | "description">,
): Record<string, unknown> {
  const scope = appWindowScope(manifest.name);
  return {
    id: scope,
    name: manifest.title,
    short_name: manifest.title,
    description: manifest.description,
    start_url: scope,
    scope,
    display: "standalone",
    background_color: DEFAULT_THEME_COLOR,
    theme_color: DEFAULT_THEME_COLOR,
    icons: [
      {
        src: `${APP_INSTALL_PREFIX}${manifest.name}/${APP_INSTALL_ICON_FILE}`,
        sizes: "any",
        type: "image/svg+xml",
        purpose: "any",
      },
    ],
  };
}

/** The app's icon until an app can carry one of its own: the first letter of its title, as Arc's own generated icon is drawn. */
export function appIconSvg(title: string): string {
  const letter = (Array.from(title.trim())[0] ?? "A").toUpperCase();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="#262523"/><text x="256" y="372" font-family="system-ui,-apple-system,'Helvetica Neue',Arial,sans-serif" font-weight="700" font-size="320" text-anchor="middle" fill="#FCFCFA">${escapeXml(letter)}</text></svg>`;
}

type AppReader = (name: string) => Promise<AppManifest | null>;

const readArcApp: AppReader = async (name) => {
  const entry = await getApp({ source: "arc", name });
  return entry && entry.ok ? entry.manifest : null;
};

function send(res: ServerResponse, status: number, body: string, headers: Record<string, string>): void {
  res.writeHead(status, { "X-Content-Type-Options": "nosniff", ...headers });
  res.end(body);
}

/** The `/__apps__/arc/<name>/manifest.webmanifest` and `.../icon.svg` route. */
export function createAppInstallHttpHandler(readApp: AppReader = readArcApp) {
  return async function appInstallHttpHandler(
    req: { url?: string; method?: string },
    res: ServerResponse,
  ): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://localhost");
    // path-comparison-allow: URL route match on a request pathname, not file-system containment
    if (url.pathname !== APP_INSTALL_ROUTE && !url.pathname.startsWith(`${APP_INSTALL_ROUTE}/`)) {
      return false;
    }
    const notFound = () => {
      send(res, 404, "Not found", { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      return true;
    };
    if (!url.pathname.startsWith(APP_INSTALL_PREFIX)) {
      return notFound();
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      send(res, 405, "Method not allowed", { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" });
      return true;
    }
    const parts = url.pathname.slice(APP_INSTALL_PREFIX.length).split("/");
    if (parts.length !== 2) {
      return notFound();
    }
    const [name, file] = parts;
    if (!isAppName(name) || (file !== APP_INSTALL_MANIFEST_FILE && file !== APP_INSTALL_ICON_FILE)) {
      return notFound();
    }
    let app: AppManifest | null;
    try {
      app = await readApp(name);
    } catch {
      app = null;
    }
    if (!app || app.name !== name) {
      return notFound();
    }
    const fresh = { "Cache-Control": "no-cache" };
    if (file === APP_INSTALL_MANIFEST_FILE) {
      send(res, 200, req.method === "HEAD" ? "" : JSON.stringify(buildAppWebManifest(app)), {
        "Content-Type": "application/manifest+json; charset=utf-8",
        ...fresh,
      });
    } else {
      send(res, 200, req.method === "HEAD" ? "" : appIconSvg(app.title), {
        "Content-Type": "image/svg+xml",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
        ...fresh,
      });
    }
    return true;
  };
}
