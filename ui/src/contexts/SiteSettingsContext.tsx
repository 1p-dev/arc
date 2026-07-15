/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { updateAppIcons } from "../lib/generate-icon";
import { setGatewayBaseUrl } from "../lib/agentAvatar";
import { setProjectAvatarBaseUrl } from "../lib/project-avatar";
import { gravatarUrl, isEmailLike } from "../lib/gravatar";

export interface SiteSettings {
  siteName: string;
  siteDescription: string;
  userName: string;
  /** Proportional brand logo for display surfaces such as the dashboard and login. */
  siteLogoDataUrl?: string;
  /** Whether a brand logo exists server-side. The gateway sets this so the UI
   *  can render the hosted `/__branding__/logo.png` asset even when the heavy
   *  dataURL is omitted from the wire (EASY_BRANDING_HOSTED_ONLY). */
  hasSiteLogo?: boolean;
  /** Square app icon used for browser tabs and installed-app metadata. Kept
   *  independent from the proportional display logo. */
  siteIconDataUrl?: string;
  /** Whether an app icon exists server-side. The heavy dataURL is omitted from
   *  routine responses; render the hosted `siteIconUrl` instead. */
  hasSiteIcon?: boolean;
  /** Brand logo for the dark navy topbar. Falls back to siteLogoDataUrl
   *  when not set, but uploading a dedicated light-on-dark variant
   *  guarantees the topbar reads cleanly. */
  topbarLogoDataUrl?: string;
  /** Whether a topbar wordmark exists server-side (hosted at
   *  `/__branding__/topbar-logo.png`). The heavy dataURL is no longer sent on
   *  the wire; render from `topbarLogoUrl` instead. */
  hasTopbarLogo?: boolean;
  /** Operator-chosen topbar background color (any CSS color string —
   *  hex `#232351`, hsl, etc.). When undefined the topbar falls back
   *  to the default `hsl(var(--brand-950))` so the design stays the
   *  same out-of-the-box. Set via Settings → Branding → Topbar color. */
  topbarColor?: string;
  /** Operator-chosen accent color. Hex string from a native color
   *  picker by default. When set we override the `--brand-icon` CSS
   *  variable on :root so every highlight surface in the app (pills,
   *  sidebar nav icons, the right-panel toggle, voice button, sparkle
   *  FAB) follows the operator's brand instead of the default
   *  indigo #5354D8. */
  accentColor?: string;
  /** Optional manual override for the topbar icon / text colour. When
   *  set, drives a `--topbar-icon-color` CSS variable that the frosted
   *  search box and Notes / Inbox / Jobs buttons read instead of the
   *  auto-contrast `--foreground`. Useful when the luminance heuristic
   *  picks the wrong side for a medium-saturated brand colour (the
   *  buttons render with near-black glyphs that disappear into the
   *  topbar gradient). Hex string, same shape as accentColor. */
  topbarIconColor?: string;
  /** The signed-in user's personal avatar. Distinct from the brand logo
   *  so the sidebar user-card doesn't conflate brand and user identity. */
  userAvatarDataUrl?: string;
  /** Whether an operator avatar exists server-side (hosted at
   *  `/__branding__/user-avatar.png`). The heavy dataURL is no longer sent on
   *  the wire; render from `userAvatarUrl` instead. */
  hasUserAvatar?: boolean;
  /** The signed-in user's role / title shown under their name in the
   *  sidebar user-card (Figma: "Head of AI"). */
  userRole?: string;
  /** Topbar logo scale (1 = default). Enlarges/shrinks the rendered logo
   *  within the topbar so a small-looking logo can be sized up. 0.5–2. */
  logoScale?: number;
  /** Deployment-provided help-centre URL (HELP_URL env var on the gateway).
   *  When set, the sidebar Help item opens this instead of the built-in
   *  default. Not operator-editable: the plugin injects it into the settings
   *  echo at read time and strips it from saves. */
  helpUrl?: string;
  brandingCompletedAt?: string;
  updatedAt?: number;
}

const defaults: SiteSettings = {
  siteName: "Easy",
  siteDescription: "AI agent orchestration platform",
  userName: "User",
  userRole: "Head of AI",
};

