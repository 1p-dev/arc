/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { updateAppIcons } from "../lib/generate-icon";
import { setGatewayBaseUrl } from "../lib/agentAvatar";
import { setProjectAvatarBaseUrl } from "../lib/project-avatar";

/**
 * The site's own identity and look. Who the OPERATOR is (their name, the line
 * under it and their picture) is not here since 2026-09-23: it is their contact
 * card, read through `useOperatorIdentity()` (`OperatorIdentityContext`).
 */
export interface SiteSettings {
  siteName: string;
  siteDescription: string;
  /** Proportional brand logo for display surfaces such as the dashboard and login. */
  siteLogoDataUrl?: string;
  /** Whether a brand logo exists server-side. The runtime sets this so the UI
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
  /** Operator-chosen topbar color (any CSS color string — hex, hsl, etc.),
   *  set via Settings → Branding → Topbar. There is no top bar any more
   *  (planning/ui-shell, B1 as overturned, B2): it is stored and kept in the
   *  form, and colours only the strip under an installed phone app's status
   *  bar and the browser's theme colour (Layout's StatusBarFill). When
   *  undefined those follow the page background. */
  topbarColor?: string;
  /** Operator-chosen accent color. Hex string from a native color
   *  picker by default. When set we override the `--brand-icon` CSS
   *  variable on :root so every highlight surface in the app (pills,
   *  sidebar nav icons, the right-panel toggle, voice button, sparkle
   *  FAB) follows the operator's brand instead of the default
   *  neutral (the primary tone; planning/ui-shell ruling 7). */
  accentColor?: string;
  /** Optional manual override for the topbar icon / text colour. Hex
   *  string, same shape as accentColor. Stored and kept in the Branding
   *  form (planning/ui-shell, B2), but it colours nothing now: the bar whose
   *  icons it coloured is gone (B1 as overturned), and the status bar's own
   *  text is the system's. */
  topbarIconColor?: string;
  /** Deployment-provided help-centre URL (HELP_URL env var on the runtime).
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
};

function normaliseSettings(raw: unknown): SiteSettings {
  const value = raw && typeof raw === "object" ? raw as Partial<SiteSettings> : {};
  const settings: SiteSettings = {
    siteName: typeof value.siteName === "string" && value.siteName.trim() ? value.siteName.trim() : defaults.siteName,
    siteDescription: typeof value.siteDescription === "string" && value.siteDescription.trim() ? value.siteDescription.trim() : defaults.siteDescription,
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
  // http(s) only, mirroring the server-side guard — this URL is handed to
  // window.open(), so anything else is dropped rather than trusted.
  if (typeof value.helpUrl === "string" && /^https?:\/\//i.test(value.helpUrl.trim())) settings.helpUrl = value.helpUrl.trim();
  if (typeof value.brandingCompletedAt === "string" && value.brandingCompletedAt) settings.brandingCompletedAt = value.brandingCompletedAt;
  if (typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt)) settings.updatedAt = value.updatedAt;
  return settings;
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
 * Local-device stopgap for `topbarIconColor`. The runtime plugin needs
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
  // when the runtime plugin hasn't been redeployed with the new field
  // yet (it strips unknown keys on save, so `s.topbarIconColor` is
  // `undefined` even after the operator picked one).
  if (s.topbarIconColor) return s;
  const local = readLocalTopbarIconColor();
  return local ? { ...s, topbarIconColor: local } : s;
}

interface SiteSettingsContextValue {
  settings: SiteSettings;
  ready: boolean;
  /**
   * Hosted URL for the brand logo (`/__branding__/logo.png?v=<updatedAt>`),
   * or `undefined` when no logo exists. Render the logo from this instead of
   * `siteLogoDataUrl` so the bytes don't travel over the runtime socket; fall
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
  }) => Promise<void>;
}

const SiteSettingsContext = createContext<SiteSettingsContextValue | null>(null);

export function SiteSettingsProvider({ children }: { children: ReactNode }) {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [settings, setSettings] = useState<SiteSettings>(() => mergeLocalOverrides({ ...defaults }));
  const [ready, setReady] = useState(false);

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
  }) => {
    // Mirror the topbar icon-colour pick into localStorage so the
    // operator's choice survives a reload even when the runtime plugin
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
      throw new Error("Runtime is not connected");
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

  // Hosted logo URL, derived from the runtime origin + brand version. Present
  // when a logo exists (the runtime sends `hasSiteLogo`; older runtimes that
  // still ship the dataURL are covered by the `siteLogoDataUrl` fallback).
  const brandBase = gateway.httpBaseUrl ? `${gateway.httpBaseUrl.replace(/\/$/, "")}/__branding__` : "";
  const siteLogoUrl = brandBase && (settings.hasSiteLogo ?? Boolean(settings.siteLogoDataUrl))
    ? `${brandBase}/logo.png?v=${settings.updatedAt ?? 0}`
    : undefined;
  const siteIconUrl = brandBase && (settings.hasSiteIcon ?? Boolean(settings.siteIconDataUrl))
    ? `${brandBase}/icon-512.png?v=${settings.updatedAt ?? 0}`
    : undefined;
  // The topbar wordmark, same hosted-asset pattern as the logo (bytes served
  // under /__branding__, cache-busted by updatedAt). The `?? Boolean(dataUrl)`
  // keeps the optimistic just-uploaded dataURL working before the server
  // round-trip swaps in `hasTopbarLogo`.
  const topbarLogoUrl = brandBase && (settings.hasTopbarLogo ?? Boolean(settings.topbarLogoDataUrl))
    ? `${brandBase}/topbar-logo.png?v=${settings.updatedAt ?? 0}`
    : undefined;

  return (
    <SiteSettingsContext.Provider value={{ settings, ready, siteLogoUrl, siteIconUrl, topbarLogoUrl, update }}>
      {children}
    </SiteSettingsContext.Provider>
  );
}

export function useSiteSettings(): SiteSettingsContextValue {
  const ctx = useContext(SiteSettingsContext);
  if (!ctx) throw new Error("useSiteSettings must be used within SiteSettingsProvider");
  return ctx;
}
