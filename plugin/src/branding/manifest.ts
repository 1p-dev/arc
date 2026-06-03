/**
 * PWA web manifest builder. Used by the materialise layer to write
 * `manifest.webmanifest` to disk, and by the HTTP handler as the fallback when
 * no file has been generated yet. One builder, two callers — the manifest
 * shape lives in exactly one place.
 */
import { DEFAULT_THEME_COLOR } from "./spec.js";

export interface ManifestInput {
  siteName: string;
  siteDescription: string;
  /** Accent/theme colour; falls back to the platform default. */
  themeColor?: string;
  /** Cache-busting version (the brand's updatedAt). */
  version: number;
  /** Whether a custom logo exists (drives raster icons vs the SVG initial). */
  hasLogo: boolean;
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
    background_color: "#f7f5f2",
    theme_color: input.themeColor || DEFAULT_THEME_COLOR,
    icons: input.hasLogo
      ? [
          { src: `${base}/icon-192.png?v=${v}`, sizes: "192x192", type: "image/png", purpose: "any" },
          { src: `${base}/icon-512.png?v=${v}`, sizes: "512x512", type: "image/png", purpose: "any" },
          { src: `${base}/apple-touch-icon.png?v=${v}`, sizes: "180x180", type: "image/png" },
        ]
      : [{ src: `${base}/icon.svg?v=${v}`, sizes: "any", type: "image/svg+xml", purpose: "any" }],
  };
}
