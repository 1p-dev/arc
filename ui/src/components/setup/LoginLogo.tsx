import { useEffect, useState } from "react";

/*
 * LoginLogo — the sign-in screen's brand marks.
 *
 * With no tenant logo the sign-in screen shows the Easy wordmark in its WHITE
 * colourway: it renders on the dark slate brand surface (EASY_SURFACE), and the
 * default wordmark's letterforms are #1F272E, the exact value of that surface.
 *
 * When the tenant has uploaded a display logo, that logo takes the top slot,
 * as is, and the Easy wordmark moves, smaller, below the panel description
 * (EasyLoginMark). Nothing guarantees a display logo reads on dark chrome (on
 * 2026-08-14 a slate wordmark vanished into the slate panel and tenant branding
 * was taken off this screen); on 2026-09-22 the operator brought it back
 * without a backing plate, accepting that trade.
 *
 * The login screen is pre-auth, so the brand comes from the unauthenticated
 * same-origin /__branding__/settings.json echo rather than SiteSettingsContext
 * (site.settings.get needs a connected socket). Existence is read from the
 * `hasSiteLogo` flag, never probed: /__branding__/logo.png serves generated
 * initials when no logo exists. Any failure falls back to the Easy wordmark.
 */

export interface TenantLogo {
  src: string;
  alt: string;
}

// Module-level cache: the desktop panel and the mobile header both render
// from one fetch per page load.
let tenantLogoPromise: Promise<TenantLogo | null> | null = null;

function fetchTenantLogo(): Promise<TenantLogo | null> {
  tenantLogoPromise ??= fetch("/__branding__/settings.json", { cache: "no-store" })
    .then(async (res) => {
      if (!res.ok) return null;
      const settings = (await res.json())?.settings;
      if (!settings || typeof settings !== "object" || settings.hasSiteLogo !== true) return null;
      const v = encodeURIComponent(String(settings.updatedAt ?? 0));
      const alt =
        typeof settings.siteName === "string" && settings.siteName ? settings.siteName : "logo";
      return { src: `/__branding__/logo.png?v=${v}`, alt };
    })
    .catch(() => null);
  return tenantLogoPromise;
}

/** Test seam: forget the cached fetch. */
export function resetTenantLogoCache() {
  tenantLogoPromise = null;
}

/**
 * The tenant's display logo for the sign-in screen: `undefined` while loading,
 * `null` when there is none (or it failed to load), otherwise the image.
 */
export function useTenantLogo(): [TenantLogo | null | undefined, () => void] {
  const [logo, setLogo] = useState<TenantLogo | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    fetchTenantLogo().then((l) => {
      if (!cancelled) setLogo(l);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return [logo, () => setLogo(null)];
}

export interface LoginLogoProps {
  /** Height/margin utilities for the mark. */
  className?: string;
  /** Result of useTenantLogo(). */
  tenantLogo: TenantLogo | null | undefined;
  /** Called when the tenant logo fails to load, so the caller falls back. */
  onTenantLogoError?: () => void;
}

export function LoginLogo({ className = "", tenantLogo, onTenantLogoError }: LoginLogoProps) {
  // Loading: hold the slot's height so the panel doesn't jump when the mark
  // arrives.
  if (tenantLogo === undefined) return <div className={`self-start ${className}`} aria-hidden />;

  if (tenantLogo === null) return <EasyLoginMark className={className} />;

  return (
    <img
      src={tenantLogo.src}
      alt={tenantLogo.alt}
      onError={onTenantLogoError}
      className={`block self-start w-auto max-w-full object-contain select-none ${className}`}
      draggable={false}
    />
  );
}

/** The Easy wordmark in the white colourway, for the dark sign-in surface. */
export function EasyLoginMark({ className = "" }: { className?: string }) {
  return (
    <img
      src="/easy-wordmark-white.png"
      alt="easy"
      // block + self-start stop the flex parent stretching the image; w-auto
      // + max-w-full preserve the wordmark's intrinsic ratio.
      className={`block self-start w-auto max-w-full select-none ${className}`}
      draggable={false}
    />
  );
}

export default LoginLogo;
