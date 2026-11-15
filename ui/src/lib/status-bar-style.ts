/**
 * The iPhone app's status-bar style: the `apple-mobile-web-app-status-bar-style`
 * tag in ui/index.html. iOS reads it from the page when the app is added to the
 * Home Screen, from the live document as it reads the touch icon and the title
 * that `generate-icon.ts` sets, and is expected to keep it for that icon after.
 * The Viewport card on Development Testing switches it on the page for a look
 * at each style (private-repo/1p/plans/mobile-shell/, phase 1).
 */

export const STATUS_BAR_STYLE_META = "apple-mobile-web-app-status-bar-style";

/** The two styles the mobile shell plan weighs: the one served today and the one it recommends. */
export const STATUS_BAR_STYLES = ["black-translucent", "default"] as const;

export type StatusBarStyle = (typeof STATUS_BAR_STYLES)[number];

export function isStatusBarStyle(value: unknown): value is StatusBarStyle {
  return typeof value === "string" && (STATUS_BAR_STYLES as readonly string[]).includes(value);
}

function styleMeta(doc: Document): HTMLMetaElement | null {
  return doc.querySelector<HTMLMetaElement>(`meta[name="${STATUS_BAR_STYLE_META}"]`);
}

/** The style the page's tag asks for now, or null when the page has no tag. */
export function readStatusBarStyle(doc: Document = document): string | null {
  return styleMeta(doc)?.getAttribute("content") ?? null;
}

/**
 * Point the page's tag at a style, adding the tag when the page has none.
 * Returns a function that puts back what was there before, so the choice lasts
 * only while the card that made it is on screen.
 */
export function applyStatusBarStyle(style: StatusBarStyle, doc: Document = document): () => void {
  let meta = styleMeta(doc);
  const previous = meta?.getAttribute("content") ?? null;
  const added = meta === null;
  if (!meta) {
    meta = doc.createElement("meta");
    meta.setAttribute("name", STATUS_BAR_STYLE_META);
    doc.head.appendChild(meta);
  }
  meta.setAttribute("content", style);
  const tag = meta;
  return () => {
    if (added) tag.remove();
    else if (previous === null) tag.removeAttribute("content");
    else tag.setAttribute("content", previous);
  };
}
