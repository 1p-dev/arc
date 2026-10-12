import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildWebManifest } from "./manifest.js";
import { brandSourceHash } from "./materialise.js";
import { brandSourceFromSettings } from "./source.js";
import { DEFAULT_THEME_COLOR } from "./spec.js";

// #873: an installed iPhone app's status bar and launch screen sit on the
// page, so the manifest's colours are the operator's topbar colour or the
// light page neutral. They used to be the navy header's (planning/ui-shell
// rulings B2 and B3 retired it), and before that the accent and a beige
// background.

const base = { siteName: "Easy", siteDescription: "AI you get to keep.", version: 1, hasIconAssets: false };

describe("web manifest colours", () => {
  it("are the light page neutral when no topbar colour is set", () => {
    const manifest = buildWebManifest(base);
    expect(DEFAULT_THEME_COLOR).toBe("#fcfcfa");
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
    // The light theme-color is the default; the dark one is the dark page
    // neutral, which a single-colour manifest cannot carry.
    const indexHtml = readFileSync(fileURLToPath(new URL("../../../ui/index.html", import.meta.url)), "utf8");
    const themeColors = [...indexHtml.matchAll(/<meta name="theme-color" content="([^"]+)"/g)].map((m) => m[1]);
    expect(themeColors).toEqual([DEFAULT_THEME_COLOR, "#242422"]);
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
