/**
 * Generated fallbacks for tenants without a custom logo (and the OG image).
 * Pure string builders — no fs, no sharp — so the HTTP handler always has a
 * valid asset to serve and never 404s a favicon or returns HTML for a
 * manifest. The "always serve something valid" rule lives here.
 */

import { LEGACY_DEFAULT_SITE_NAMES } from "../canon/legacy-names.js";
import { PRODUCT_NAME } from "../canon/product-name.js";

export function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The product icon's artwork inside its 512 x 512 box, without the TM. */
const ICON_ARTWORK = `<rect width="512" height="512" rx="88" fill="#121A2D"/><g fill="#F4F3EE"><path d="M50 82H190V318H104V168L50 146Z"/><path fill-rule="evenodd" d="M212 82H358A72 72 0 0 1 430 154V178A72 72 0 0 1 358 250H298V318H212ZM298 138V194H346A10 10 0 0 0 356 184V148A10 10 0 0 0 346 138Z"/><rect x="50" y="338" width="380" height="22"/><rect x="50" y="374" width="380" height="22"/><rect x="50" y="410" width="380" height="22"/></g>`;

/** The TM, top right of the "P", drawn at 32 pixels and up. */
const TM_ARTWORK = `<g fill="#F4F3EE"><path d="M436 82H462V89H453V110H445V89H436Z"/><path d="M466 82H475L481 97L487 82H496V110H489V93L484 106H478L473 93V110H466Z"/></g>`;

/**
 * The product's app icon: the Player One "1P" on its navy rounded square, with
 * its TM. A site that has set no icon and keeps the default name is the
 * product itself, so it gets this rather than an initial. The UI's in-app mark
 * (PLAYER_ONE_MARK_SVG in ui/src/lib/player-one-mark.ts) is the same artwork,
 * pinned by platform-tests/unit/product-icon-parity.test.ts. Its manifest
 * lists the UI's PNG icons instead (PRODUCT_MANIFEST_ICONS in spec.ts), and
 * the UI links its PNG favicon and apple-touch icon once it has loaded.
 */
export const PRODUCT_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">${ICON_ARTWORK}${TM_ARTWORK}</svg>`;

/**
 * The same icon without the TM, for the favicon: a browser draws it at 16 to
 * 32 pixels, where the TM is a smudge that crowds the "1P". The TM stays at
 * 32 pixels and up, so the app icons and the link preview use the full icon.
 */
export const PRODUCT_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">${ICON_ARTWORK}</svg>`;

/** The product's own name, which a site carries until the operator names it. */
export const DEFAULT_SITE_NAME = PRODUCT_NAME;

/**
 * Site names that mean the operator never named the site: the default, and the
 * defaults before it ("Easy", then "Player One"), which every Branding save on
 * an older build stored (operator ruling 45; `LEGACY_DEFAULT_SITE_NAMES`).
 */
const DEFAULT_SITE_NAMES: ReadonlySet<string> = new Set(["", DEFAULT_SITE_NAME, ...LEGACY_DEFAULT_SITE_NAMES]);

/** True when the site still carries the product's own (default) name. */
export function isDefaultSiteName(siteName: string | undefined): boolean {
  return DEFAULT_SITE_NAMES.has((siteName ?? "").trim());
}

/** Square icon used when the tenant has no uploaded logo: the product's icon on
 *  the default name (without its TM for a favicon), otherwise an initial in the
 *  UI's light primary and its foreground (#262523 on #FCFCFA, --primary in
 *  ui/src/index.css), the same as ui/src/lib/generate-icon.ts draws, which pins
 *  the copy. */
export function fallbackIconSvg(siteName: string, use: "favicon" | "app" = "app"): string {
  if (isDefaultSiteName(siteName)) {
    return use === "favicon" ? PRODUCT_FAVICON_SVG : PRODUCT_ICON_SVG;
  }
  const letter = (siteName || DEFAULT_SITE_NAME).charAt(0).toUpperCase();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="#262523"/><text x="256" y="380" font-family="system-ui,-apple-system,'Helvetica Neue',Arial,sans-serif" font-weight="700" font-size="400" text-anchor="middle" fill="#FCFCFA">${escapeXml(letter)}</text></svg>`;
}

/** Open Graph / share card. Uses the logo URL when present, else the initial. */
export function ogSvg(siteName: string, siteDescription: string, logoHref: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630"><rect width="1200" height="630" fill="#f7f5f2"/><rect x="96" y="96" width="1008" height="438" rx="28" fill="#fff" stroke="#dedbd5" stroke-width="2"/><image href="${escapeXml(logoHref)}" x="144" y="159" width="168" height="168" preserveAspectRatio="xMidYMid meet"/><text x="352" y="234" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-weight="700" font-size="76" fill="#111827">${escapeXml(siteName)}</text><text x="352" y="304" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-size="34" fill="#4b5563">${escapeXml(siteDescription)}</text></svg>`;
}
