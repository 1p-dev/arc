import { readFileSync } from "node:fs";
import path from "node:path";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { followThemeColour, repaintThemeColour, THEME_COLOUR } from "@/lib/theme-colour";

/**
 * `theme-color` follows the page in the current theme: Android's status bar, a desktop app window and Chrome's own
 * chrome read it. It is the half of the old status-bar strip painter that stays (private-repo/1p/plans/mobile-shell/,
 * section 01); the strip under an iPhone's clock is a plain row of the phone's frame now (mobile/phone-shell.css,
 * installed-app-shell.test.tsx). No tenant colour reaches either: Branding's colours went on 2026-10-13 (B66).
 */

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

function addThemeColorMeta(content: string, media: string): HTMLMetaElement {
  const meta = document.createElement("meta");
  meta.setAttribute("name", "theme-color");
  meta.setAttribute("content", content);
  meta.setAttribute("media", media);
  document.head.appendChild(meta);
  return meta;
}

let light: HTMLMetaElement;
let dark: HTMLMetaElement;

beforeEach(() => {
  light = addThemeColorMeta("#ffffff", "(prefers-color-scheme: light)");
  dark = addThemeColorMeta("#151921", "(prefers-color-scheme: dark)");
});

afterEach(() => {
  light.remove();
  dark.remove();
  document.documentElement.classList.remove("dark");
});

describe("theme-color", () => {
  it("is the colour at the page's top edge: the page background, or on a phone a page's band of tabs", () => {
    expect(THEME_COLOUR).toBe("hsl(var(--top-edge, var(--background)))");
  });

  it("paints again when asked, for a top edge that changes with no theme class (a band of tabs coming or going)", async () => {
    const stop = followThemeColour(document, "#fdf6e3");
    light.setAttribute("content", "stale");
    try {
      repaintThemeColour(window);
      await waitFor(() => expect(light.getAttribute("content")).toBe("rgb(253, 246, 227)"));
    } finally {
      stop();
    }
  });

  it("points both tags at the colour resolved in the current theme, and puts index.html's back when it stops", () => {
    const stop = followThemeColour(document, "#fdf6e3");
    expect(light.getAttribute("content")).toBe("rgb(253, 246, 227)");
    expect(dark.getAttribute("content")).toBe("rgb(253, 246, 227)");
    stop();
    expect(light.getAttribute("content")).toBe("#ffffff");
    expect(dark.getAttribute("content")).toBe("#151921");
  });

  it("reads the colour again when the theme on <html> changes, since a token's value moves with the theme", async () => {
    const stop = followThemeColour(document, "#fdf6e3");
    light.setAttribute("content", "stale");
    document.documentElement.classList.add("dark");
    try {
      await waitFor(() => expect(light.getAttribute("content")).toBe("rgb(253, 246, 227)"));
    } finally {
      stop();
    }
  });

  it("leaves the tags alone when it cannot resolve the colour", () => {
    const stop = followThemeColour(document, "not a colour");
    expect(light.getAttribute("content")).toBe("#ffffff");
    stop();
  });

  it("is held by the app shell at every width, the desktop included", () => {
    const layout = read("src/components/Layout.tsx");
    expect(layout).toContain("useThemeColour();");
    expect(layout.indexOf("useThemeColour();")).toBeLessThan(layout.indexOf("if (isMobile) {"));
    expect(layout).not.toContain("StatusBarFill");
    expect(layout).not.toContain("topbarColor");
  });
});

