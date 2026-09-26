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