function normaliseSettings(raw: unknown): SiteSettings {
  const value = raw && typeof raw === "object" ? raw as Partial<SiteSettings> : {};
  const settings: SiteSettings = {
    siteName: typeof value.siteName === "string" && value.siteName.trim() ? value.siteName.trim() : defaults.siteName,
    siteDescription: typeof value.siteDescription === "string" && value.siteDescription.trim() ? value.siteDescription.trim() : defaults.siteDescription,
    userName: typeof value.userName === "string" && value.userName.trim() ? value.userName.trim() : defaults.userName,
    userRole: typeof value.userRole === "string" && value.userRole.trim() ? value.userRole.trim() : defaults.userRole,
  };
  if (typeof value.siteLogoDataUrl === "string" && value.siteLogoDataUrl) settings.siteLogoDataUrl = value.siteLogoDataUrl;
  if (typeof value.hasSiteLogo === "boolean") settings.hasSiteLogo = value.hasSiteLogo;
  if (typeof value.siteIconDataUrl === "string" && value.siteIconDataUrl) settings.siteIconDataUrl = value.siteIconDataUrl;
  if (typeof value.hasSiteIcon === "boolean") settings.hasSiteIcon = value.hasSiteIcon;
  if (typeof value.topbarLogoDataUrl === "string" && value.topbarLogoDataUrl) settings.topbarLogoDataUrl = value.topbarLogoDataUrl;
  if (typeof value.hasTopbarLogo === "boolean") settings.hasTopbarLogo = value.hasTopbarLogo;
  if (typeof value.topbarColor === "string" && value.topbarColor.trim()) settings.topbarColor = value.topbarColor.trim();
  if (typeof value.accentColor === "string" && value.accentColor.trim()) settings.accentColor = value.accentColor.trim();
  if (typeof value.topbarIconColor === "string" && value.topbarIconColor.trim()) settings.topbarIconColor = value.topbarIconColor.trim();
  if (typeof value.userAvatarDataUrl === "string" && value.userAvatarDataUrl) settings.userAvatarDataUrl = value.userAvatarDataUrl;
  if (typeof value.hasUserAvatar === "boolean") settings.hasUserAvatar = value.hasUserAvatar;
  if (typeof value.logoScale === "number" && Number.isFinite(value.logoScale)) settings.logoScale = Math.min(2, Math.max(0.5, value.logoScale));
  // http(s) only, mirroring the server-side guard — this URL is handed to
  // window.open(), so anything else is dropped rather than trusted.
  if (typeof value.helpUrl === "string" && /^https?:\/\//i.test(value.helpUrl.trim())) settings.helpUrl = value.helpUrl.trim();
  if (typeof value.brandingCompletedAt === "string" && value.brandingCompletedAt) settings.brandingCompletedAt = value.brandingCompletedAt;
  if (typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt)) settings.updatedAt = value.updatedAt;
  return settings;
}

function getInitials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase())
    .slice(0, 2)
    .join("");
}

function setMeta(selector: string, content: string): void {
  const el = document.querySelector<HTMLMetaElement>(selector);
  if (el) el.content = content;
}

function payloadSettings(payload: unknown): SiteSettings | null {
  if (!payload || typeof payload !== "object") return null;
  const settings = (payload as { settings?: unknown }).settings;
  return settings ? normaliseSettings(settings) : null;
}

/*
 * Local-device stopgap for `topbarIconColor`. The gateway plugin needs
 * a server-side change to accept and persist the field; until that
 * plugin bundle is rebuilt + redeployed, the field gets stripped on
 * save and the picker visibly reverts. Mirroring the operator's choice
 * into localStorage means the picker sticks on this device immediately
 * (survives reload, optimistic update doesn't revert), and the moment
 * the plugin starts returning the field server-side, the server value
 * wins via `mergeLocalOverrides` below — no migration step needed.
 */
const TOPBAR_ICON_COLOR_STORAGE_KEY = "easy:topbar-icon-color";

function readLocalTopbarIconColor(): string | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = window.localStorage.getItem(TOPBAR_ICON_COLOR_STORAGE_KEY);
    if (!raw) return undefined;
    const trimmed = raw.trim();
    return trimmed || undefined;
  } catch {
    return undefined;
  }
}

function writeLocalTopbarIconColor(value: string | null | undefined): void {
  if (typeof window === "undefined") return;
  try {
    if (value) window.localStorage.setItem(TOPBAR_ICON_COLOR_STORAGE_KEY, value);
    else window.localStorage.removeItem(TOPBAR_ICON_COLOR_STORAGE_KEY);
  } catch {
    /* private-mode storage refusal, etc. — silently fall through */
  }
}

function mergeLocalOverrides(s: SiteSettings): SiteSettings {
  // Server value wins when present; localStorage fills the gap only
  // when the gateway plugin hasn't been redeployed with the new field
  // yet (it strips unknown keys on save, so `s.topbarIconColor` is
  // `undefined` even after the operator picked one).
  if (s.topbarIconColor) return s;
  const local = readLocalTopbarIconColor();
  return local ? { ...s, topbarIconColor: local } : s;
}

