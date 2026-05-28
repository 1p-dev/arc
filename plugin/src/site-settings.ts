import * as fs from "fs/promises";
import * as path from "path";
import type { ServerResponse } from "http";

const DEFAULT_SITE_SETTINGS: SiteSettings = {
  siteName: "Easy",
  siteDescription: "AI agent orchestration platform",
  userName: "User",
};

const MAX_LOGO_DATA_URL_CHARS = 3_000_000;

export interface SiteSettings {
  siteName: string;
  siteDescription: string;
  userName: string;
  siteLogoDataUrl?: string;
  /** Light-on-dark wordmark for the navy topbar. Falls back to
   *  siteLogoDataUrl on the topbar when unset. */
  topbarLogoDataUrl?: string;
  /** Operator-chosen topbar background colour (hex, hsl, etc).
   *  Falls back to the brand navy when unset. */
  topbarColor?: string;
  /** Operator-chosen accent colour. Applied at runtime as a CSS
   *  variable override on `--brand-icon`, so every highlight
   *  surface (pills, sidebar nav icons, the right-panel toggle,
   *  the voice button, sparkle icons) follows the operator's
   *  brand instead of the default indigo #5354D8. Falls back to
   *  the figma-token default when unset. */
  accentColor?: string;
  /** Manual override for the topbar icon / text colour. UI plumbs this
   *  through as a hex; the client reads it via the `--topbar-icon-color`
   *  CSS variable so the frosted search box and Notes / Inbox / Jobs
   *  buttons render with the operator's chosen colour instead of the
   *  auto-contrast `--foreground` derived from the topbar luminance. */
  topbarIconColor?: string;
  /** Signed-in user's avatar — distinct from the brand logo. */
  userAvatarDataUrl?: string;
  /** Role/title shown under the user's name in the sidebar card. */
  userRole?: string;
  brandingCompletedAt?: string;
  updatedAt?: number;
}

type GatewayApi = {
  registerGatewayMethod: (method: string, handler: (ctx: any) => any) => void;
  logger?: { warn?: (message: string) => void };
};

function pluginStatePath(stateDir: string): string {
  return path.join(stateDir, "plugin-state.json");
}

function siteSettingsPath(stateDir: string): string {
  return path.join(stateDir, "site-settings.json");
}

async function readPluginState(stateDir: string): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await fs.readFile(pluginStatePath(stateDir), "utf-8"));
  } catch {
    return {};
  }
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(value, null, 2) + "\n", "utf-8");
  await fs.rename(tmpPath, filePath);
}

async function readSiteSettingsFile(stateDir: string): Promise<SiteSettings | null> {
  try {
    return normaliseSiteSettings(JSON.parse(await fs.readFile(siteSettingsPath(stateDir), "utf-8")));
  } catch {
    return null;
  }
}

function cleanString(value: unknown, fallback: string, maxLength: number): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, maxLength);
}

function cleanOptionalString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

function cleanLogoDataUrl(value: unknown): string | undefined {
  const logo = cleanOptionalString(value, MAX_LOGO_DATA_URL_CHARS);
  if (!logo) return undefined;
  if (!/^data:image\/(png|webp|jpeg|jpg|svg\+xml);base64,/i.test(logo)) return undefined;
  return logo;
}

function cleanTopbarColor(value: unknown): string | undefined {
  // Accept any short-ish CSS colour string. The UI sends a 7-char hex
  // from the native <input type="color"> by default, but a tenant might
  // paste in an hsl()/rgb() literal from a brand guide.
  return cleanOptionalString(value, 64);
}

function normaliseSiteSettings(raw: unknown): SiteSettings {
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const settings: SiteSettings = {
    siteName: cleanString(value.siteName, DEFAULT_SITE_SETTINGS.siteName, 80),
    siteDescription: cleanString(value.siteDescription, DEFAULT_SITE_SETTINGS.siteDescription, 240),
    userName: cleanString(value.userName, DEFAULT_SITE_SETTINGS.userName, 80),
  };
  const logo = cleanLogoDataUrl(value.siteLogoDataUrl);
  if (logo) settings.siteLogoDataUrl = logo;
  const topbarLogo = cleanLogoDataUrl(value.topbarLogoDataUrl);
  if (topbarLogo) settings.topbarLogoDataUrl = topbarLogo;
  const topbarColor = cleanTopbarColor(value.topbarColor);
  if (topbarColor) settings.topbarColor = topbarColor;
  // Same validation shape as topbarColor — short CSS-colour string
  // accepted as-is. UI sends a 7-char hex from the native picker by
  // default; operators may paste hsl()/rgb() from a brand guide.
  const accentColor = cleanTopbarColor(value.accentColor);
  if (accentColor) settings.accentColor = accentColor;
  const topbarIconColor = cleanTopbarColor(value.topbarIconColor);
  if (topbarIconColor) settings.topbarIconColor = topbarIconColor;
  const avatar = cleanLogoDataUrl(value.userAvatarDataUrl);
  if (avatar) settings.userAvatarDataUrl = avatar;
  const role = cleanOptionalString(value.userRole, 80);
  if (role) settings.userRole = role;
  const completedAt = cleanOptionalString(value.brandingCompletedAt, 64);
  if (completedAt) settings.brandingCompletedAt = completedAt;
  if (typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt)) {
    settings.updatedAt = value.updatedAt;
  }
  return settings;
}

