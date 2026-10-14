import { useEffect, useState } from "react";
import { PlayerOneSwoosh } from "@/components/PlayerOneSwoosh";

/*
 * LoginLogo — the sign-in screen's brand marks.
 *
 * With no tenant logo the sign-in screen shows the Player One wordmark in its
 * WHITE colourway: it renders on the brand navy surface (PLAYER_ONE_SURFACE), and the
 * navy wordmark's letterforms are #121A2D, the exact value of that surface.
 *
 * When the tenant has uploaded a display logo, that logo takes the top slot,
 * as is, and the 1P app icon sits small below the panel description
 * (PlayerOneLoginMark): at 16px the wordmark cannot be read. Nothing guarantees a
 * display logo reads on dark chrome (on 2026-08-14 a slate wordmark vanished
 * into the slate panel and tenant branding was taken off this screen); on
 * 2026-09-22 the operator brought it back without a backing plate, accepting
 * that trade.
 *
 * The login screen is pre-auth, so the brand comes from the unauthenticated
 * same-origin /__branding__/settings.json echo rather than SiteSettingsContext
 * (site.settings.get needs a connected socket). Existence is read from the
 * `hasSiteLogo` flag, never probed: /__branding__/logo.png serves generated
 * initials when no logo exists. Any failure falls back to the Player One wordmark.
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

  if (tenantLogo === null) return <PlayerOneLoginWordmark className={className} />;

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

/** The Player One wordmark in the white colourway, for the navy sign-in surface. */
export function PlayerOneLoginWordmark({ className = "" }: { className?: string }) {
  return (
    <img
      src="/wordmark-white.svg"
      alt="Player One"
      // block + self-start stop the flex parent stretching the image; w-auto
      // + max-w-full preserve the wordmark's intrinsic ratio.
      className={`block self-start w-auto max-w-full select-none ${className}`}
      draggable={false}
    />
  );
}

/**
 * The small mark under a tenant's own logo: the 1P app icon. The two-line
 * wordmark and its 1P.DEV line cannot be read at this size (h-4, 16px).
 */
export function PlayerOneLoginMark({ className = "" }: { className?: string }) {
  return <PlayerOneSwoosh label="Player One" className={`block self-start aspect-square w-auto shrink-0 select-none ${className}`} />;
}

export default LoginLogo;
