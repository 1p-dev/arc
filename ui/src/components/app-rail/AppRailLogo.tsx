import { useState } from "react";
import { PlayerOneInlineMark } from "@/components/PlayerOneInlineMark";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { cn } from "@/lib/utils";
import { RAIL_TILE_STYLE, RAIL_WIDTHS } from "./app-rail-measures";

/**
 * The brand mark at the top of the app rail (desktop and phone Menu): Branding's square app icon, else the display logo
 * whole inside a dark tile, else the 1p mark in the same dark tile. Holds an empty slot until site settings are ready
 * so a branded install never flashes the 1p mark first. Not a button and not an entry: it cannot be moved, removed or
 * chosen.
 */
export function AppRailLogo() {
  const { ready, siteIconUrl, siteLogoUrl } = useSiteSettings();
  // Once site settings have loaded, keep drawing across reconnects (SiteSettingsContext drops `ready` on disconnect).
  const [everReady, setEverReady] = useState(ready);
  if (ready && !everReady) setEverReady(true);
  const shown = ready || everReady;
  const [failedIcon, setFailedIcon] = useState<string | null>(null);
  const [failedLogo, setFailedLogo] = useState<string | null>(null);

  const hasIcon = Boolean(siteIconUrl && siteIconUrl !== failedIcon);
  const hasLogo = Boolean(!hasIcon && siteLogoUrl && siteLogoUrl !== failedLogo);

  return (
    <div
      aria-hidden="true"
      data-app-rail-logo={shown ? undefined : "pending"}
      className={cn("mx-auto flex shrink-0 items-center justify-center", RAIL_WIDTHS.desktop.tile)}
      style={RAIL_TILE_STYLE.desktop}
    >
      {!shown ? null : hasIcon ? (
        <img
          src={siteIconUrl}
          alt=""
          data-app-rail-logo="icon"
          draggable={false}
          className="h-9 w-9 shrink-0 rounded-xl object-cover"
          onError={() => setFailedIcon(siteIconUrl ?? null)}
        />
      ) : hasLogo ? (
        <span
          data-app-rail-logo="logo"
          className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-[#121A2D] p-1 dark:ring-1 dark:ring-[hsl(var(--brand-mark-ring))]"
        >
          <img
            src={siteLogoUrl}
            alt=""
            draggable={false}
            className="h-full w-full object-contain"
            onError={() => setFailedLogo(siteLogoUrl ?? null)}
          />
        </span>
      ) : (
        <span
          data-app-rail-logo="mark"
          className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-[#121A2D] dark:ring-1 dark:ring-[hsl(var(--brand-mark-ring))]"
        >
          <PlayerOneInlineMark plain className="h-9 w-9" />
        </span>
      )}
    </div>
  );
}
