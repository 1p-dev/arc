import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildWebManifest } from "./manifest.js";
import { brandSourceHash } from "./materialise.js";
import { brandSourceFromSettings } from "./source.js";
import { DEFAULT_THEME_COLOR } from "./spec.js";

// #873: an installed iPhone app's status bar and launch screen sit on the
// header, so the manifest's colours are the header's: the operator's topbar
// colour, or the default navy. They used to be the accent (#0099ff by default)
// and a beige background, neither of which the header ever showed.

const base = { siteName: "Easy", siteDescription: "AI you get to keep.", version: 1, hasIconAssets: false };

describe("web manifest colours", () => {
  it("are the header's default navy when no topbar colour is set", () => {
    const manifest = buildWebManifest(base);
    expect(DEFAULT_THEME_COLOR).toBe("#232351");
    expect(manifest.theme_color).toBe(DEFAULT_THEME_COLOR);
    expect(manifest.background_color).toBe(DEFAULT_THEME_COLOR);
  });

  it("follow the operator's topbar colour", () => {
    const manifest = buildWebManifest({ ...base, themeColor: "#fdf6e3" });
    expect(manifest.theme_color).toBe("#fdf6e3");
    expect(manifest.background_color).toBe("#fdf6e3");
  });

  it("match the theme-color ui/index.html gives the page in light and dark mode", () => {
    // The UI cannot import this constant across the wire, so the copy is pinned.
    const indexHtml = readFileSync(fileURLToPath(new URL("../../../ui/index.html", import.meta.url)), "utf8");
    const themeColors = [...indexHtml.matchAll(/<meta name="theme-color" content="([^"]+)"/g)].map((m) => m[1]);
    expect(themeColors).toEqual([DEFAULT_THEME_COLOR, DEFAULT_THEME_COLOR]);
  });
});

describe("brand source and the topbar colour", () => {
  const settings = { siteName: "Easy", siteDescription: "AI you get to keep." };

  it("carries the topbar colour from site settings", () => {
    expect(brandSourceFromSettings({ ...settings, topbarColor: "#101010" }).topbarColor).toBe("#101010");
  });

  it("re-materialises the manifest when the topbar colour changes", () => {
    const navy = brandSourceHash(brandSourceFromSettings({ ...settings, topbarColor: "#232351" }));
    const cream = brandSourceHash(brandSourceFromSettings({ ...settings, topbarColor: "#fdf6e3" }));
    expect(navy).not.toBe(cream);
  });
});
