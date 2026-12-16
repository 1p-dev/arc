/**
 * Where a file part's link in a chat may go. The URL comes with the message, so it can name any site, and a
 * `download` attribute does not hold for another origin: the browser ignores it and the click takes this tab there.
 *
 * - This site (a path or a URL on this origin), an inline `data:` file, or a `blob:` of this page: a download, as before.
 * - An https or http URL on another site: an outside link, opened in a new tab with no opener.
 * - Anything else (another scheme, a `blob:` of another origin, unparsable): no link.
 */
export type FilePartLink = { href: string; download: boolean };

export function filePartLink(data: unknown): FilePartLink | null {
  if (typeof data !== "string") return null;
  const value = data.trim();
  if (!value) return null;
  const origin = typeof window !== "undefined" && window.location?.origin ? window.location.origin : "http://app.invalid";
  let url: URL;
  try {
    url = new URL(value, origin);
  } catch {
    return null;
  }
  if (url.protocol === "data:") return { href: value, download: true };
  if (url.protocol === "blob:") return url.origin === origin ? { href: value, download: true } : null;
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return url.origin === origin ? { href: url.href, download: true } : { href: url.href, download: false };
}
