/**
 * Where a hosted page in a page tab says it is. A hosted site is served from an address of its own,
 * so the tab can no longer read its frame's location; the runtime puts one line in every page it serves that posts the
 * page's path to the window framing it (`runtime/src/agents/tools/host-site-page-head.ts`, which owns the channel
 * name; a parity test there pins this copy).
 */

/** The message channel a framed hosted page posts its path on. */
export const HOSTED_PAGE_LOCATION_CHANNEL = "player-one:hosted-page-location";

/** Stands in for the site when a path is resolved, so `..` and `%2e` are settled the way a browser settles them. */
const SAME_SITE = "http://same-site.invalid";

const MAX_LOCATION_LENGTH = 2048;

/**
 * The path a hosted page's message reports, settled and checked: a path inside `site` (`/__files__/<mount>/`), or
 * null. The page writes the message, so nothing is taken on trust: a path that leaves the site, carries control
 * characters or is not one of the page's own spellings is refused.
 */
export function hostedPageLocationOf(data: unknown, site: string): string | null {
  if (!data || typeof data !== "object") return null;
  const message = data as { channel?: unknown; location?: unknown };
  if (message.channel !== HOSTED_PAGE_LOCATION_CHANNEL || typeof message.location !== "string") return null;
  const raw = message.location;
  // eslint-disable-next-line no-control-regex -- refusing control characters is the point
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.length > MAX_LOCATION_LENGTH || /[\u0000-\u001f\u007f\\]/.test(raw)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw, SAME_SITE);
  } catch {
    return null;
  }
  if (parsed.origin !== SAME_SITE) return null;
  if (!parsed.pathname.startsWith(site) || pathInSite(parsed.pathname.slice(site.length)) === null) return null;
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/**
 * What an address names inside its site, decoded as the server decodes it, or null when it isn't a path in that site.
 */
export function pathInSite(encoded: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(encoded);
  } catch {
    return null;
  }
  // eslint-disable-next-line no-control-regex -- refusing control characters is the point
  if (/[\u0000-\u001f\u007f\\]/.test(path)) return null;
  return path.split("/").some((segment) => segment === "." || segment === "..") ? null : path;
}

/** The hosted site a page tab's start path belongs to (`/__files__/<mount>/`), or null for any other page. */
export function hostedSiteOf(path: string | null): string | null {
  return path?.match(/^\/__files__\/[^/?#]+\//)?.[0] ?? null;
}
