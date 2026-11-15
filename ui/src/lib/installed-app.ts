import { readStatusBarStyle } from "@/lib/status-bar-style";

/**
 * Whether the page runs as the installed app (added to the Home Screen, or a
 * desktop app window) rather than in a browser tab.
 *
 * `display-mode: standalone` is the standard signal; iOS also reports
 * `navigator.standalone`, which is checked first because it is the one iOS
 * has always set for Home Screen apps.
 */
export function isInstalledApp(win: Window = window): boolean {
  const nav = win.navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  try {
    return win.matchMedia("(display-mode: standalone)").matches;
  } catch {
    return false;
  }
}

/** The class on <html> that index.css keys the installed app's fixed shell on. */
export const INSTALLED_APP_CLASS = "installed-app";

/**
 * Mark <html> when the page runs as the installed app, before the first
 * render. In the installed iPhone app the document must never be taller than
 * the screen: html's top padding made it taller by the status-bar inset, the
 * page could scroll by that much, and iOS 26 drew its scroll-edge blur under
 * the status bar as a faded band (#873). With the class, #root is the fixed
 * page and holds that padding instead (index.css).
 */
export function markInstalledApp(doc: Document = document, win: Window = window): boolean {
  const installed = isInstalledApp(win);
  if (installed) doc.documentElement.classList.add(INSTALLED_APP_CLASS);
  return installed;
}

/** iOS's status-bar style under which it writes a white clock over the page, whatever the page's colour. */
const WHITE_CLOCK_STYLE = "black-translucent";

/**
 * Where an iPhone writes a white clock over the top of the page: an app added to the Home Screen
 * (`navigator.standalone`, which only iOS reports) whose status-bar style is `black-translucent`. The style is the one
 * line in ui/index.html (lib/status-bar-style.ts reads it); under `default` iOS picks a clock that reads on the page.
 */
export function writesWhiteClock(doc: Document = document, win: Window = window): boolean {
  const nav = win.navigator as Navigator & { standalone?: boolean };
  return nav.standalone === true && readStatusBarStyle(doc) === WHITE_CLOCK_STYLE;
}

/** What the status-bar floor reads: whether the page is a Home Screen app, and the page's and the screen's sizes. */
export interface StatusBarFacts {
  standalone: boolean;
  innerWidth: number;
  innerHeight: number;
  screenWidth: number;
  screenHeight: number;
}

/**
 * The least room to keep for the clock at the top of a Home Screen app on an iPhone, in px, or 0 for none.
 *
 * A zero top inset is not trusted alone there (WebKit bug 301994: from iOS 26.1, and again in the iOS 27 betas, an
 * installed app's top safe-area inset read 0 while the status bar stayed drawn, and in one report a frosted
 * system bar covered the top of the page and the button under it). Where the page reaches the screen's top, the page
 * is the screen's height in portrait, and something is drawn over its top: the clock and battery need about 50px on an
 * iPhone with a notch or a Dynamic Island (812 points tall and up) and 20px on one with a Home button. Where the page
 * is shorter than the screen, it starts below a band iOS draws itself, and nothing of it is under the clock, so no
 * floor. Held sideways, an iPhone shows no status bar. The tokens take the larger of the floor and the inset the phone
 * reports (index.css), so a phone that reports its inset is untouched.
 */
export function statusBarFloorPx(facts: StatusBarFacts): number {
  if (!facts.standalone) return 0;
  if (facts.innerHeight <= facts.innerWidth) return 0;
  const tall = Math.max(facts.screenWidth, facts.screenHeight);
  if (facts.innerHeight < tall - 1) return 0;
  return tall >= 812 ? 50 : 20;
}

/**
 * Marks <html> with what the status bar asks of the page, before the first render: `data-status-bar-clock="white"`
 * where iOS writes a white clock (the phone's frame then paints the strip under it dark in the light theme,
 * mobile/phone-shell.css), and the status-bar floor (`data-status-bar-floor` and `--status-bar-floor`, which index.css
 * folds into the top safe-area token), kept up to date as the phone turns.
 */
export function markStatusBar(doc: Document = document, win: Window = window): () => void {
  const html = doc.documentElement;
  if (writesWhiteClock(doc, win)) html.setAttribute("data-status-bar-clock", "white");
  const nav = win.navigator as Navigator & { standalone?: boolean };
  if (nav.standalone !== true) return () => {};
  const apply = () => {
    const floor = statusBarFloorPx({
      standalone: true,
      innerWidth: win.innerWidth,
      innerHeight: win.innerHeight,
      screenWidth: win.screen.width,
      screenHeight: win.screen.height,
    });
    if (floor > 0) {
      html.setAttribute("data-status-bar-floor", "");
      html.style.setProperty("--status-bar-floor", `${floor}px`);
    } else {
      html.removeAttribute("data-status-bar-floor");
      html.style.removeProperty("--status-bar-floor");
    }
  };
  apply();
  win.addEventListener("resize", apply);
  return () => win.removeEventListener("resize", apply);
}
