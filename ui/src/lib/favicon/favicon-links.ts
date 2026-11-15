/**
 * THE ONE WRITER OF THE PAGE'S ICON LINKS.
 *
 * Two things want the browser tab's icon. Branding sets the installation's own
 * (`updateAppIcons` in lib/generate-icon.ts: the Branding page's app icon, the
 * product's PNG, or a generated initial), and the shell draws the open agent's
 * or project's face over it (components/shell/Favicon.tsx). The face is an
 * override: clearing it puts back exactly what Branding last asked for, even
 * when Branding changed while the face was showing, so neither writer has to
 * know about the other.
 */

/** The rels a browser reads the tab icon from; index.html links two `icon`s. */
const FAVICON_RELS: ReadonlySet<string> = new Set(["icon", "shortcut icon"]);

type LinkState = { href: string; type: string | null };

/** What each favicon link shows without an override: Branding's, or index.html's. */
const brandOf = new WeakMap<HTMLLinkElement, LinkState>();
let override: string | null = null;

function linksFor(rel: string, create: boolean): HTMLLinkElement[] {
  const links = [...document.querySelectorAll<HTMLLinkElement>(`link[rel="${rel}"]`)];
  if (links.length === 0 && create) {
    const el = document.createElement("link");
    el.rel = rel;
    document.head.appendChild(el);
    links.push(el);
  }
  return links;
}

function write(el: HTMLLinkElement, { href, type }: LinkState): void {
  if (type === null) el.removeAttribute("type");
  else el.type = type;
  // A link the override added had no href before it; an empty one would ask
  // for the page itself as the icon.
  if (!href) el.removeAttribute("href");
  else if (el.getAttribute("href") !== href) el.setAttribute("href", href);
}

/**
 * Point every link of this rel at the href, or add one if there is none.
 * index.html links two icons (the .ico and the .png); updating only the first
 * left the second on the old asset, and a browser may pick either. A favicon
 * link under an override keeps the override and remembers this for later.
 */
export function setIconLink(rel: string, href: string, type?: string): void {
  const isFavicon = FAVICON_RELS.has(rel);
  for (const el of linksFor(rel, true)) {
    const state: LinkState = { href, type: type ?? el.getAttribute("type") };
    if (isFavicon) brandOf.set(el, state);
    if (!isFavicon || override === null) write(el, state);
  }
}

/**
 * Show this PNG (a data: URL) as the tab icon, or, with null, go back to the
 * installation's own. Data URLs only: an object URL would need revoking, and
 * a `data:` one is plain text that nothing has to clean up.
 */
export function setFaviconOverride(href: string | null): void {
  if (href === override) return;
  override = href;
  for (const rel of FAVICON_RELS) {
    for (const el of linksFor(rel, href !== null && rel === "icon")) {
      if (!brandOf.has(el)) {
        brandOf.set(el, { href: el.getAttribute("href") ?? "", type: el.getAttribute("type") });
      }
      write(el, href === null ? brandOf.get(el)! : { href, type: "image/png" });
    }
  }
}
