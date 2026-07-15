/**
 * Branding asset pipeline — public surface.
 *
 * Tenant display-logo and square-icon sources are materialised independently
 * under `/__branding__/`, instead of base64 dataURLs travelling over the wire.
 * Three integration points:
 *   - on a brand change: `materialiseBranding(stateDir, brandSourceFromSettings(s))`
 *   - on gateway boot:    `reconcileBranding(stateDir, brandSourceFromSettings(s))`
 *   - route:              `createBrandingHttpHandler(stateDir, readMeta)` (public)
 *
 * Everything else (UI, brand.json) references the hosted URLs.
 */
export { materialiseBranding, readBrandingIndex, brandSourceHash, type BrandingIndex } from "./materialise.js";
export { reconcileBranding, type ReconcileResult } from "./reconcile.js";
export { createBrandingHttpHandler, type BrandMeta, type BrandMetaReader } from "./http-handler.js";
export { brandSourceFromSettings, decodeDataUrl, type BrandSource, type BrandSettingsLike } from "./source.js";
export { buildWebManifest, type ManifestInput } from "./manifest.js";
export { brandingDir, brandingFile } from "./paths.js";
export {
  BRANDING_DIRNAME,
  MASTER_FILE,
  MASTER_MAX_EDGE,
  MANIFEST_FILE,
  ICONS,
  ICON_RASTER_FILES,
  ALL_RASTER_FILES,
  USER_AVATAR_FILE,
  USER_AVATAR_MAX_EDGE,
  TOPBAR_LOGO_FILE,
  DEFAULT_THEME_COLOR,
  type IconSpec,
} from "./spec.js";
