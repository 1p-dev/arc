import { readFileSync } from "node:fs";
import path from "node:path";
import { render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StatusBarFill } from "@/components/mobile/StatusBarFill";
import { INSTALLED_APP_CLASS, isInstalledApp, markInstalledApp } from "@/lib/installed-app";

/**
 * #873: in the installed iPhone app a faded band sat under the status bar.
 * html's top padding made the document taller than the screen by the inset,
 * so the root could scroll by that much and iOS 26 drew its scroll-edge blur
 * there. A fixed, full-screen #root holding that padding cleared it on the
 * operator's phone (the diagnostic's `shell` mode). It applies in the
 * installed app only; a browser tab is unchanged.
 */

function fakeWindow(opts: { standalone?: boolean; displayModeStandalone?: boolean; matchMediaThrows?: boolean }): Window {
  return {
    navigator: { standalone: opts.standalone },
    matchMedia: (query: string) => {
      if (opts.matchMediaThrows) throw new Error("no matchMedia");
      return { matches: query === "(display-mode: standalone)" && Boolean(opts.displayModeStandalone) };
    },
  } as unknown as Window;
}

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

afterEach(() => {
  document.documentElement.classList.remove(INSTALLED_APP_CLASS);
  document.documentElement.style.removeProperty("--status-bar-colour");
});

describe("installed-app scoping", () => {
  it("is the installed app on iOS's navigator.standalone", () => {
    expect(isInstalledApp(fakeWindow({ standalone: true }))).toBe(true);
  });

  it("is the installed app on display-mode: standalone", () => {
    expect(isInstalledApp(fakeWindow({ displayModeStandalone: true }))).toBe(true);
  });

  it("is a browser tab otherwise, and when matchMedia is missing", () => {
    expect(isInstalledApp(fakeWindow({}))).toBe(false);
    expect(isInstalledApp(fakeWindow({ standalone: false, matchMediaThrows: true }))).toBe(false);
  });

  it("marks <html> only in the installed app", () => {
    expect(markInstalledApp(document, fakeWindow({}))).toBe(false);
    expect(document.documentElement.classList.contains(INSTALLED_APP_CLASS)).toBe(false);
    expect(markInstalledApp(document, fakeWindow({ standalone: true }))).toBe(true);
    expect(document.documentElement.classList.contains(INSTALLED_APP_CLASS)).toBe(true);
  });

  it("is marked before the first render", () => {
    const main = read("src/main.tsx");
    expect(main.indexOf("markInstalledApp();")).toBeGreaterThan(0);
    expect(main.indexOf("markInstalledApp();")).toBeLessThan(main.indexOf("createRoot(rootEl)"));
  });
});

describe("the installed app's shell", () => {
  const css = read("src/index.css");
  const rule = (selector: string) => {
    const at = css.indexOf(`${selector} {`);
    return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
  };

  it("moves html's padding onto a fixed, full-screen #root, so the document is never taller than the screen", () => {
    const html = rule("html.installed-app");
    expect(html).toContain("padding: 0;");
    expect(html).toContain("--app-shell-top: env(safe-area-inset-top, 0px);");

    const root = rule("html.installed-app #root");
    expect(root).toContain("position: fixed;");
    expect(root).toContain("inset: 0;");
    expect(root).toContain("overflow-y: auto;");
    // Across it is auto, so a sideways swipe goes on to html's none and is not taken for the back swipe; down it
    // stays none (page-overscroll.test.ts).
    expect(root).toContain("overscroll-behavior: auto none;");
    expect(root).toContain("padding-top: env(safe-area-inset-top, 0px);");
    expect(root).toContain("padding-left: env(safe-area-inset-left, 0px);");
    expect(root).toContain("padding-right: env(safe-area-inset-right, 0px);");
  });

  it("paints #root behind the status bar with the shell's colour, the page background when no page gives one", () => {
    expect(rule("html.installed-app #root")).toContain(
      "background-color: var(--status-bar-colour, hsl(var(--background)));",
    );
  });

  it("shortens pages sized to the viewport by the inset, so they fit without scrolling", () => {
    expect(rule("html.installed-app #root .min-h-screen")).toContain("min-height: calc(100vh - var(--app-shell-top));");
    expect(rule("html.installed-app #root .h-screen")).toContain("height: calc(100vh - var(--app-shell-top));");
    expect(rule("html.installed-app #root .h-dvh")).toContain("height: calc(100dvh - var(--app-shell-top));");
    // The main layout sizes itself inline, so it subtracts the same inset.
    expect(read("src/components/Layout.tsx")).toContain(
      'height: "calc(100dvh - var(--debug-panel-h, 0px) - var(--app-shell-top, 0px))",',
    );
  });

  it("leaves a browser tab as it was: every shell rule is scoped to the installed app", () => {
    const shellRules = [...css.matchAll(/^\s*([^{}\n]*#root[^{}\n]*)\{/gm)].map((m) => m[1].trim());
    expect(shellRules.length).toBeGreaterThan(0);
    for (const selector of shellRules) expect(selector.startsWith("html.installed-app")).toBe(true);
  });
});

describe("StatusBarFill hands its colour to the shell", () => {
  it("publishes --status-bar-colour while mounted, and takes it back", () => {
    const { unmount } = render(<StatusBarFill background="none" color="#fdf6e3" />);
    expect(document.documentElement.style.getPropertyValue("--status-bar-colour")).toBe("rgb(253, 246, 227)");
    unmount();
    expect(document.documentElement.style.getPropertyValue("--status-bar-colour")).toBe("");
  });
});

describe("the status bar without a top bar (private-repo/1p/plans/ui-shell/, Phase 3b)", () => {
  const layout = read("src/components/Layout.tsx");

  it("continues the page background into the strip on every tenant: Branding has no Topbar colour any more (B66)", () => {
    expect(layout).toContain('const statusBarColour = "hsl(var(--background))";');
    expect(layout).not.toContain("topbarColor");
    expect(layout).toContain('<StatusBarFill background="none" color={statusBarColour} />');
    // The bar and everything that coloured it are gone.
    expect(layout).not.toMatch(/<header\b/);
    expect(layout).not.toContain("topbarBg");
    expect(layout).not.toContain("topbarIsDark");
    expect(layout).not.toContain("--topbar-icon-color");
    expect(layout).not.toContain("backgroundImage");
  });

  it("follows the page background in the theme the page is in, not the one it mounted in", async () => {
    const { unmount } = render(<StatusBarFill background="none" color="#fdf6e3" />);
    document.documentElement.style.setProperty("--status-bar-colour", "stale");
    document.documentElement.classList.add("dark");
    try {
      await waitFor(() =>
        expect(document.documentElement.style.getPropertyValue("--status-bar-colour")).toBe("rgb(253, 246, 227)"),
      );
    } finally {
      document.documentElement.classList.remove("dark");
      unmount();
    }
  });
});
