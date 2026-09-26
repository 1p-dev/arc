import { readFileSync } from "node:fs";
import path from "node:path";
import { render } from "@testing-library/react";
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
    expect(root).toContain("overscroll-behavior: none;");
    expect(root).toContain("padding-top: env(safe-area-inset-top, 0px);");
    expect(root).toContain("padding-left: env(safe-area-inset-left, 0px);");
    expect(root).toContain("padding-right: env(safe-area-inset-right, 0px);");
  });

  it("paints #root behind the status bar with the header's own colour, the navy when no page gives one", () => {
    expect(rule("html.installed-app #root")).toContain(
      "background-color: var(--status-bar-colour, hsl(var(--brand-950)));",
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

describe("the header on a phone", () => {
  const layout = read("src/components/Layout.tsx");

  it("is one plain colour, its left-hand colour, while a desktop keeps the gradient", () => {
    expect(layout).toContain('const topbarBackground = isMobile ? "none" : topbarGradient;');
    expect(layout).toContain("{ backgroundColor: topbarBg, backgroundImage: topbarBackground }");
    expect(layout).toContain('const topbarBg = siteSettings.topbarColor || "hsl(var(--brand-950))";');
  });

  it("gives the status-bar strip the same colour and no gradient", () => {
    expect(layout).toContain("<StatusBarFill background={topbarBackground} color={topbarBg} />");
  });

  it("gives the header's buttons the contrast of the topbar colour they now sit on", () => {
    expect(layout).toContain(
      'const topbarIconAutoTriplet = isMobile ? (topbarIsDark ? "0 0% 100%" : "232 21% 6%") : frostIconAutoTriplet;',
    );
  });
});
