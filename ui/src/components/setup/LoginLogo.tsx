import { useEffect, useState } from "react";
import { EasyLogo } from "@/components/EasyLogo";

/*
 * LoginLogo — the sign-in screen's brand mark. The login screen renders
 * before the gateway socket is authenticated, so tenant branding can't come
 * from SiteSettingsContext (site.settings.get needs a connected socket).
 * Instead we read the unauthenticated same-origin /__branding__/settings.json
 * echo — on instances the ingress mounts /__branding__ at the origin root,
 * the same pre-auth route the favicon and manifest already load from.
 *
 * Chain: topbar wordmark (drawn to read on the dark chrome, closest analogue
 * to the easy lockup shown by default) → square site logo → easy lockup.
 * Anywhere the fetch fails (local dev origin without the route, an ingress
 * that doesn't route /__branding__ yet) we fall back to the easy lockup.
 */

interface BrandMark {
  src: string;
  /** True for the square site logo (softened corners); false for the wide wordmark. */
  square: boolean;
  alt: string;
}

// Module-level cache: the desktop panel and the mobile header both mount a
// LoginLogo (one is display-hidden at any width), so share a single fetch.
let brandMarkPromise: Promise<BrandMark | null> | null = null;

function fetchBrandMark(): Promise<BrandMark | null> {
  brandMarkPromise ??= fetch("/__branding__/settings.json", { cache: "no-store" })
    .then(async (res) => {
      if (!res.ok) return null;
      const settings = (await res.json())?.settings;
      if (!settings || typeof settings !== "object") return null;
      const v = encodeURIComponent(String(settings.updatedAt ?? 0));
      const alt =
        typeof settings.siteName === "string" && settings.siteName ? settings.siteName : "logo";
      // `?? Boolean(dataUrl)` mirrors SiteSettingsContext: a not-yet-redeployed
      // plugin echoes the old settings shape (raw dataURLs, no has* flags), but
      // its hosted assets are still materialised — so dataURL presence is a
      // valid existence signal there.
      if (settings.hasTopbarLogo ?? Boolean(settings.topbarLogoDataUrl)) {
        return { src: `/__branding__/topbar-logo.png?v=${v}`, square: false, alt };
      }
      if (settings.hasSiteLogo ?? Boolean(settings.siteLogoDataUrl)) {
        return { src: `/__branding__/logo.png?v=${v}`, square: true, alt };
      }
      return null;
    })
    .catch(() => null);
  return brandMarkPromise;
}

export interface LoginLogoProps {
  /** Height/margin utilities for the tenant mark (and the loading spacer). */
  className?: string;
  /** Classes for the easy-lockup fallback when they differ — the easy PNG
   *  carries its own internal padding, so it may need a nudge the tenant
   *  mark shouldn't get. Defaults to `className`. */
  easyClassName?: string;
}

export function LoginLogo({ className = "", easyClassName }: LoginLogoProps) {
  const [mark, setMark] = useState<BrandMark | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchBrandMark().then((m) => {
      if (!cancelled) setMark(m);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Loading: hold the slot's height so the panel doesn't jump when the mark
  // (or the easy fallback) arrives.
  if (mark === undefined) return <div className={`self-start ${className}`} aria-hidden />;

  if (mark === null || failed) return <EasyLogo className={easyClassName ?? className} />;

  return (
    <img
      src={mark.src}
      alt={mark.alt}
      onError={() => setFailed(true)}
      className={`block self-start w-auto max-w-full select-none ${mark.square ? "rounded-lg" : ""} ${className}`}
      draggable={false}
    />
  );
}

export default LoginLogo;
