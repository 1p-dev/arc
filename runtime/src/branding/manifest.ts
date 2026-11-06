/**
 * PWA web manifest builder. Used by the materialise layer to write
 * `manifest.webmanifest` to disk, and by the HTTP handler as the fallback when
 * no file has been generated yet. One builder, two callers — the manifest
 * shape lives in exactly one place.
 */
import { isDefaultSiteName } from "./defaults.js";
import { DEFAULT_THEME_COLOR, ICONS, PRODUCT_MANIFEST_ICONS } from "./spec.js";

export interface ManifestInput {
  siteName: string;
  siteDescription: string;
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
    // Both are the light page neutral on every tenant (#873, private-repo/1p/plans/ui-shell/
    // B66): theme_color is the status bar an installed app shows over the
    // page, background_color its launch screen. Inside the app StatusBarFill
    // points theme-color at the current theme's page background.
    background_color: DEFAULT_THEME_COLOR,
    theme_color: DEFAULT_THEME_COLOR,
    // Manifest icons = the spec icons that carry a `purpose` (the PWA "any"
    // icons + the Android maskable icon). apple-touch is linked via <link>,
    // not the manifest, so it's excluded here. With no icon of its own, a
    // site that keeps the default name is the product and gets the product's
    // PNG icons from the UI; any other site gets the generated initial.
    icons: input.hasIconAssets
      ? ICONS.filter((i) => i.purpose).map((i) => ({
          src: `${base}/${i.file}?v=${v}`,
          sizes: `${i.size}x${i.size}`,
          type: "image/png",
          purpose: i.purpose,
        }))
      : isDefaultSiteName(input.siteName)
        ? PRODUCT_MANIFEST_ICONS.map((i) => ({ ...i }))
        : [{ src: `${base}/icon.svg?v=${v}`, sizes: "any", type: "image/svg+xml", purpose: "any" }],
  };
}
