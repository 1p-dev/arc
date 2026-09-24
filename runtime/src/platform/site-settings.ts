import * as fsSync from "fs";
import * as fs from "fs/promises";
import * as path from "path";
import { materialiseBranding, type BrandingIndex } from "../branding/materialise.js";
import { brandSourceFromSettings } from "../branding/source.js";

/**
 * The name Branding gave an operator who never set one. Not a name: the
 * one-time move onto the operator's card leaves the card's own placeholder in
 * place of it (`migrations/2026-09-23-operator-card-from-branding.ts`).
 */
export const DEFAULT_SITE_USER_NAME = "User";

/**
 * The operator's own fields Branding held until 2026-09-23: their name, the
 * line under it and their picture. They are the operator's contact card's now
 * (`flowdown/runtime/operator-card.ts`), and Branding neither reads, writes,
 * sends nor serves them. What is left of them in an older install's file is
 * read ONCE, by the move onto the card
 * (`migrations/2026-09-23-operator-card-from-branding.ts`, through
 * `readLegacyOperatorSiteSettings`), carried untouched through any settings
 * write until then, and removed by the cleanup that runs after it
 * (`migrations/2026-09-24-branding-operator-fields-cleanup.ts`).
 */
export const LEGACY_OPERATOR_SITE_SETTING_KEYS = ["userName", "userRole", "userAvatarDataUrl"] as const;

type LegacyOperatorSiteSettingKey = (typeof LEGACY_OPERATOR_SITE_SETTING_KEYS)[number];

/** What an older install's Branding said about the operator, cleaned as it always was. */
export type LegacyOperatorSiteSettings = { userName?: string; userRole?: string; userAvatarDataUrl?: string };

const DEFAULT_SITE_SETTINGS: SiteSettings = {
  siteName: "Easy",
  siteDescription: "AI agent orchestration platform",
};

const MAX_LOGO_DATA_URL_CHARS = 3_000_000;

/** Internal source-format marker for aspect-preserving site-logo uploads.
 * Legacy square-canvas sources have no marker and are invalidated once. */
const SITE_LOGO_FORMAT_VERSION = 1;

const MAX_HELP_URL_CHARS = 2048;

/**
 * Deployment-provided help-centre URL: the HELP_URL env var on the runtime
 * process. White-label deployments point the sidebar Help item at their own
 * docs; unset instances fall back to the UI's built-in default. Env-derived
 * only — never persisted in site-settings.json, so the settings RPC can
 * neither edit it nor leak it into a save. Restricted to http(s) because the
 * client passes it straight to window.open(): a javascript:/data: value must
 * never reach the wire.
 */
function resolveHelpUrl(): string | undefined {
  const raw = process.env.HELP_URL?.trim();
  if (!raw || raw.length > MAX_HELP_URL_CHARS) {
    return undefined;
  }
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return undefined;
    }
    // Echo the canonicalised href, never the raw string. WHATWG parsing is
    // lenient — `https:host` (missing //), backslashes, stray tabs all parse
    // as https — but the client re-validates with a strict `^https?://` check
    // before window.open, so a raw echo of those forms would be silently
    // dropped client-side and the misconfigured deployment would fall back to
    // the default with no trace. The href is the form both sides agree on.
    return url.href;
  } catch {
    return undefined;
  }
}

export interface SiteSettings {
  siteName: string;
  siteDescription: string;
  /** Proportional display logo for dashboards, previews, and sharing. */
  siteLogoDataUrl?: string;
  /** Independent square icon source for browser and installed-app icons. */
  siteIconDataUrl?: string;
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
  brandingCompletedAt?: string;
  updatedAt?: number;
}

type StoredSiteSettings = SiteSettings & {
  /** Persisted internally; never exposed through site.settings or settings.json. */
  siteLogoFormatVersion?: number;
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

/**
 * The stored settings as they are on disk, before any cleaning: the settings
 * file, or the shared plugin state's copy for an install that saved branding
 * before the file existed (the same fallback `readSiteSettings` takes).
 */
async function readRawSiteSettings(stateDir: string): Promise<{ value: Record<string, unknown> }> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(siteSettingsPath(stateDir), "utf-8"));
    return { value: parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {} };
  } catch {
    const state = await readPluginState(stateDir);
    const legacy = state.siteSettings;
    return { value: legacy && typeof legacy === "object" ? (legacy as Record<string, unknown>) : {} };
  }
}