interface SiteSettingsContextValue {
  settings: SiteSettings;
  initials: string;
  ready: boolean;
  /**
   * Gravatar URL derived from `settings.userName` (treated as an email
   * seed per product decision — see ui/src/lib/gravatar.ts for why).
   * `null` when the username doesn't look like an email or before the
   * SHA-256 has finished computing. Consumers use it as a fallback
   * avatar source: uploaded `userAvatarDataUrl` always wins, otherwise
   * this, otherwise initials.
   */
  derivedAvatarUrl: string | null;
  /**
   * Hosted URL for the brand logo (`/__branding__/logo.png?v=<updatedAt>`),
   * or `undefined` when no logo exists. Render the logo from this instead of
   * `siteLogoDataUrl` so the bytes don't travel over the gateway socket; fall
   * back to `siteLogoDataUrl` on load error for tenants whose ingress doesn't
   * route `/__branding__` yet.
   */
  siteLogoUrl?: string;
  /**
   * Hosted URL for the square app icon (`/__branding__/icon-512.png?v=<updatedAt>`),
   * or `undefined` when no app icon exists. The source dataURL is upload-only
   * and does not travel in routine settings responses.
   */
  siteIconUrl?: string;
  /**
   * Hosted URL for the operator avatar (`/__branding__/user-avatar.png?v=<updatedAt>`),
   * or `undefined` when none exists. Render the avatar from this instead of the
   * inline dataURL so the bytes don't travel over the socket; fall through to
   * the Gravatar / initials chain on load error.
   */
  userAvatarUrl?: string;
  /**
   * Hosted URL for the topbar wordmark (`/__branding__/topbar-logo.png?v=<updatedAt>`),
   * or `undefined` when none exists. The topbar falls back to `siteLogoUrl` when
   * no dedicated wordmark is set.
   */
  topbarLogoUrl?: string;
  update: (patch: Partial<SiteSettings> & {
    siteLogoDataUrl?: string | null;
    siteIconDataUrl?: string | null;
    topbarLogoDataUrl?: string | null;
    topbarColor?: string | null;
    accentColor?: string | null;
    topbarIconColor?: string | null;
    userAvatarDataUrl?: string | null;
  }) => Promise<void>;
}

const SiteSettingsContext = createContext<SiteSettingsContextValue | null>(null);

