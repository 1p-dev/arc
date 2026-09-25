/**
 * HTTP handler for `/__branding__/*`. Serves the materialised assets from the
 * branding dir, with a generated fallback so a missing file never 404s a
 * favicon or returns HTML for a manifest.
 *
 * The favicon-404 / manifest-as-HTML symptom seen in the wild is the request
 * falling through to the SPA static server (it returns index.html for unknown
 * paths) when the `__branding__` route isn't reached. The fix is twofold: the
 * route must be registered ahead of the static fallback, and the handler must
 * always return a valid asset (never a bare 404 for a known asset name) so a
 * browser `<link rel="icon">` / `<link rel="manifest">` request — which loads
 * without the runtime bearer token — still gets something parseable.
 *
 * branding/ stays decoupled from site-settings: the caller injects a reader
 * that yields the small BrandMeta this handler needs.
 */
import * as fs from "fs/promises";
import type { ServerResponse } from "http";
import { fallbackIconSvg, ogSvg } from "./defaults.js";
import { buildWebManifest } from "./manifest.js";
import { brandingFile } from "./paths.js";
import { ICO_FILE, ICONS, MANIFEST_FILE, MASTER_FILE, TOPBAR_LOGO_FILE } from "./spec.js";

export interface BrandMeta {
  siteName: string;
  siteDescription: string;
  accentColor?: string;
  /** The header's colour, which the manifest's theme and background colours follow. */
  topbarColor?: string;
  /** Cache-busting version (brand updatedAt). */
  version: number;
  /** Whether a custom logo has been materialised. */
  hasLogo: boolean;
  /** Whether square favicon/PWA derivatives have been materialised. */
  hasIconAssets: boolean;
  /** Client-shaped settings echoed at `settings.json` — `has*` flags, no image
   *  dataURLs (this route is unauthenticated; the login screen reads it). */
  settingsJson?: unknown;
}

export type BrandMetaReader = () => Promise<BrandMeta>;

const RASTER_FILES = new Set<string>([MASTER_FILE, ...ICONS.map((i) => i.file)]);

// Standalone hosted PNGs that have NO generated fallback: the topbar wordmark.
// Unlike the logo rasters (which fall back to a generated initial icon so a
// favicon request never 404s), it must 404 when absent so the UI's own
// fallback runs (topbar wordmark -> site logo). The operator's avatar used to
// be here as `user-avatar.png`; it is their contact card's picture now, and a
// request for the old name is the plain 404 at the end of the handler.
const STANDALONE_FILES = new Set<string>([TOPBAR_LOGO_FILE]);

function send(res: ServerResponse, status: number, body: string | Buffer, headers: Record<string, string>): void {
  res.writeHead(status, { "Access-Control-Allow-Origin": "*", ...headers });
  res.end(body);
}

function cacheHeaders(version: number, contentType: string): Record<string, string> {
  return {
    "Content-Type": contentType,
    "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
    ETag: `"branding-${version}"`,
  };
}

async function readFileOrNull(file: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(file);
  } catch {
    return null;
  }
}

export function createBrandingHttpHandler(stateDir: string, readMeta: BrandMetaReader) {
  return async function brandingHttpHandler(req: any, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!url.pathname.startsWith("/__branding__")) {
      return false;
    }

    if (req.method === "OPTIONS") {
      send(res, 204, "", {
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      });
      return true;
    }

    const pathName = url.pathname.replace(/^\/__branding__\/?/, "") || "settings.json";
    const meta = await readMeta();

    if (pathName === "settings.json") {
      send(res, 200, JSON.stringify({ settings: meta.settingsJson ?? {} }), {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      return true;
    }

    if (pathName === MANIFEST_FILE) {
      // Prefer the materialised file; fall back to a freshly built manifest so
      // this endpoint always returns valid JSON even before the first generate.
      const onDisk = await readFileOrNull(brandingFile(stateDir, MANIFEST_FILE));
      const body =
        onDisk ??
        Buffer.from(
          JSON.stringify(
            buildWebManifest({
              siteName: meta.siteName,
              siteDescription: meta.siteDescription,
              themeColor: meta.topbarColor,
              version: meta.version,
              hasIconAssets: meta.hasIconAssets,
            }),
          ),
        );
      send(res, 200, body, cacheHeaders(meta.version, "application/manifest+json"));
      return true;
    }

    if (pathName === "og.svg") {
      const logoHref = meta.hasLogo
        ? `/__branding__/${MASTER_FILE}?v=${meta.version}`
        : `data:image/svg+xml,${encodeURIComponent(fallbackIconSvg(meta.siteName))}`;
      send(res, 200, ogSvg(meta.siteName, meta.siteDescription, logoHref), cacheHeaders(meta.version, "image/svg+xml"));
      return true;
    }

    if (pathName === "favicon.svg" || pathName === "icon.svg") {
      send(res, 200, fallbackIconSvg(meta.siteName), cacheHeaders(meta.version, "image/svg+xml"));
      return true;
    }

    if (pathName === ICO_FILE) {
      const onDisk = await readFileOrNull(brandingFile(stateDir, ICO_FILE));
      if (onDisk) {
        send(res, 200, onDisk, cacheHeaders(meta.version, "image/x-icon"));
        return true;
      }
      // No materialised .ico (no site icon, or generated where sharp was absent) —
      // fall back to the generated SVG so the request still gets a valid image.
      send(res, 200, fallbackIconSvg(meta.siteName), cacheHeaders(meta.version, "image/svg+xml"));
      return true;
    }

    if (STANDALONE_FILES.has(pathName)) {
      const onDisk = await readFileOrNull(brandingFile(stateDir, pathName));
      if (onDisk) {
        send(res, 200, onDisk, cacheHeaders(meta.version, "image/png"));
        return true;
      }
      // No materialised asset — 404 (no logo/initials fallback) so the UI falls
      // through to its own chain (Gravatar/initials for the avatar, site logo
      // for the topbar wordmark).
      send(res, 404, "not found", { "Content-Type": "text/plain", "Cache-Control": "no-store" });
      return true;
    }

    if (RASTER_FILES.has(pathName)) {
      const onDisk = await readFileOrNull(brandingFile(stateDir, pathName));
      if (onDisk) {
        send(res, 200, onDisk, cacheHeaders(meta.version, "image/png"));
        return true;
      }
      // No materialised display/derivative asset — serve the generated initial
      // so the browser still gets a valid image instead of a 404.
      send(res, 200, fallbackIconSvg(meta.siteName), cacheHeaders(meta.version, "image/svg+xml"));
      return true;
    }

    send(res, 404, "not found", { "Content-Type": "text/plain", "Cache-Control": "no-store" });
    return true;
  };
}
