/**
 * What a signed-request destination may say, and what a request to one may
 * reach. Pure rules, read by the config schema at the boundary and again by
 * the resolver on every request, so a destination that was valid when it was
 * written is never trusted to still be valid when it is used.
 *
 * THE ORIGIN is https, a public name or address, and nothing else: no path, no
 * query, no fragment, no credentials. It is compared whole against every
 * request, scheme and port included.
 *
 * A PATH PREFIX is `/`, or `/` followed by plain segments each closed by `/`:
 * `/owner/`, `/v1/`. No dot segments, no empty segments and no percent
 * escapes, so a prefix means the same thing to this instance and to the
 * service.
 *
 * A REQUEST PATH is judged after the URL parser has normalized it (it folds
 * `..`, `%2e%2e` and backslashes), and it must then be plain: letters, digits
 * and `-._~!$&'()*+,=:@/`, no empty segment. No `%` at all, so no escaped
 * separator or dot, no double encoding, no `%u` and no escaped non-ASCII
 * (a fullwidth dot arrives here percent-encoded); and no `;`, which some
 * servers read as a path parameter (`..;/`). Those are the spellings a server
 * or a proxy in front of it may decode into a path outside the prefix after
 * this instance has checked it, and a legitimate path to an approved service
 * has no reason to use any of them.
 */

export const SIGNED_REQUEST_DESTINATION_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

const PATH_PREFIX_PATTERN = /^\/(?:[A-Za-z0-9_~-][A-Za-z0-9._~-]*\/)*$/;
const DOT_SEGMENT = /(?:^|\/)\.{1,2}\//;
const PLAIN_REQUEST_PATH = /^\/[A-Za-z0-9\-._~!$&'()*+,=:@/]*$/;
export const MAX_PATH_PREFIX_CHARS = 200;

/** The origin in the one spelling `URL.origin` produces, or null when it is not an acceptable origin. */
export function normalizeDestinationOrigin(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    return null;
  }
  if (url.pathname !== "/") {
    return null;
  }
  // `new URL` accepts trailing text it then drops ("https://a.example/?" keeps
  // no query); the value must BE an origin, with at most one trailing slash.
  const origin = url.origin;
  return value === origin || value === `${origin}/` ? origin : null;
}

/** Why a path prefix is unacceptable, or null when it is fine. */
export function pathPrefixProblem(prefix: string): string | null {
  if (prefix.length === 0 || prefix.length > MAX_PATH_PREFIX_CHARS) {
    return `must be 1 to ${MAX_PATH_PREFIX_CHARS} characters`;
  }
  if (!PATH_PREFIX_PATTERN.test(prefix) || DOT_SEGMENT.test(prefix)) {
    return "must start and end with / and hold only plain path segments, such as /owner/ or /v1/";
  }
  return null;
}

/** Does this request path (already normalized by `URL`) fall under one of the prefixes? */
export function requestPathAllowed(pathname: string, prefixes: readonly string[]): boolean {
  if (!PLAIN_REQUEST_PATH.test(pathname) || pathname.includes("//") || DOT_SEGMENT.test(`${pathname}/`)) {
    return false;
  }
  return prefixes.some((prefix) => pathPrefixProblem(prefix) === null && pathname.startsWith(prefix));
}
