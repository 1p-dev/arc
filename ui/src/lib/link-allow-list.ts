/**
 * Which addresses a link drawn in Player One may open: `https:`, `mailto:` or `tel:` (a `tel:` only to a phone number),
 * a page inside Player One (`/chat/…`), or a Workspace file or folder (`workspace://<id>/<path>`), trimmed and within
 * 2048 characters. A small module with no imports, so a page that draws a question's link (the bell, the org pop-up,
 * the apps bundle) or opens an app's (`app-open.ts`) does not load the chat cards' catalogue for it: the entry holds
 * nothing of ui-cards but the card's mount (`ui-cards/host/eager-graph.test.ts`), and #403's import through
 * `ui-cards/components/link-policy` broke that.
 *
 * The rule is the chat card canon's (`isAllowedLinkHref` and `LINK_PROTOCOLS` in
 * `runtime/src/canon/a2ui-chat-catalogue.mjs`), where the validator checks a card's links with it; the renderer and the
 * question cards check with this copy. `link-allow-list.parity.test.ts` holds the two to the same answer over a table of
 * ordinary and hostile addresses, so they cannot drift unseen.
 */

/** The longest href drawn, and the longest outside address an app may open (`app-open.ts`). */
export const MAX_HREF_CHARS = 2048;

const PROTOCOLS: readonly string[] = ["https:", "mailto:", "tel:"];

/** Control characters other than tab, newline and carriage return. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/** Any C0 control or DEL, refused inside decoded workspace segments so `%0a`/`%00` cannot smuggle controls. */
// eslint-disable-next-line no-control-regex
const ANY_CONTROL_CHAR = /[\u0000-\u001F\u007F]/;

/** A call's address: a phone number, an optional leading plus, then digits with spaces, dots, dashes or brackets. */
const TEL_HREF = /^tel:\+?[(0-9][0-9 ().-]{2,24}$/i;

/** Does `value` parse as a URL whose protocol is allowed? Whitespace and case tricks are refused by the parser itself. */
function hasAllowedProtocol(value: string): boolean {
  if (value.length === 0 || CONTROL_CHARS.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  // A bare scheme (`mailto:`) parses; it opens nothing and is refused.
  if (!PROTOCOLS.includes(url.protocol) || url.href.length <= url.protocol.length) return false;
  // Require `scheme://` (forward slashes only) for hierarchical web schemes so
  // scheme-without-slashes forms (`https:host`, `https:/path`, `https:\\host`)
  // cannot pass validation or resolve relative to an `https:` page.
  if (url.protocol === "https:" || url.protocol === "http:") {
    if (!value.trim().toLowerCase().startsWith(`${url.protocol}//`)) return false;
  }
  return true;
}

/**
 * A page inside Player One: one leading slash, no scheme, no control characters. No backslash anywhere (a browser reads
 * `/\evil.example` as `//evil.example`) and no `//` in the path, which `/..//evil.example` resolves to.
 */
function isAppPath(value: string): boolean {
  return /^(?![^?#]*\/\/)\/[^\s\\]{0,2047}$/.test(value) && !CONTROL_CHARS.test(value) && !/^\/[^/]*:/.test(value);
}

/**
 * A Workspace file or folder (`workspace://<id>` or `workspace://<id>/<path>`, optional `?query`). The id and every
 * path segment must decode cleanly, hold no `/`, `\` or control character, and never be `.` or `..`; raw whitespace,
 * backslashes, fragments and empty middle segments (`//`) are refused.
 */
export function isWorkspaceHref(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_HREF_CHARS || CONTROL_CHARS.test(value)) {
    return false;
  }
  const match = /^workspace:\/\/([^/?#\s\\]+)(\/[^?#\s\\]*)?(?:\?[^#\s\\]*)?$/i.exec(value);
  if (!match) return false;
  let id: string;
  try {
    id = decodeURIComponent(match[1]);
  } catch {
    return false;
  }
  if (!id || id.trim() !== id || id === "." || id === ".." || /[\\/]/.test(id) || ANY_CONTROL_CHAR.test(id)) {
    return false;
  }
  const rawPath = match[2];
  if (rawPath === undefined || rawPath === "/") return true;
  const body = rawPath.endsWith("/") ? rawPath.slice(1, -1) : rawPath.slice(1);
  if (!body) return false;
  for (const rawSeg of body.split("/")) {
    if (!rawSeg) return false;
    let seg: string;
    try {
      seg = decodeURIComponent(rawSeg);
    } catch {
      return false;
    }
    if (!seg || seg === "." || seg === ".." || /[\\/]/.test(seg) || ANY_CONTROL_CHAR.test(seg)) return false;
  }
  return true;
}

/** True for a trimmed allowed address within the href cap. */
export function isAllowedLinkHref(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const href = value.trim();
  if (href.length === 0 || href.length > MAX_HREF_CHARS) return false;
  if (isAppPath(href) || isWorkspaceHref(href)) return true;
  if (!hasAllowedProtocol(href)) return false;
  return !/^tel:/i.test(href) || (TEL_HREF.test(href) && (href.match(/[0-9]/g) ?? []).length >= 3);
}
