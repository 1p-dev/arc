import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { updateAppIcons } from "../lib/generate-icon";

export interface SiteSettings {
  siteName: string;
  siteDescription: string;
  userName: string;
}

const STORAGE_KEY = "aa:site-settings";

const defaults: SiteSettings = {
  siteName: "Agency",
  siteDescription: "AI agent orchestration platform",
  userName: "User",
};

function loadSiteSettings(): SiteSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return { ...defaults, ...JSON.parse(raw) };
  } catch { /* ignore corrupt data */ }
  return { ...defaults };
}

function saveSiteSettings(settings: SiteSettings): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
}

/** Derive initials from a display name (e.g. "Dana C" -> "DC", "Alice" -> "A"). */
function getInitials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase())
    .slice(0, 2)
    .join("");
}

/** Update a <meta> tag's content attribute in the document head. */
function setMeta(selector: string, content: string): void {
  const el = document.querySelector<HTMLMetaElement>(selector);
  if (el) el.content = content;
}

interface SiteSettingsContextValue {
  settings: SiteSettings;
  initials: string;
  update: (patch: Partial<SiteSettings>) => void;
}

const SiteSettingsContext = createContext<SiteSettingsContextValue | null>(null);

export function SiteSettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<SiteSettings>(loadSiteSettings);

  const initials = getInitials(settings.userName);

  function update(patch: Partial<SiteSettings>) {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      saveSiteSettings(next);
      return next;
    });
  }

  // Keep document title and OG meta tags in sync
  useEffect(() => {
    const fullTitle = `${settings.siteName} Agent`;
    document.title = fullTitle;
    setMeta('meta[property="og:title"]', fullTitle);
    setMeta('meta[name="twitter:title"]', fullTitle);
    setMeta('meta[property="og:description"]', settings.siteDescription);
    setMeta('meta[name="twitter:description"]', settings.siteDescription);
    setMeta('meta[name="description"]', `${fullTitle} -- ${settings.siteDescription}`);

    // Regenerate favicon, apple-touch-icon, and PWA manifest
    updateAppIcons(settings.siteName, settings.siteDescription);
  }, [settings.siteName, settings.siteDescription]);

  return (
    <SiteSettingsContext.Provider value={{ settings, initials, update }}>
      {children}
    </SiteSettingsContext.Provider>
  );
}

export function useSiteSettings(): SiteSettingsContextValue {
  const ctx = useContext(SiteSettingsContext);
  if (!ctx) throw new Error("useSiteSettings must be used within SiteSettingsProvider");
  return ctx;
}
