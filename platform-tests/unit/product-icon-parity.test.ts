/**
 * The drawn product icon is one artwork in two places: the runtime's fallback
 * for a site on the default name (runtime/src/branding/defaults.ts) and the
 * UI's in-app mark for the avatars, the reconnect modal and the assistant
 * panels (ui/src/lib/player-one-mark.ts). The UI is served across the wire
 * from a separate build, so it cannot import the runtime's copy; this pins the
 * two together, the way the canon pins any copy it cannot import.
 *
 * The favicon, the app icons, the admin sidebar's head and the sign-in screen
 * show the operator's approved PNGs instead (ui/public/1p-logomark-*.png and
 * the icons built from the red mark), so the UI's own copies of the full icon
 * and ui/public/icon.svg went with them (2026-10-15).
 *
 * The runtime's icon comes in two forms. The full icon keeps its TM, for 32px
 * and up. The favicon form and the in-app mark render under 32px, where the TM
 * is a smudge, so they leave it out.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SITE_NAME as RUNTIME_DEFAULT_SITE_NAME,
  PRODUCT_FAVICON_SVG as RUNTIME_FAVICON,
  PRODUCT_ICON_SVG as RUNTIME_ICON,
  fallbackIconSvg,
  isDefaultSiteName,
} from "../../runtime/src/branding/defaults.ts";
import { DEFAULT_SITE_NAME as UI_DEFAULT_SITE_NAME, isDefaultSiteName as uiIsDefaultSiteName } from "../../ui/src/lib/default-site-name.ts";
import { PLAYER_ONE_MARK_DATA_URI, PLAYER_ONE_MARK_SVG } from "../../ui/src/lib/player-one-mark.ts";

const repo = (relative: string) => fileURLToPath(new URL(`../../${relative}`, import.meta.url));
/** The TM's two paths, top right of the "P". */
const TM = [
  '<path d="M436 82H462V89H453V110H445V89H436Z"/>',
  '<path d="M466 82H475L481 97L487 82H496V110H489V93L484 106H478L473 93V110H466Z"/>',
];
/** The drawing between the outer <svg> tags, whitespace and comments folded away. */
const artwork = (svg: string) =>
  svg
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<title>[\s\S]*?<\/title>/g, "")
    .replace(/^[\s\S]*?<svg[^>]*>/, "")
    .replace(/<\/svg>\s*$/, "")
    .replace(/\s+/g, "");

describe("the product icon", () => {
  it("keeps its TM at 32px and up and leaves it out of the favicon and the in-app marks", () => {
    for (const path of TM) {
      expect(RUNTIME_ICON).toContain(path);
      expect(RUNTIME_FAVICON).not.toContain(path);
    }
    // The favicon is the full icon less the TM's group.
    expect(RUNTIME_ICON.replace(`<g fill="#F4F3EE">${TM.join("")}</g>`, "")).toBe(RUNTIME_FAVICON);
    // The avatar copy is the favicon's drawing, padded so a round crop keeps it whole.
    expect(artwork(PLAYER_ONE_MARK_SVG)).toBe(artwork(RUNTIME_FAVICON));
    expect(PLAYER_ONE_MARK_SVG).toContain('viewBox="-70 -70 652 652"');
  });

  it("rings an image of the mark in dark mode", () => {
    // An <img> cannot see the theme; index.css finds the mark by its tag in the data URI.
    expect(PLAYER_ONE_MARK_DATA_URI).toMatch(/^data:image\/svg\+xml,/);
    expect(PLAYER_ONE_MARK_DATA_URI).toContain("brand-mark");
    expect(readFileSync(repo("ui/src/index.css"), "utf8")).toContain('.dark img[src^="data:image/svg+xml"][src*="brand-mark"]');
  });

  it("is what a site with no icon gets while it keeps the default name, and only then", () => {
    for (const name of ["", "Arc", "  Arc  ", "Player One", "  Player One  ", "Easy"]) {
      expect(isDefaultSiteName(name), name).toBe(true);
      expect(fallbackIconSvg(name), name).toBe(RUNTIME_ICON);
      expect(fallbackIconSvg(name, "favicon"), name).toBe(RUNTIME_FAVICON);
    }
    for (const use of ["app", "favicon"] as const) {
      const acme = fallbackIconSvg("Acme", use);
      expect(acme).not.toBe(RUNTIME_ICON);
      expect(acme).toContain(">A</text>");
    }
  });

  it("is the same default site name and the same defaults in the runtime and in the UI's copy", () => {
    expect(UI_DEFAULT_SITE_NAME).toBe(RUNTIME_DEFAULT_SITE_NAME);
    for (const name of ["", "Arc", "  Arc  ", "Player One", "Easy", "Acme", "Player Two", "Arcade"]) {
      expect(uiIsDefaultSiteName(name), name).toBe(isDefaultSiteName(name));
    }
  });
});