describe("the page under the status bar", () => {
  const indexHtml = read("index.html");
  const indexCss = read("src/index.css");
  const sheet = read("src/components/ui/sheet.tsx");

  // Frank, 2026-11-15: the top of the iPhone app is the page's colour, with a clock that reads on it in each theme.
  it("asks iOS for the default status-bar style, in one line of index.html", () => {
    const styles = [...indexHtml.matchAll(/<meta name="apple-mobile-web-app-status-bar-style" content="([^"]+)" \/>/g)];
    expect(styles.map((m) => m[1])).toEqual(["default"]);
  });

  it("gives theme-color the page neutral in light and dark mode", () => {
    const themeColors = [...indexHtml.matchAll(/<meta name="theme-color" content="([^"]+)" media="\(prefers-color-scheme: (light|dark)\)" \/>/g)];
    expect(themeColors.map((m) => [m[2], m[1]])).toEqual([
      ["light", "#fcfcfa"],
      ["dark", "#242422"],
    ]);
  });

  it("paints the strip in the page background on the pages outside the frame, the sign-in page and the gates", () => {
    // The html rule that holds the inset (another html rule sets overscroll).
    const htmlRule = [...indexCss.matchAll(/\n {2}html \{[^}]*\}/g)]
      .map((m) => m[0])
      .find((rule) => rule.includes("padding-top")) ?? "";
    expect(htmlRule).toContain("padding-top: var(--safe-top)");
    expect(htmlRule).toMatch(
      /linear-gradient\(hsl\(var\(--background\)\), hsl\(var\(--background\)\)\) top left \/ 100% var\(--safe-top\) no-repeat/,
    );
  });

  // Under the default style the page starts below the clock's band, so the splash has nothing of the phone's to clear.
  it("covers the whole page with the boot splash, reading none of the phone's room", () => {
    expect(indexHtml).toMatch(/#app-loader \{[^}]*inset: 0;/);
    expect(indexHtml).not.toContain("env(safe-area-inset");
  });

  // Frank, 2026-11-16, from his iPhone: "the page background needs to go up to the header too - not just a white
  // block - it looks like a cutoff line". iOS paints the clock's strip flat in theme-color; the page meets it there.
  it("starts the phone's page at the top edge's own colour and fades the wash in, so the strip meets it with no line", () => {
    const phoneCss = read("src/mobile/phone-shell.css");
    const frame = phoneCss.match(/\n\.phone-frame\.page-backdrop \{([^}]*)\}/)![1];
    expect(frame).toContain(
      "linear-gradient(to bottom, hsl(var(--top-edge, var(--background))), hsl(var(--top-edge, var(--background)) / 0) 112px)",
    );
    expect(frame).toContain("var(--page-wash)");
    expect(indexCss).toMatch(/\n\.page-backdrop \{[^}]*--page-wash:[^}]*background-image: var\(--page-wash\);/);
    // A page with tabs of its own: its band is the top edge, for the top row and theme-color alike.
    expect(phoneCss).toMatch(/html\[data-phone-shell\]:has\(\.phone-frame \[data-page-shell-sticky-header\]\) \{\s*--top-edge: var\(--card\);/);
    expect(phoneCss).toMatch(/\[data-phone-top-row\] \{\s*background-color: hsl\(var\(--top-edge\)\);/);
    expect(read("src/components/PageShell.tsx")).toContain("repaintThemeColour()");
  });

  // Frank, 2026-11-30 (T-d87e5a8054b4): chat sessions keep a flat background instead of the radial page wash,
  // including on phones where the frame's own wash and top fade must step aside so no glow or seam remains.
  it("keeps chat surfaces flat on desktop and phone while leaving non-chat page washes intact", () => {
    const phoneCss = read("src/mobile/phone-shell.css");
    const indexSrc = read("src/pages/Index.tsx");
    const jobTeamSrc = read("src/components/JobTeamPanel.tsx");
    expect(indexSrc).not.toContain("page-backdrop");
    expect(indexSrc).toContain('className="h-full w-full flex flex-col bg-background"');
    expect(jobTeamSrc).not.toContain("page-backdrop");
    expect(jobTeamSrc).toContain("flex-1 min-w-0 min-h-0 relative flex-col bg-background");
    expect(phoneCss).toMatch(
      /\.phone-frame\.page-backdrop:not\(:has\(\[data-phone-page\] \.page-backdrop\)\)\s*\{\s*background-image:\s*none;\s*\}/,
    );
    // Non-chat pages still wear the shared wash.
    expect(read("src/components/PageShell.tsx")).toContain("page-backdrop");
    expect(read("src/pages/Search.tsx")).toContain("page-backdrop");
    expect(read("src/pages/Dashboard.tsx")).toMatch(/<(?:Editable)?PageView\b/);
    expect(read("src/components/pages/PageView.tsx")).toContain("page-backdrop");
  });

  it("starts side sheets below the strip", () => {
    const sides = [...sheet.matchAll(/^\s+(left|right):\s*\n?\s*"([^"]+)"/gm)].map((m) => [m[1], m[2]]);
    expect(sides.map(([side]) => side)).toEqual(["left", "right"]);
    for (const [, classes] of sides) {
      expect(classes).toContain("top-safe-top");
      expect(classes).toContain("bottom-0");
      expect(classes).not.toContain("inset-y-0");
    }
  });
});
