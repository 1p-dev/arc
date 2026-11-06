import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildWebManifest } from "./manifest.js";
import { brandSourceHash } from "./materialise.js";
import { brandSourceFromSettings } from "./source.js";
import { DEFAULT_THEME_COLOR } from "./spec.js";

// #873: an installed iPhone app's status bar and launch screen sit on the
// page, so the manifest's colours are the light page neutral on every tenant.
// They used to be the operator's topbar colour when Branding set one (retired
// with the other Branding colours on 2026-10-13, private-repo/1p/plans/ui-shell/ B66), before
// that the navy header's (rulings B2 and B3), and before that the accent and a
// beige background.

const base = { siteName: "Player One", siteDescription: "AI you get to keep.", version: 1, hasIconAssets: false };

describe("web manifest colours", () => {
  it("are the light page neutral", () => {
    const manifest = buildWebManifest(base);
    expect(DEFAULT_THEME_COLOR).toBe("#fcfcfa");
    expect(manifest.theme_color).toBe(DEFAULT_THEME_COLOR);
    expect(manifest.background_color).toBe(DEFAULT_THEME_COLOR);
  });

  it("stay the page neutral even when a caller still passes a colour", () => {
    // An older caller's `themeColor` is not part of ManifestInput any more; a
    // stray one must not reach the manifest.
    const manifest = buildWebManifest({ ...base, themeColor: "#fdf6e3" } as Parameters<typeof buildWebManifest>[0]);
    expect(manifest.theme_color).toBe(DEFAULT_THEME_COLOR);
    expect(manifest.background_color).toBe(DEFAULT_THEME_COLOR);
  });

  it("match the theme-color ui/index.html gives the page in light and dark mode", () => {
    // The UI cannot import this constant across the wire, so the copy is pinned.
    // The light theme-color is the default; the dark one is the dark page
    // neutral, which a single-colour manifest cannot carry.
    const indexHtml = readFileSync(fileURLToPath(new URL("../../../ui/index.html", import.meta.url)), "utf8");
    const themeColors = [...indexHtml.matchAll(/<meta name="theme-color" content="([^"]+)"/g)].map((m) => m[1]);
    expect(themeColors).toEqual([DEFAULT_THEME_COLOR, "#242422"]);
  });
});

describe("brand source and the retired Branding colours (B66)", () => {
  const settings = { siteName: "Player One", siteDescription: "AI you get to keep." };
  // Settings as an older file may still hold them: readSiteSettings drops them,
  // and a caller that passes them anyway must not reach the brand.
  const coloured = { ...settings, topbarColor: "#232351", accentColor: "#5354d8" } as typeof settings;

  it("carries no colour from site settings", () => {
    const src = brandSourceFromSettings(coloured);
    expect(src).not.toHaveProperty("topbarColor");
    expect(src).not.toHaveProperty("accentColor");
  });

  it("hashes the same with or without the old colours, so they never trigger a re-materialise", () => {
    expect(brandSourceHash(brandSourceFromSettings(coloured))).toBe(brandSourceHash(brandSourceFromSettings(settings)));
  });

  it("still re-materialises when the name changes", () => {
    const before = brandSourceHash(brandSourceFromSettings(settings));
    const after = brandSourceHash(brandSourceFromSettings({ ...settings, siteName: "Acme" }));
    expect(after).not.toBe(before);
  });
});

describe("brand source and the retired topbar wordmark (B69)", () => {
  const settings = { siteName: "Player One", siteDescription: "AI you get to keep." };
  // An older settings file may still hold the wordmark: readSiteSettings drops
  // it, and a caller that passes it anyway must not reach the brand.
  const withWordmark = { ...settings, topbarLogoDataUrl: "data:image/png;base64,iVBORw0KGgo=" } as typeof settings;

  it("carries no topbar wordmark from site settings", () => {
    const src = brandSourceFromSettings(withWordmark);
    expect(src).not.toHaveProperty("topbarLogo");
    expect(Object.keys(src).toSorted()).toEqual(["icon", "logo", "siteDescription", "siteName", "version"]);
  });

  it("hashes the same with or without an old wordmark, so it never triggers a re-materialise", () => {
    expect(brandSourceHash(brandSourceFromSettings(withWordmark))).toBe(
      brandSourceHash(brandSourceFromSettings(settings)),
    );
  });

  it("still re-materialises when the display logo changes", () => {
    const before = brandSourceHash(brandSourceFromSettings(settings));
    const after = brandSourceHash(
      brandSourceFromSettings({ ...settings, siteLogoDataUrl: "data:image/png;base64,iVBORw0KGgo=" }),
    );
    expect(after).not.toBe(before);
  });
});
