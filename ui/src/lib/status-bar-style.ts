/**
 * The iPhone app's status-bar style: the `apple-mobile-web-app-status-bar-style` tag in ui/index.html, `default` since
 * Frank's answer (private-repo/1p/plans/mobile-shell/decisions/2026-nov/01-full-screen.md). iOS reads it once, when
 * the app is added to the Home Screen, and keeps it for that icon. The Viewport card on Development Testing prints it.
 */

export const STATUS_BAR_STYLE_META = "apple-mobile-web-app-status-bar-style";

/** The style the page's tag asks for now, or null when the page has no tag. */
export function readStatusBarStyle(doc: Document = document): string | null {
  return doc.querySelector<HTMLMetaElement>(`meta[name="${STATUS_BAR_STYLE_META}"]`)?.getAttribute("content") ?? null;
}