/**
 * The operator's name, line and picture an older install's Branding held, as
 * the one-time move onto their card reads them. Empty for an install that
 * never set them, or once the cleanup has removed them.
 */
export async function readLegacyOperatorSiteSettings(stateDir: string): Promise<LegacyOperatorSiteSettings> {
  const { value } = await readRawSiteSettings(stateDir);
  const userName = cleanOptionalString(value.userName, 80);
  const userRole = cleanOptionalString(value.userRole, 80);
  const userAvatarDataUrl = cleanRasterDataUrl(value.userAvatarDataUrl);
  return {
    ...(userName ? { userName } : {}),
    ...(userRole ? { userRole } : {}),
    ...(userAvatarDataUrl ? { userAvatarDataUrl } : {}),
  };
}

/** The legacy operator fields exactly as stored, for a write to carry through untouched. */
function pickLegacyOperatorFields(
  value: Record<string, unknown>,
): Partial<Record<LegacyOperatorSiteSettingKey, unknown>> {
  const carried: Partial<Record<LegacyOperatorSiteSettingKey, unknown>> = {};
  for (const key of LEGACY_OPERATOR_SITE_SETTING_KEYS) {
    if (value[key] !== undefined) {
      carried[key] = value[key];
    }
  }
  return carried;
}

function cleanString(value: unknown, fallback: string, maxLength: number): string {
  if (typeof value !== "string") {
    return fallback;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return fallback;
  }
  return trimmed.slice(0, maxLength);
}

function cleanOptionalString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.slice(0, maxLength);
}

function cleanLogoDataUrl(value: unknown): string | undefined {
  const logo = cleanOptionalString(value, MAX_LOGO_DATA_URL_CHARS);
  if (!logo) {
    return undefined;
  }
  if (!/^data:image\/(png|webp|jpeg|jpg|svg\+xml);base64,/i.test(logo)) {
    return undefined;
  }
  return logo;
}

/**
 * Like cleanLogoDataUrl but RASTER-only (no SVG). The user avatar is rendered
 * inside a circular clip and materialised as a PNG; if sharp can't rasterise an
 * SVG (e.g. a libvips build without librsvg) the un-resized SVG bytes would be
 * written and then served as `image/png` — a content-type lie that renders
 * inconsistently. The avatar always arrives as a PNG from the crop dialog, so
 * restricting to raster here costs nothing and closes that hole. (The logo and
 * topbar wordmark keep accepting SVG, where a crisp vector mark is desirable.)
 */
function cleanRasterDataUrl(value: unknown): string | undefined {
  const img = cleanOptionalString(value, MAX_LOGO_DATA_URL_CHARS);
  if (!img) {
    return undefined;
  }
  if (!/^data:image\/(png|webp|jpeg|jpg);base64,/i.test(img)) {
    return undefined;
  }
  return img;
}

function cleanTopbarColor(value: unknown): string | undefined {
  // Accept any short-ish CSS colour string. The UI sends a 7-char hex
  // from the native <input type="color"> by default, but a tenant might
  // paste in an hsl()/rgb() literal from a brand guide.
  return cleanOptionalString(value, 64);
}

