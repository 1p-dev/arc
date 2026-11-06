/**
 * Branding asset spec — the single source of truth for which files we
 * materialise from a tenant's display logo and square icon, their sizes, and
 * the well-known filenames served under `/__branding__/<file>`.
 *
 * Changing a size or adding an icon variant is a one-line edit here; the
 * transcode, materialise, manifest, and HTTP layers all read from this.
 */

/** Directory (under the runtime state dir) that holds the generated assets. */
export const BRANDING_DIRNAME = "branding";

/** The compressed, bounded proportional display logo. */
export const MASTER_FILE = "logo.png";

/** Longest edge (px) for bounded display-logo and square-icon sources. */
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
  /** Flatten onto an opaque background instead of leaving transparency. Apple
   *  touch icons MUST be opaque (iOS renders transparent areas as black), and
   *  Android maskable icons need a filled background for the adaptive mask. */
  opaque?: boolean;
  /** Safe-zone padding fraction (each side) for Android maskable icons, so the
   *  adaptive mask can't clip the logo. 0.1 keeps the content in the inner 80%. */
  padding?: number;
  /** PWA manifest `purpose` when this icon belongs in the manifest icon list. */
  purpose?: "any" | "maskable";
}

/** Raster icons derived only from the independent square site-icon source:
 *  - favicon: small, transparent
 *  - apple-touch: 180, opaque (iOS)
 *  - icon-192/512: PWA "any", transparent
 *  - maskable-512: opaque + safe-zone padding for Android adaptive icons */
export const ICONS: readonly IconSpec[] = [
  { file: "favicon.png", size: 48 },
  { file: "apple-touch-icon.png", size: 180, opaque: true },
  { file: "icon-192.png", size: 192, purpose: "any" },
  { file: "icon-512.png", size: 512, purpose: "any" },
  { file: "icon-maskable-512.png", size: 512, opaque: true, padding: 0.1, purpose: "maskable" },
] as const;

/**
 * The product's own app icons, which the UI ships in ui/public (built by
 * ui/scripts/generate-icons.mjs from the approved red logomark). A site that
 * keeps the default name and has no icon of its own is the product itself, so
 * its manifest lists these. They are served by the UI at the root, from the
 * same commit as this runtime. platform-tests/unit/branding-assets.test.ts
 * checks each file is there at its stated size.
 */
export const PRODUCT_MANIFEST_ICONS: readonly {
  src: string;
  sizes: string;
  type: "image/png";
  purpose: "any" | "maskable";
}[] = [
  { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
  { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
  { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
];

/**
 * Bumped whenever buildWebManifest's output changes for the same brand. It is
 * part of the brand source hash, so the next boot reconcile rewrites the
 * manifest a materialise left on disk. 2: a default-named site with no icon
 * lists PRODUCT_MANIFEST_ICONS rather than the drawn /__branding__/icon.svg.
 */
export const MANIFEST_LAYOUT_VERSION = 2;

/** Square icon derivatives owned by the site-icon source. */
export const ICON_RASTER_FILES: readonly string[] = [...ICONS.map((i) => i.file), ICO_FILE];

/** Every generated image file we own. */
export const ALL_RASTER_FILES: readonly string[] = [MASTER_FILE, ...ICON_RASTER_FILES];

/**
 * Where the operator's own avatar was materialised until 2026-09-24. The
 * operator's picture is their contact card's now (`flowdown/runtime/
 * operator-card.ts`), served under an unguessable `/__avatars__/shared/`
 * path, so nothing writes or serves this file: a request for it is an
 * ordinary 404, never a redirect to the card's picture, which would publish
 * the operator's face at a fixed address to anybody. Named only so the
 * one-time cleanup (`migrations/2026-09-24-branding-operator-fields-cleanup.ts`)
 * can remove the copy an older build left behind.
 */
export const LEGACY_USER_AVATAR_FILE = "user-avatar.png";

/**
 * Where the light-on-dark topbar wordmark was materialised until 2026-10-13.
 * The top bar is gone and Branding's topbar logo with it (operator ruling,
 * private-repo/1p/plans/ui-shell/ B69), so nothing writes or serves this file: a request
 * for it is an ordinary 404. Named only so `materialiseBranding` can remove
 * the copy an older build left behind.
 */
export const LEGACY_TOPBAR_LOGO_FILE = "topbar-logo.png";

/**
 * The manifest's theme and background colour on every tenant: the light page
 * neutral (`--background` in ui/src/index.css), as ui/index.html's light
 * theme-color. The navy header is gone (private-repo/1p/plans/ui-shell/ rulings B2 and B3)
 * and so is Branding's Topbar colour (B66, 2026-10-13), so an installed app's
 * status bar and launch screen sit on the page (#873). A manifest has one
 * colour, so it takes the light one.
 */
export const DEFAULT_THEME_COLOR = "#fcfcfa";
