/**
 * Tenant branding: the logo, favicon, web manifest and OG image a hosted
 * instance serves under its own domain.
 *
 * Self-contained by design -- the whole cluster reads a brand SOURCE (a data
 * URL or a file), transcodes it, materialises a set of sized assets under the
 * state dir, and serves them. It takes the state dir from its caller rather
 * than resolving one, which is why it moved without touching a path helper.
 *
 * `paths.ts` is the security-relevant part: every filesystem path is built
 * there, and `brandingFile` basenames the request-derived filename so a URL
 * like `../../openclaw.json` collapses inside the branding directory.
 *
 * Moved out of `plugin/src/branding/` by chunk 13; plugin code reaches it
 * through `easy/plugin-sdk/easy-branding`.
 */
/**
 * Branding asset pipeline — public surface.
 *
 * Tenant display-logo and square-icon sources are materialised independently
 * under `/__branding__/`, instead of base64 dataURLs travelling over the wire.
 * Three integration points:
 *   - on a brand change: `materialiseBranding(stateDir, brandSourceFromSettings(s))`
 *   - on runtime boot:    `reconcileBranding(stateDir, brandSourceFromSettings(s))`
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