export async function readSiteSettings(stateDir: string): Promise<SiteSettings> {
  const fileSettings = await readSiteSettingsFile(stateDir);
  if (fileSettings) return fileSettings;

  // Migration path for installs that saved branding in the shared
  // plugin-state.json before branding had its own state file.
  const state = await readPluginState(stateDir);
  return normaliseSiteSettings(state.siteSettings);
}

export async function writeSiteSettings(
  stateDir: string,
  patch: Partial<SiteSettings> & {
    siteLogoDataUrl?: string | null;
    topbarLogoDataUrl?: string | null;
    topbarColor?: string | null;
    accentColor?: string | null;
    topbarIconColor?: string | null;
    userAvatarDataUrl?: string | null;
    userRole?: string | null;
    brandingCompletedAt?: string | null;
  },
): Promise<SiteSettings> {
  const current = await readSiteSettings(stateDir);
  const raw = patch && typeof patch === "object" ? patch as Record<string, unknown> : {};
  const merged: Record<string, unknown> = { ...current };

  if ("siteName" in raw) merged.siteName = raw.siteName;
  if ("siteDescription" in raw) merged.siteDescription = raw.siteDescription;
  if ("userName" in raw) merged.userName = raw.userName;

  if ("siteLogoDataUrl" in raw) {
    const logo = cleanLogoDataUrl(raw.siteLogoDataUrl);
    if (logo) merged.siteLogoDataUrl = logo;
    else delete merged.siteLogoDataUrl;
  }

  // Topbar logo (light-on-dark variant for the navy topbar). Optional —
  // when null/invalid we delete so the topbar falls back to siteLogoDataUrl.
  if ("topbarLogoDataUrl" in raw) {
    const topbarLogo = cleanLogoDataUrl(raw.topbarLogoDataUrl);
    if (topbarLogo) merged.topbarLogoDataUrl = topbarLogo;
    else delete merged.topbarLogoDataUrl;
  }

  // Operator-chosen topbar colour. Empty/null reverts to default brand navy.
  if ("topbarColor" in raw) {
    const colour = cleanTopbarColor(raw.topbarColor);
    if (colour) merged.topbarColor = colour;
    else delete merged.topbarColor;
  }

  // Operator-chosen accent colour. Drives `--brand-icon` at runtime on
  // the client (Layout.tsx effect). Empty/null reverts to the figma
  // default indigo (#5354D8). Same validator as topbar — short CSS
  // colour string accepted as-is.
  if ("accentColor" in raw) {
    const accent = cleanTopbarColor(raw.accentColor);
    if (accent) merged.accentColor = accent;
    else delete merged.accentColor;
  }

  // Operator-chosen topbar icon colour. Drives `--topbar-icon-color` at
  // runtime on the client (Layout.tsx effect). Empty/null reverts to
  // the auto-contrast heuristic that topbar-dark / topbar-light flip
  // based on the topbar's relative luminance.
  if ("topbarIconColor" in raw) {
    const iconColour = cleanTopbarColor(raw.topbarIconColor);
    if (iconColour) merged.topbarIconColor = iconColour;
    else delete merged.topbarIconColor;
  }

  if ("userAvatarDataUrl" in raw) {
    const avatar = cleanLogoDataUrl(raw.userAvatarDataUrl);
    if (avatar) merged.userAvatarDataUrl = avatar;
    else delete merged.userAvatarDataUrl;
  }

  if ("userRole" in raw) {
    const role = cleanOptionalString(raw.userRole, 80);
    if (role) merged.userRole = role;
    else delete merged.userRole;
  }

  if ("brandingCompletedAt" in raw) {
    const completedAt = cleanOptionalString(raw.brandingCompletedAt, 64);
    if (completedAt) merged.brandingCompletedAt = completedAt;
    else delete merged.brandingCompletedAt;
  }

  const next = normaliseSiteSettings({ ...merged, updatedAt: Date.now() });
  await writeJsonFile(siteSettingsPath(stateDir), next);
  return next;
}