function normaliseSiteSettings(raw: unknown): StoredSiteSettings {
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const settings: StoredSiteSettings = {
    siteName: cleanString(value.siteName, DEFAULT_SITE_SETTINGS.siteName, 80),
    siteDescription: cleanString(value.siteDescription, DEFAULT_SITE_SETTINGS.siteDescription, 240),
  };
  // Site logos saved before raw/aspect-preserving output were square canvases.
  // Treat an unmarked source as absent so it is omitted from the next settings
  // write and boot reconciliation clears its hosted derivatives. A new upload
  // stamps the marker below.
  if (value.siteLogoFormatVersion === SITE_LOGO_FORMAT_VERSION) {
    const logo = cleanLogoDataUrl(value.siteLogoDataUrl);
    if (logo) {
      settings.siteLogoDataUrl = logo;
      settings.siteLogoFormatVersion = SITE_LOGO_FORMAT_VERSION;
    }
  }
  const icon = cleanRasterDataUrl(value.siteIconDataUrl);
  if (icon) {
    settings.siteIconDataUrl = icon;
  }
  const topbarLogo = cleanLogoDataUrl(value.topbarLogoDataUrl);
  if (topbarLogo) {
    settings.topbarLogoDataUrl = topbarLogo;
  }
  const topbarColor = cleanTopbarColor(value.topbarColor);
  if (topbarColor) {
    settings.topbarColor = topbarColor;
  }
  // Same validation shape as topbarColor — short CSS-colour string
  // accepted as-is. UI sends a 7-char hex from the native picker by
  // default; operators may paste hsl()/rgb() from a brand guide.
  const accentColor = cleanTopbarColor(value.accentColor);
  if (accentColor) {
    settings.accentColor = accentColor;
  }
  const topbarIconColor = cleanTopbarColor(value.topbarIconColor);
  if (topbarIconColor) {
    settings.topbarIconColor = topbarIconColor;
  }
  const completedAt = cleanOptionalString(value.brandingCompletedAt, 64);
  if (completedAt) {
    settings.brandingCompletedAt = completedAt;
  }
  if (typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt)) {
    settings.updatedAt = value.updatedAt;
  }
  return settings;
}

export async function readSiteSettings(stateDir: string): Promise<StoredSiteSettings> {
  // The settings file, or, for installs that saved branding in the shared
  // plugin-state.json before branding had its own state file, that copy.
  return normaliseSiteSettings((await readRawSiteSettings(stateDir)).value);
}

/**
 * The optional keys a patch may CLEAR by sending an explicit `null`. Every one
 * of them is decided below with `if ("<key>" in raw)`, so a null (or any value
 * its validator rejects) deletes the stored key, while an absent key leaves it
 * alone.
 */
type ClearableSiteSettingKey =
  | "siteLogoDataUrl"
  | "siteIconDataUrl"
  | "topbarLogoDataUrl"
  | "topbarColor"
  | "accentColor"
  | "topbarIconColor"
  | "brandingCompletedAt";

/**
 * A patch for `writeSiteSettings`.
 *
 * This used to be `Partial<SiteSettings>` INTERSECTED with a `| null` widening
 * of the clearable keys, which does not widen anything: intersecting
 * `string | undefined` with `string | null | undefined` gives
 * `string | undefined` back, so the type could not express the null the runtime
 * has always honoured, and a caller that cleared a setting had to route around
 * the type. Overriding the keys instead of intersecting them says what the
 * function does.
 */
export type SiteSettingsPatch = Partial<Omit<SiteSettings, ClearableSiteSettingKey>> & {
  [K in ClearableSiteSettingKey]?: SiteSettings[K] | null;
};

