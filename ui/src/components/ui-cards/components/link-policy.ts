/**
 * The protocol allow-list for anything a card can open: `https:` and `mailto:`
 * only, as the canon's LINK_PROTOCOLS (planning/ui-cards/DESIGN.md section 1:
 * `openUrl` is not registered and links go only through an Easy `Link`). A
 * literal href is refused by the validator before storage; a bound one reaches
 * the renderer, which asks here before drawing an anchor.
 */

const ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(["https:", "mailto:"]);

/** True for an absolute `https:` or `mailto:` URL that the URL parser accepts. */
export function isAllowedLinkHref(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) return false;
  if (url.protocol === "https:" && url.hostname.length === 0) return false;
  return true;
}
