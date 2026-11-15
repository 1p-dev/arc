import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  INSTALLED_APP_CLASS,
  isInstalledApp,
  markInstalledApp,
  markStatusBar,
  statusBarFloorPx,
  writesWhiteClock,
} from "@/lib/installed-app";

/**
 * #873: in the installed iPhone app a faded band sat under the status bar.
 * html's top padding made the document taller than the screen by the inset,
 * so the root could scroll by that much and iOS 26 drew its scroll-edge blur
 * there. A fixed, full-screen #root holding that padding cleared it on the
 * operator's phone, and still does for the pages outside the phone's frame
 * (the sign-in page, the gates, the desktop's shell in an app window). On a
 * phone the frame holds the room itself, #root only clips, and the document
 * is the screen (private-repo/1p/plans/mobile-shell/, sections 01 to 03).
 */

function fakeWindow(opts: {
  standalone?: boolean;
  displayModeStandalone?: boolean;
  matchMediaThrows?: boolean;
  inner?: [number, number];
  screen?: [number, number];
}): Window {
  const [innerWidth, innerHeight] = opts.inner ?? [430, 932];
  const [width, height] = opts.screen ?? [430, 932];
  return {
    navigator: { standalone: opts.standalone },
    matchMedia: (query: string) => {
      if (opts.matchMediaThrows) throw new Error("no matchMedia");
      return { matches: query === "(display-mode: standalone)" && Boolean(opts.displayModeStandalone) };
    },
    innerWidth,
    innerHeight,
    screen: { width, height },
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as Window;
}

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

function setStatusBarStyle(content: string | null): void {
  document.head.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.remove();
  if (content === null) return;
  const meta = document.createElement("meta");
  meta.setAttribute("name", "apple-mobile-web-app-status-bar-style");
  meta.setAttribute("content", content);
  document.head.appendChild(meta);
}

afterEach(() => {
  const html = document.documentElement;
  html.classList.remove(INSTALLED_APP_CLASS);
  html.removeAttribute("data-status-bar-clock");
  html.removeAttribute("data-status-bar-floor");
  html.style.removeProperty("--status-bar-floor");
  setStatusBarStyle(null);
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
    expect(main.indexOf("markStatusBar();")).toBeGreaterThan(0);
    expect(main.indexOf("markStatusBar();")).toBeLessThan(main.indexOf("createRoot(rootEl)"));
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
    expect(html).toContain("--app-shell-top: var(--safe-top);");

    const root = rule("html.installed-app #root");
    expect(root).toContain("position: fixed;");
    expect(root).toContain("inset: 0;");
    expect(root).toContain("overflow-y: auto;");
    // Across it is auto, so a sideways swipe goes on to html's none and is not taken for the back swipe; down it
    // stays none (page-overscroll.test.ts).
    expect(root).toContain("overscroll-behavior: auto none;");
    expect(root).toContain("padding-top: var(--safe-top);");
    expect(root).toContain("padding-left: var(--safe-left);");
    expect(root).toContain("padding-right: var(--safe-right);");
  });

  it("paints #root behind the status bar in the page background", () => {
    expect(rule("html.installed-app #root")).toContain("background-color: hsl(var(--background));");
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

describe("the phone's frame holds the phone's room", () => {
  const frame = read("src/mobile/phone-shell.css");
  const block = (selector: string) => {
    const at = frame.indexOf(`${selector} {`);
    return at < 0 ? "" : frame.slice(at, frame.indexOf("}", at));
  };

  it("takes the screen's height from one source, anchored at the top, and never from html", () => {
    expect(block(":root")).toContain("--phone-frame-height: 100dvh;");
    const box = block(".phone-frame");
    expect(box).toContain("position: fixed;");
    expect(box).toContain("height: calc(var(--phone-frame-height) - var(--debug-panel-h, 0px));");
    expect(box).not.toMatch(/bottom:/);
    expect(box).not.toMatch(/100%/);
  });

  it("clips and never scrolls, and neither do #root and the document while it is up", () => {
    expect(block(".phone-frame")).toContain("overflow: clip;");
    expect(block("html[data-phone-shell] #root")).toContain("overflow: clip;");
    expect(block("html[data-phone-shell] #root")).toContain("position: static;");
    expect(block("html[data-phone-shell]")).toContain("padding: 0;");
  });

  it("wears one wash from the screen's top, a page's own stepping aside inside it, so no seam shows", () => {
    expect(block(".phone-frame.page-backdrop .page-backdrop")).toContain("background-color: transparent;");
    expect(block(".phone-frame.page-backdrop .page-backdrop")).toContain("background-image: none;");
  });

  it("zeroes the home indicator's room for the whole frame while the keyboard is open", () => {
    expect(block('.phone-frame[data-keyboard="open"]')).toContain("--safe-bottom: 0px;");
  });

  it("paints nothing of its own in the clock's room, the frame's ground showing, and dark only under a white clock in the light theme", () => {
    expect(block(".phone-frame__strip")).toContain("height: var(--safe-top);");
    expect(block(".phone-frame__strip")).not.toMatch(/background/);
    expect(block(".phone-frame")).toContain("background-color: hsl(var(--background));");
    expect(block('html[data-status-bar-clock="white"]:not(.dark) .phone-frame__strip')).toContain(
      "background: hsl(var(--primary));",
    );
  });
});

describe("the iPhone's status bar", () => {
  it("writes a white clock only in a Home Screen app under black-translucent", () => {
    setStatusBarStyle("black-translucent");
    expect(writesWhiteClock(document, fakeWindow({ standalone: true }))).toBe(true);
    // A browser tab, Android's installed app (no navigator.standalone) and the default style do not.
    expect(writesWhiteClock(document, fakeWindow({}))).toBe(false);
    expect(writesWhiteClock(document, fakeWindow({ displayModeStandalone: true }))).toBe(false);
    setStatusBarStyle("default");
    expect(writesWhiteClock(document, fakeWindow({ standalone: true }))).toBe(false);
  });

  it("marks <html> for the strip under a white clock, and not otherwise", () => {
    setStatusBarStyle("black-translucent");
    markStatusBar(document, fakeWindow({}));
    expect(document.documentElement.getAttribute("data-status-bar-clock")).toBeNull();
    markStatusBar(document, fakeWindow({ standalone: true }));
    expect(document.documentElement.getAttribute("data-status-bar-clock")).toBe("white");
  });

  // WebKit bug 301994: from iOS 26.1 an installed app's top inset could read 0 with the status bar still drawn.
  it("keeps a floor for the clock where a Home Screen app's page is the whole screen", () => {
    const facts = { standalone: true, innerWidth: 430, innerHeight: 932, screenWidth: 430, screenHeight: 932 };
    expect(statusBarFloorPx(facts)).toBe(50);
    // A Home button iPhone needs the classic 20.
    expect(statusBarFloorPx({ ...facts, innerWidth: 375, innerHeight: 667, screenWidth: 375, screenHeight: 667 })).toBe(20);
  });

  it("keeps none where the page starts below a band iOS draws, in a tab, or held sideways", () => {
    const facts = { standalone: true, innerWidth: 402, innerHeight: 812, screenWidth: 402, screenHeight: 874 };
    // The bug's other form: the page is 62px short of the screen, below the band, so none of it is under the clock.
    expect(statusBarFloorPx(facts)).toBe(0);
    expect(statusBarFloorPx({ ...facts, innerHeight: 874, standalone: false })).toBe(0);
    expect(statusBarFloorPx({ ...facts, innerWidth: 874, innerHeight: 402 })).toBe(0);
  });

  it("folds the floor into the top token, the larger one winning, so a phone that reports its inset is untouched", () => {
    const css = read("src/index.css");
    expect(css).toMatch(
      /html\[data-status-bar-floor\] \{\s*--safe-top: max\(env\(safe-area-inset-top, 0px\), var\(--status-bar-floor, 0px\)\);/,
    );
    markStatusBar(document, fakeWindow({ standalone: true }));
    expect(document.documentElement.hasAttribute("data-status-bar-floor")).toBe(true);
    expect(document.documentElement.style.getPropertyValue("--status-bar-floor")).toBe("50px");
    markStatusBar(document, fakeWindow({ standalone: true, inner: [430, 873] }));
    expect(document.documentElement.hasAttribute("data-status-bar-floor")).toBe(false);
  });
});