export async function writeSiteSettings(stateDir: string, patch: SiteSettingsPatch): Promise<StoredSiteSettings> {
  const current = await readSiteSettings(stateDir);
  // What an older install left of the operator's own fields, carried through
  // exactly as stored so the one-time move onto their card still finds them
  // if it has not run yet. Nothing sets them: they only go, with the cleanup.
  const legacy = pickLegacyOperatorFields((await readRawSiteSettings(stateDir)).value);
  const raw = patch && typeof patch === "object" ? (patch as Record<string, unknown>) : {};
  const merged: Record<string, unknown> = { ...current };

  if ("siteName" in raw) {
    merged.siteName = raw.siteName;
  }
  if ("siteDescription" in raw) {
    merged.siteDescription = raw.siteDescription;
  }
  // `userName`, `userRole` and `userAvatarDataUrl` are not settings any more
  // (`LEGACY_OPERATOR_SITE_SETTING_KEYS`): a patch naming them changes nothing.

  if ("siteLogoDataUrl" in raw) {
    const logo = cleanLogoDataUrl(raw.siteLogoDataUrl);
    if (logo) {
      merged.siteLogoDataUrl = logo;
      merged.siteLogoFormatVersion = SITE_LOGO_FORMAT_VERSION;
    } else {
      delete merged.siteLogoDataUrl;
      delete merged.siteLogoFormatVersion;
    }
  }

  if ("siteIconDataUrl" in raw) {
    const icon = cleanRasterDataUrl(raw.siteIconDataUrl);
    if (icon) {
      merged.siteIconDataUrl = icon;
    } else {
      delete merged.siteIconDataUrl;
    }
  }

  // Topbar logo (light-on-dark variant for the navy topbar). Optional —
  // when null/invalid we delete so the topbar falls back to siteLogoDataUrl.
  if ("topbarLogoDataUrl" in raw) {
    const topbarLogo = cleanLogoDataUrl(raw.topbarLogoDataUrl);
    if (topbarLogo) {
      merged.topbarLogoDataUrl = topbarLogo;
    } else {
      delete merged.topbarLogoDataUrl;
    }
  }

  // Operator-chosen topbar colour. Empty/null reverts to default brand navy.
  if ("topbarColor" in raw) {
    const colour = cleanTopbarColor(raw.topbarColor);
    if (colour) {
      merged.topbarColor = colour;
    } else {
      delete merged.topbarColor;
    }
  }

  // Operator-chosen accent colour. Drives `--brand-icon` at runtime on
  // the client (Layout.tsx effect). Empty/null reverts to the figma
  // default indigo (#5354D8). Same validator as topbar — short CSS
  // colour string accepted as-is.
  if ("accentColor" in raw) {
    const accent = cleanTopbarColor(raw.accentColor);
    if (accent) {
      merged.accentColor = accent;
    } else {
      delete merged.accentColor;
    }
  }

  // Operator-chosen topbar icon colour. Drives `--topbar-icon-color` at
  // runtime on the client (Layout.tsx effect). Empty/null reverts to
  // the auto-contrast heuristic that topbar-dark / topbar-light flip
  // based on the topbar's relative luminance.
  if ("topbarIconColor" in raw) {
    const iconColour = cleanTopbarColor(raw.topbarIconColor);
    if (iconColour) {
      merged.topbarIconColor = iconColour;
    } else {
      delete merged.topbarIconColor;
    }
  }

  if ("brandingCompletedAt" in raw) {
    const completedAt = cleanOptionalString(raw.brandingCompletedAt, 64);
    if (completedAt) {
      merged.brandingCompletedAt = completedAt;
    } else {
      delete merged.brandingCompletedAt;
    }
  }

  const next = normaliseSiteSettings({ ...merged, updatedAt: Date.now() });
  await writeJsonFile(siteSettingsPath(stateDir), { ...next, ...legacy });
  // Regenerate the hosted branding assets (resized logo + favicon/icon set +
  // web manifest) from the new brand so /__branding__ serves current files.
  // Best-effort: a transcode failure must never fail the settings save.
  try {
    await materialiseBranding(stateDir, brandSourceFromSettings(next));
  } catch (err) {
    console.error("[branding] materialise after settings write failed:", err);
  }
  return next;
}

/**
 * Shape the settings sent to the UI. The heavy base64 image dataURLs (site
 * logo, site icon, topbar wordmark, operator avatar — often hundreds of KB
 * each) are never
 * put on the wire: the UI renders each from its hosted `/__branding__/<file>`
 * asset instead, cache-busted by `updatedAt`. The `hasSiteLogo` /
 * `hasSiteIcon` / `hasTopbarLogo` booleans tell the UI which
 * hosted URLs exist. The raw bytes remain the on-disk source (and the hosted
 * assets are materialised from them on every write + the boot reconcile); the
 * SET path still accepts a dataURL on upload.
 *
 * Also the shape echoed at the unauthenticated `/__branding__/settings.json`
 * route (see register/http-routes.ts) — the login screen reads it pre-auth, so
 * it must carry the `has*` flags without the heavy dataURLs.
 *
 * `helpUrl` is injected here from the HELP_URL env var (see resolveHelpUrl)
 * rather than stored: it rides the authenticated settings RPC but never
 * touches the on-disk settings. The pre-auth `/__branding__` echo opts out
 * via `includeHelpUrl: false` — no pre-auth surface consumes it, and an
 * operator's help-desk URL shouldn't be published to anonymous origins
 * (the endpoint serves with `Access-Control-Allow-Origin: *`).
 */
/**
 * What the UI is sent. The operator's own name, line and picture are not in
 * it: they are the operator's card's (`contacts.operator.get`), and this shape
 * is also echoed PRE-AUTH at `/__branding__/settings.json`, where the
 * operator's name had no business being published to anonymous origins.
 */
export type ClientSiteSettings = SiteSettings & {
  hasSiteLogo: boolean;
  hasSiteIcon: boolean;
  hasTopbarLogo: boolean;
  helpUrl?: string;
};

