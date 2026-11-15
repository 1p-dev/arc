import { useLayoutEffect } from "react";

/** The colour the browser's own chrome wears: the page background, in every theme and on every tenant (B66). */
export const THEME_COLOUR = "hsl(var(--background))";

/**
 * Keeps `<meta name="theme-color">` in step with the page's colour in the current theme, and returns the function that
 * stops it and puts index.html's values back. Android's status bar, a desktop app window and Chrome's own chrome read
 * the tag, and each picks its own text colour for it. index.html ships the light and dark page neutrals by the
 * phone's colour scheme; the app's theme is its own choice (light by default, whatever the phone's), so the tag
 * follows the theme instead.
 *
 * A token such as `hsl(var(--background))` is resolved through a hidden probe into the colour it is in the current
 * theme, and read again whenever the theme class or attribute on <html> changes (next-themes sets it after its
 * children have rendered). This is the half of the old status-bar strip painter that stays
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
  const observer = typeof MutationObserver === "undefined" ? null : new MutationObserver(paint);
  observer?.observe(root, { attributes: true, attributeFilter: ["class", "data-theme"] });
  return () => {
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
