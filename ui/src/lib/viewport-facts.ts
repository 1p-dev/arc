/**
 * What the phone reports about its screen, read in one pass for the Viewport
 * card on Development Testing (private-repo/1p/plans/mobile-shell/, phase 1).
 * What iOS does in the installed app cannot be reproduced on a dev machine, so
 * these numbers, read on Frank's iPhone, decide where the phone's frame takes
 * its height, and show the two settings that might pick the clock's colour.
 *
 * A measuring tool, not layout: it is the one place outside the shell that
 * reads the safe-area insets, and it reads them only to print them.
 */
import { MAIN_CONTENT_ID } from "@/components/shell/SkipToContent";
import { readStatusBarStyle } from "@/lib/status-bar-style";

export type BoxFact = { top: number; bottom: number; height: number } | null;

export type ViewportFacts = {
  measuredAt: string;
  address: string;
  userAgent: string;
  displayMode: string;
  navigatorStandalone: boolean | null;
  installedAppClass: boolean;
  statusBarStyle: string | null;
  themeColours: string[];
  appTheme: "light" | "dark";
  phoneScheme: "light" | "dark";
  pixelRatio: number;
  orientation: string;
  screen: { width: number; height: number; availHeight: number };
  inner: { width: number; height: number };
  clientHeight: number;
  scrollHeight: number;
  visualViewport: { height: number; offsetTop: number; pageTop: number; scale: number } | null;
  units: { vh: number | null; svh: number | null; lvh: number | null; dvh: number | null };
  fixedBox: BoxFact;
  insets: { top: number; right: number; bottom: number; left: number };
  root: BoxFact;
  shell: BoxFact;
  main: BoxFact;
  bottomBar: BoxFact;
};

const DISPLAY_MODES = ["fullscreen", "standalone", "minimal-ui", "browser"] as const;

/** The bottom bar's own name (`src/mobile/BottomBar.tsx`); it is on the page only at phone width. */
export const BOTTOM_BAR_SELECTOR = 'nav[aria-label="Primary navigation"]';

function boxOf(element: Element | null): BoxFact {
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  return { top: rect.top, bottom: rect.bottom, height: rect.height };
}

/** A hidden fixed box, styled one property at a time (the CSP allows the CSSOM, not markup). */
function withProbe<T>(doc: Document, styles: Record<string, string>, read: (probe: HTMLElement) => T): T {
  const probe = doc.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  const base: Record<string, string> = { position: "fixed", visibility: "hidden", "pointer-events": "none", top: "0", left: "0", width: "0" };
  for (const [name, value] of Object.entries({ ...base, ...styles })) probe.style.setProperty(name, value);
  doc.body.appendChild(probe);
  try {
    return read(probe);
  } finally {
    probe.remove();
  }
}

/** `100<unit>` in pixels, or null where the browser does not know the unit. */
function unitHeight(doc: Document, unit: string): number | null {
  return withProbe(doc, {}, (probe) => {
    probe.style.setProperty("height", `100${unit}`);
    if (!probe.style.getPropertyValue("height")) return null;
    return probe.getBoundingClientRect().height;
  });
}

function readInsets(doc: Document, win: Window): ViewportFacts["insets"] {
  return withProbe(
    doc,
    {
      "padding-top": "env(safe-area-inset-top, 0px)",
      "padding-right": "env(safe-area-inset-right, 0px)",
      "padding-bottom": "env(safe-area-inset-bottom, 0px)",
      "padding-left": "env(safe-area-inset-left, 0px)",
    },
    (probe) => {
      const style = win.getComputedStyle(probe);
      const px = (value: string) => Number.parseFloat(value) || 0;
      return { top: px(style.paddingTop), right: px(style.paddingRight), bottom: px(style.paddingBottom), left: px(style.paddingLeft) };
    },
  );
}

function matches(win: Window, query: string): boolean {
  try {
    return win.matchMedia(query).matches;
  } catch {
    return false;
  }
}

/** The outermost box holding the page's `<main>` under `#root`: the app's shell, whatever its markup. */
function shellOf(doc: Document): Element | null {
  const main = doc.getElementById(MAIN_CONTENT_ID);
  const root = doc.getElementById("root");
  if (!main || !root) return null;
  let node: Element = main;
  while (node.parentElement && node.parentElement !== root) node = node.parentElement;
  return node.parentElement === root ? node : null;
}

export function readViewportFacts(win: Window = window, doc: Document = win.document): ViewportFacts {
  const html = doc.documentElement;
  const nav = win.navigator as Navigator & { standalone?: boolean };
  const vv = win.visualViewport;
  return {
    measuredAt: new Date().toISOString(),
    address: `${win.location.origin}${win.location.pathname}`,
    userAgent: nav.userAgent,
    displayMode: DISPLAY_MODES.find((mode) => matches(win, `(display-mode: ${mode})`)) ?? "unknown",
    navigatorStandalone: typeof nav.standalone === "boolean" ? nav.standalone : null,
    installedAppClass: html.classList.contains("installed-app"),
    statusBarStyle: readStatusBarStyle(doc),
    themeColours: Array.from(doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')).map(
      (meta) => meta.getAttribute("content") ?? "",
    ),
    appTheme: html.classList.contains("dark") ? "dark" : "light",
    phoneScheme: matches(win, "(prefers-color-scheme: dark)") ? "dark" : "light",
    pixelRatio: win.devicePixelRatio,
    orientation: win.screen.orientation?.type ?? (win.innerWidth > win.innerHeight ? "landscape" : "portrait"),
    screen: { width: win.screen.width, height: win.screen.height, availHeight: win.screen.availHeight },
    inner: { width: win.innerWidth, height: win.innerHeight },
    clientHeight: html.clientHeight,
    scrollHeight: html.scrollHeight,
    visualViewport: vv ? { height: vv.height, offsetTop: vv.offsetTop, pageTop: vv.pageTop, scale: vv.scale } : null,
    units: { vh: unitHeight(doc, "vh"), svh: unitHeight(doc, "svh"), lvh: unitHeight(doc, "lvh"), dvh: unitHeight(doc, "dvh") },
    fixedBox: withProbe(doc, { inset: "0", width: "auto" }, (probe) => boxOf(probe)),
    insets: readInsets(doc, win),
    root: boxOf(doc.getElementById("root")),
    shell: boxOf(shellOf(doc)),
    main: boxOf(doc.getElementById(MAIN_CONTENT_ID)),
    bottomBar: boxOf(doc.querySelector(BOTTOM_BAR_SELECTOR)),
  };
}