export function toClientSettings(
  settings: SiteSettings,
  index?: BrandingIndex | null,
  opts?: { includeHelpUrl?: boolean },
): ClientSiteSettings {
  // Prefer the materialised BrandingIndex (authoritative on-disk truth) over the
  // raw dataURLs: if a materialise failed (disk full, rename error) the dataURL
  // is still in settings but the hosted PNG is absent, and reporting `has*: true`
  // would point the UI at a 404. The index reflects what was actually written.
  // Falls back to the dataURL presence when no index exists yet (pre-first
  // materialise — the boot reconcile writes one before any real GET).
  const out: ClientSiteSettings = {
    ...settings,
    // Source presence is the first gate: during boot a legacy source may have
    // normalised away while the old BrandingIndex still says hasLogo=true.
    // Requiring both prevents that stale hosted logo from flashing before the
    // asynchronous reconcile removes it. With no index, source presence keeps
    // the pre-first-materialise compatibility path.
    hasSiteLogo: Boolean(settings.siteLogoDataUrl) && (index ? index.hasLogo : true),
    hasSiteIcon: Boolean(settings.siteIconDataUrl) && (index ? index.hasIconAssets : true),
    hasTopbarLogo: index ? index.hasTopbarLogo : Boolean(settings.topbarLogoDataUrl),
  };
  delete out.siteLogoDataUrl;
  delete out.siteIconDataUrl;
  delete out.topbarLogoDataUrl;
  delete (out as { siteLogoFormatVersion?: unknown }).siteLogoFormatVersion;
  if (opts?.includeHelpUrl !== false) {
    const helpUrl = resolveHelpUrl();
    if (helpUrl) {
      out.helpUrl = helpUrl;
    }
  }
  return out;
}

// Branding asset serving (logo/favicon/manifest/og) lives in ./branding/.
// Site settings remain the source of truth; writeSiteSettings materialises the
// hosted assets from the new brand on every change (see above), and the boot
// reconcile regenerates them if the dir is missing or stale.

// ---------------------------------------------------------------------------
// The one-time cleanup of the operator's old Branding fields
// ---------------------------------------------------------------------------

/** The files that may still hold them: the settings file, and the shared plugin state an older install saved into. */
function legacyOperatorFieldHomes(
  stateDir: string,
): Array<{ filePath: string; read: (json: Record<string, unknown>) => Record<string, unknown> | null }> {
  return [
    { filePath: siteSettingsPath(stateDir), read: (json) => json },
    {
      filePath: pluginStatePath(stateDir),
      read: (json) =>
        json.siteSettings && typeof json.siteSettings === "object"
          ? (json.siteSettings as Record<string, unknown>)
          : null,
    },
  ];
}

function readJsonFileSync(filePath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fsSync.readFileSync(filePath, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Whether any file still holds one of the operator's old Branding fields. Synchronous, for a migration's `verify`. */
export function hasLegacyOperatorSiteSettingsSync(stateDir: string): boolean {
  return legacyOperatorFieldHomes(stateDir).some(({ filePath, read }) => {
    const json = readJsonFileSync(filePath);
    const holder = json ? read(json) : null;
    return holder !== null && LEGACY_OPERATOR_SITE_SETTING_KEYS.some((key) => key in holder);
  });
}

/**
 * Remove the operator's old Branding fields from every file that holds them,
 * leaving every other setting as it was, each file replaced by rename.
 * Synchronous, for a migration's `run`. Answers what was removed, as
 * `<file>:<key>`, for its one log line.
 */
export function removeLegacyOperatorSiteSettingsSync(stateDir: string): string[] {
  const removed: string[] = [];
  for (const { filePath, read } of legacyOperatorFieldHomes(stateDir)) {
    const json = readJsonFileSync(filePath);
    const holder = json ? read(json) : null;
    if (!json || !holder) {
      continue;
    }
    const keys = LEGACY_OPERATOR_SITE_SETTING_KEYS.filter((key) => key in holder);
    if (keys.length === 0) {
      continue;
    }
    for (const key of keys) {
      delete holder[key];
      removed.push(`${path.basename(filePath)}:${key}`);
    }
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fsSync.writeFileSync(tmpPath, JSON.stringify(json, null, 2) + "\n", "utf-8");
    fsSync.renameSync(tmpPath, filePath);
  }
  return removed;
}
