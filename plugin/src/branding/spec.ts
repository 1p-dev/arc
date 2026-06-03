/**
 * Branding asset spec — the single source of truth for which files we
 * materialise from a tenant's master logo, their sizes, and the well-known
 * filenames served under `/__branding__/<file>`.
 *
 * Changing a size or adding an icon variant is a one-line edit here; the
 * transcode, materialise, manifest, and HTTP layers all read from this.
 */

/** Directory (under the gateway state dir) that holds the generated assets. */
export const BRANDING_DIRNAME = "branding";

/** The compressed, bounded master logo. Derivatives are rendered from it. */
export const MASTER_FILE = "logo.png";

/** Longest edge (px) the stored master is bounded to. The uploaded logo is
 *  re-encoded down to this so we never keep a multi-hundred-KB original. */
export const MASTER_MAX_EDGE = 512;

/** Generated PWA manifest. */
export const MANIFEST_FILE = "manifest.webmanifest";

/** Multi-resolution favicon.ico (classic browser favicon). */
export const ICO_FILE = "favicon.ico";

/** Icon sizes embedded in favicon.ico. */
export const ICO_SIZES: readonly number[] = [16, 32, 48];

/** Small JSON sidecar recording what we last generated, so the boot reconcile
 *  can skip work when the on-disk assets already match the current brand. */
export const INDEX_FILE = "branding.json";

export interface IconSpec {
  /** Filename + URL tail under `/__branding__/`. */
  file: string;
  /** Square edge length in px. */
  size: number;
}

/** Raster icons derived from the master, in the sizes the UI + PWA reference. */
export const ICONS: readonly IconSpec[] = [
  { file: "favicon.png", size: 48 },
  { file: "apple-touch-icon.png", size: 180 },
  { file: "icon-192.png", size: 192 },
  { file: "icon-512.png", size: 512 },
] as const;

/** Every generated image file we own (master + derivatives + ico) — used when clearing. */
export const ALL_RASTER_FILES: readonly string[] = [MASTER_FILE, ...ICONS.map((i) => i.file), ICO_FILE];

/** Default theme colour when the tenant hasn't chosen an accent. */
export const DEFAULT_THEME_COLOR = "#0099ff";