export function registerSiteSettingsRpc(api: GatewayApi, stateDir: string): void {
  api.registerGatewayMethod("site.settings.get", async ({ respond }: any) => {
    try {
      respond(true, { settings: await readSiteSettings(stateDir) });
    } catch (error) {
      respond(false, undefined, {
        code: "site_settings_get_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  api.registerGatewayMethod("site.settings.set", async ({ params, respond }: any) => {
    try {
      const settings = await writeSiteSettings(stateDir, params?.settings ?? params ?? {});
      respond(true, { settings });
    } catch (error) {
      respond(false, undefined, {
        code: "site_settings_set_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

function dataUrlToBuffer(dataUrl: string): { buffer: Buffer; contentType: string } | null {
  const match = /^data:([^;,]+);base64,(.*)$/i.exec(dataUrl);
  if (!match) return null;
  try {
    return {
      contentType: match[1] || "application/octet-stream",
      buffer: Buffer.from(match[2] || "", "base64"),
    };
  } catch {
    return null;
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fallbackIconSvg(settings: SiteSettings): string {
  const letter = (settings.siteName || "Easy").charAt(0).toUpperCase();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="#0099ff"/><text x="256" y="380" font-family="system-ui,-apple-system,'Helvetica Neue',Arial,sans-serif" font-weight="700" font-size="400" text-anchor="middle" fill="#fff">${escapeXml(letter)}</text></svg>`;
}

function ogSvg(settings: SiteSettings): string {
  const logo = settings.siteLogoDataUrl || `data:image/svg+xml,${encodeURIComponent(fallbackIconSvg(settings))}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630"><rect width="1200" height="630" fill="#f7f5f2"/><rect x="96" y="96" width="1008" height="438" rx="28" fill="#fff" stroke="#dedbd5" stroke-width="2"/><image href="${escapeXml(logo)}" x="144" y="159" width="168" height="168" preserveAspectRatio="xMidYMid slice"/><text x="352" y="234" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-weight="700" font-size="76" fill="#111827">${escapeXml(settings.siteName)}</text><text x="352" y="304" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-size="34" fill="#4b5563">${escapeXml(settings.siteDescription)}</text></svg>`;
}

function send(res: ServerResponse, status: number, body: string | Buffer, headers: Record<string, string>): void {
  res.writeHead(status, {
    "Access-Control-Allow-Origin": "*",
    ...headers,
  });
  res.end(body);
}

function cacheHeaders(settings: SiteSettings, contentType: string): Record<string, string> {
  const version = String(settings.updatedAt ?? 0);
  return {
    "Content-Type": contentType,
    "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
    ETag: `"site-settings-${version}"`,
  };
}

export function createBrandingHttpHandler(stateDir: string) {
  return async function brandingHttpHandler(req: any, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!url.pathname.startsWith("/__branding__")) return false;
    if (req.method === "OPTIONS") {
      send(res, 204, "", {
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      });
      return true;
    }
    const settings = await readSiteSettings(stateDir);
    const pathName = url.pathname.replace(/^\/__branding__\/?/, "") || "settings.json";

    if (pathName === "settings.json") {
      send(res, 200, JSON.stringify({ settings }), {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      return true;
    }

    if (pathName === "manifest.webmanifest") {
      const base = "/__branding__";
      const manifest = {
        name: settings.siteName,
        short_name: settings.siteName,
        description: settings.siteDescription,
        start_url: "/",
        display: "standalone",
        background_color: "#f7f5f2",
        theme_color: "#0099ff",
        icons: settings.siteLogoDataUrl
          ? [
            { src: `${base}/icon-192.png?v=${settings.updatedAt ?? 0}`, sizes: "192x192", type: "image/png" },
            { src: `${base}/icon-512.png?v=${settings.updatedAt ?? 0}`, sizes: "512x512", type: "image/png" },
            { src: `${base}/apple-touch-icon.png?v=${settings.updatedAt ?? 0}`, sizes: "180x180", type: "image/png" },
          ]
          : [
            { src: `${base}/icon.svg?v=${settings.updatedAt ?? 0}`, sizes: "any", type: "image/svg+xml", purpose: "any" },
          ],
      };
      send(res, 200, JSON.stringify(manifest), cacheHeaders(settings, "application/manifest+json"));
      return true;
    }

    if (pathName === "og.svg") {
      send(res, 200, ogSvg(settings), cacheHeaders(settings, "image/svg+xml"));
      return true;
    }

    if (["favicon.svg", "icon.svg"].includes(pathName)) {
      send(res, 200, fallbackIconSvg(settings), cacheHeaders(settings, "image/svg+xml"));
      return true;
    }

    if (["logo.png", "favicon.png", "apple-touch-icon.png", "icon-192.png", "icon-512.png"].includes(pathName)) {
      const decoded = settings.siteLogoDataUrl ? dataUrlToBuffer(settings.siteLogoDataUrl) : null;
      if (decoded) {
        send(res, 200, decoded.buffer, cacheHeaders(settings, decoded.contentType));
        return true;
      }
      send(res, 200, fallbackIconSvg(settings), cacheHeaders(settings, "image/svg+xml"));
      return true;
    }

    send(res, 404, "not found", { "Content-Type": "text/plain", "Cache-Control": "no-store" });
    return true;
  };
}
