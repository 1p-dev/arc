import { useLayoutEffect } from "react";

/**
 * The colour the browser's own chrome wears: the colour at the page's top edge, in every theme and on every tenant
 * (B66). That is the page background, or on a phone a page's band of tabs (`--top-edge`, mobile/phone-shell.css):
 * under the installed iPhone app's `default` status-bar style iOS paints the clock's strip flat in this colour, so it
 * must be exactly the page's top edge or the two meet in a line (Frank, 2026-11-16).
 */
export const THEME_COLOUR = "hsl(var(--top-edge, var(--background)))";

/** Every live follower's painter, for a change at the top edge that no class on <html> announces. */
const painters = new Set<() => void>();

/**
 * Paints `theme-color` again on the next frame, once the DOM has settled: for a change to the page's top edge that
 * no theme class announces, such as a page with its own band of tabs coming or going on a phone (PageShell).
 */
export function repaintThemeColour(win: Window | undefined = typeof window === "undefined" ? undefined : window): void {
  if (!win || painters.size === 0) return;
  win.requestAnimationFrame(() => {
    for (const paint of painters) paint();
  });
}

/**
 * Keeps `<meta name="theme-color">` in step with the page's colour in the current theme, and returns the function that
 * stops it and puts index.html's values back. Android's status bar, a desktop app window and Chrome's own chrome read
 * the tag, and each picks its own text colour for it. index.html ships the light and dark page neutrals by the
 * phone's colour scheme; the app's theme is its own choice (light by default, whatever the phone's), so the tag
 * follows the theme instead.
 *
 * A token such as `hsl(var(--background))` is resolved through a hidden probe into the colour it is in the current
 * theme, and read again whenever the theme class or attribute on <html> changes (next-themes sets it after its
 * children have rendered), and when `repaintThemeColour` asks. This is the half of the old status-bar strip painter that stays
 * (private-repo/1p/plans/mobile-shell/, section 01): the strip under the clock is now a plain row of the phone's
 * frame (mobile/phone-shell.css).
 */
export function followThemeColour(doc: Document = document, colour: string = THEME_COLOUR): () => void {
  const root = doc.documentElement;
  const metas = Array.from(doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
  if (metas.length === 0) return () => {};
  const previous = metas.map((meta) => meta.getAttribute("content"));
  const probe = doc.createElement("span");
  probe.hidden = true;
  doc.body.appendChild(probe);
  const view = doc.defaultView;
  const paint = () => {
    probe.style.backgroundColor = "";
    probe.style.backgroundColor = colour;
    const resolved = probe.style.backgroundColor && view ? view.getComputedStyle(probe).backgroundColor : "";
    if (resolved) for (const meta of metas) meta.setAttribute("content", resolved);
  };
  paint();
  painters.add(paint);
  const observer = typeof MutationObserver === "undefined" ? null : new MutationObserver(paint);
  // data-phone-shell: the phone's frame comes and goes with the width, and with it a band's --top-edge.
  observer?.observe(root, { attributes: true, attributeFilter: ["class", "data-theme", "data-phone-shell"] });
  return () => {
    painters.delete(paint);
    observer?.disconnect();
    probe.remove();
    metas.forEach((meta, index) => {
      const value = previous[index];
      if (value === null) meta.removeAttribute("content");
      else meta.setAttribute("content", value);
    });
  };
}

/** The app shell's hold on `theme-color` while it is mounted, at every width. */
export function useThemeColour(): void {
  useLayoutEffect(() => followThemeColour(), []);
}
