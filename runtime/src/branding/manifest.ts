/**
 * PWA web manifest builder. Used by the materialise layer to write
 * `manifest.webmanifest` to disk, and by the HTTP handler as the fallback when
 * no file has been generated yet. One builder, two callers — the manifest
 * shape lives in exactly one place.
 */
import { DEFAULT_THEME_COLOR, ICONS } from "./spec.js";

export interface ManifestInput {
  siteName: string;
  siteDescription: string;
  /** The header's colour: the operator's topbar colour, or the default navy when unset. */
  themeColor?: string;
  /** Cache-busting version (the brand's updatedAt). */
  version: number;
  /** Whether square icon derivatives exist (drives rasters vs the SVG initial). */
  hasIconAssets: boolean;
  /** URL base the icons are served from. Defaults to `/__branding__`. */
  base?: string;
}

export function buildWebManifest(input: ManifestInput): Record<string, unknown> {
  const base = input.base ?? "/__branding__";
  const v = input.version || 0;
  return {
    name: input.siteName,
    short_name: input.siteName,
    description: input.siteDescription,
    start_url: "/",
    display: "standalone",
    // Both are the header's colour (#873): theme_color is the status bar an
    // installed app shows over the header, background_color its launch screen.
    background_color: input.themeColor || DEFAULT_THEME_COLOR,
    theme_color: input.themeColor || DEFAULT_THEME_COLOR,
    // Manifest icons = the spec icons that carry a `purpose` (the PWA "any"
    // icons + the Android maskable icon). apple-touch is linked via <link>,
    // not the manifest, so it's excluded here.
    icons: input.hasIconAssets
      ? ICONS.filter((i) => i.purpose).map((i) => ({
          src: `${base}/${i.file}?v=${v}`,
          sizes: `${i.size}x${i.size}`,
          type: "image/png",
          purpose: i.purpose,
        }))
      : [{ src: `${base}/icon.svg?v=${v}`, sizes: "any", type: "image/svg+xml", purpose: "any" }],
  };
}