export function SiteSettingsProvider({ children }: { children: ReactNode }) {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [settings, setSettings] = useState<SiteSettings>(() => mergeLocalOverrides({ ...defaults }));
  const [ready, setReady] = useState(false);

  const initials = getInitials(settings.userName);

  // Auto-derived Gravatar URL keyed off settings.userName. Treating the
  // username as an email seed is the cheapest path (no sidecar schema
  // change) — when it's a real email the operator's Gravatar serves;
  // when it isn't (e.g. "admin"), `isEmailLike` short-circuits so we
  // don't waste a network request on a guaranteed 404.
  //
  // The hash is computed via Web Crypto (async) so we keep the result
  // in state. Recomputes only when `userName` changes — Gravatar URLs
  // are content-addressed by hash, so a stable username produces a
  // stable URL.
  const [derivedAvatarUrl, setDerivedAvatarUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (!isEmailLike(settings.userName)) {
      setDerivedAvatarUrl(null);
      return;
    }
    gravatarUrl(settings.userName).then((url) => {
      if (!cancelled) setDerivedAvatarUrl(url);
    }).catch(() => {
      if (!cancelled) setDerivedAvatarUrl(null);
    });
    return () => { cancelled = true; };
  }, [settings.userName]);

  useEffect(() => {
    if (status !== "connected") {
      setReady(false);
      return;
    }

    let cancelled = false;
    setReady(false);

    gateway.request("site.settings.get", {})
      .then((res) => {
        if (cancelled) return;
        if (!res.ok) throw new Error(res.error?.message || "Could not load site settings");
        const next = payloadSettings(res.payload);
        if (next) setSettings(mergeLocalOverrides(next));
        setReady(true);
      })
      .catch((error) => {
        if (cancelled) return;
        console.error("[site-settings] failed to load", error);
        setReady(true);
      });

    return () => { cancelled = true; };
  }, [gateway, status]);

  const update = useCallback(async (patch: Partial<SiteSettings> & {
    siteLogoDataUrl?: string | null;
    siteIconDataUrl?: string | null;
    topbarLogoDataUrl?: string | null;
    topbarColor?: string | null;
    accentColor?: string | null;
    topbarIconColor?: string | null;
    userAvatarDataUrl?: string | null;
  }) => {
    // Mirror the topbar icon-colour pick into localStorage so the
    // operator's choice survives a reload even when the gateway plugin
    // hasn't been redeployed with server-side support. See
    // `mergeLocalOverrides` above.
    if ("topbarIconColor" in patch) {
      writeLocalTopbarIconColor(patch.topbarIconColor);
    }

    let optimistic = normaliseSettings({ ...settings, ...patch });
    setSettings((prev) => {
      optimistic = normaliseSettings({ ...prev, ...patch });
      return mergeLocalOverrides(optimistic);
    });

    if (status !== "connected") {
      throw new Error("Gateway is not connected");
    }

    const res = await gateway.request("site.settings.set", { settings: patch });
    if (!res.ok) {
      throw new Error(res.error?.message || "Could not save site settings");
    }
    const saved = payloadSettings(res.payload);
    if (saved) {
      setSettings(mergeLocalOverrides(saved));
    }
  }, [gateway, settings, status]);

  useEffect(() => {
    setGatewayBaseUrl(gateway.httpBaseUrl);
    setProjectAvatarBaseUrl(gateway.httpBaseUrl);
    const fullTitle = settings.siteName;
    const assetBaseUrl = gateway.httpBaseUrl
      ? `${gateway.httpBaseUrl.replace(/\/$/, "")}/__branding__`
      : undefined;
    const assetVersion = String(settings.updatedAt ?? 0);

    document.title = fullTitle;
    setMeta('meta[property="og:title"]', fullTitle);
    setMeta('meta[name="twitter:title"]', fullTitle);
    setMeta('meta[property="og:description"]', settings.siteDescription);
    setMeta('meta[name="twitter:description"]', settings.siteDescription);
    setMeta('meta[name="description"]', `${fullTitle} -- ${settings.siteDescription}`);

    updateAppIcons(
      settings.siteName,
      settings.siteDescription,
      settings.hasSiteIcon ?? Boolean(settings.siteIconDataUrl),
      assetBaseUrl,
      assetVersion,
      settings.hasSiteLogo ?? Boolean(settings.siteLogoDataUrl),
    );
  }, [
    gateway.httpBaseUrl,
    settings.siteName,
    settings.siteDescription,
    settings.hasSiteIcon,
    settings.siteIconDataUrl,
    settings.hasSiteLogo,
    settings.siteLogoDataUrl,
    settings.updatedAt,
  ]);

  // Hosted logo URL, derived from the gateway origin + brand version. Present
  // when a logo exists (the gateway sends `hasSiteLogo`; older gateways that
  // still ship the dataURL are covered by the `siteLogoDataUrl` fallback).
  const brandBase = gateway.httpBaseUrl ? `${gateway.httpBaseUrl.replace(/\/$/, "")}/__branding__` : "";
  const siteLogoUrl = brandBase && (settings.hasSiteLogo ?? Boolean(settings.siteLogoDataUrl))
    ? `${brandBase}/logo.png?v=${settings.updatedAt ?? 0}`
    : undefined;
  const siteIconUrl = brandBase && (settings.hasSiteIcon ?? Boolean(settings.siteIconDataUrl))
    ? `${brandBase}/icon-512.png?v=${settings.updatedAt ?? 0}`
    : undefined;
  // Hosted operator avatar + topbar wordmark, same hosted-asset pattern as the
  // logo (bytes served under /__branding__, cache-busted by updatedAt). The
  // `?? Boolean(dataUrl)` keeps the optimistic just-uploaded dataURL working
  // before the server round-trip swaps in `hasUserAvatar`/`hasTopbarLogo`.
  const userAvatarUrl = brandBase && (settings.hasUserAvatar ?? Boolean(settings.userAvatarDataUrl))
    ? `${brandBase}/user-avatar.png?v=${settings.updatedAt ?? 0}`
    : undefined;
  const topbarLogoUrl = brandBase && (settings.hasTopbarLogo ?? Boolean(settings.topbarLogoDataUrl))
    ? `${brandBase}/topbar-logo.png?v=${settings.updatedAt ?? 0}`
    : undefined;

  return (
    <SiteSettingsContext.Provider value={{ settings, initials, ready, derivedAvatarUrl, siteLogoUrl, siteIconUrl, userAvatarUrl, topbarLogoUrl, update }}>
      {children}
    </SiteSettingsContext.Provider>
  );
}

export function useSiteSettings(): SiteSettingsContextValue {
  const ctx = useContext(SiteSettingsContext);
  if (!ctx) throw new Error("useSiteSettings must be used within SiteSettingsProvider");
  return ctx;
}
