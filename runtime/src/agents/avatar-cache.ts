/**
 * The avatar cache contract, owned in one place (#659).
 *
 * An avatar URL is fingerprinted: `session-utils` stamps `?v=<mtime, base 36>`
 * on every `/__avatars__/<agentId>` it advertises, so the bytes at a given URL
 * cannot change -- a new avatar means a new mtime, which means a new URL. The
 * route that serves those URLs therefore has two different answers to give, and
 * before this module it gave neither: a flat `max-age=300` with no validator,
 * so a fingerprinted URL expired after five minutes and the browser refetched
 * the whole body because it had nothing to revalidate with.
 *
 * The fingerprint is a wire contract between the module that stamps it and the
 * module that reads it back, so the formula lives here and both import it. A
 * mismatch is silent and safe in one direction only: an unrecognised `v`
 * downgrades to revalidation, never to a stale immutable answer.
 *
 * The immutable promise holds because the served bytes are a pure function of
 * the source file the fingerprint names. A change to how the derivative is
 * produced (the transcoder, its bound) is therefore a change the fingerprint
 * cannot see, and has to be shipped with a fingerprint bump.
 */

import { constants as fsConstants } from "node:fs";

/** Query parameter carrying the fingerprint. */
export const AVATAR_VERSION_PARAM = "v";

/** A request whose fingerprint matches: the bytes at this URL are final. */
export const AVATAR_IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

/** No fingerprint, or a stale one: short-lived, and revalidated by ETag. */
export const AVATAR_REVALIDATE_CACHE_CONTROL = "public, max-age=300";

/**
 * Bundled pool images are not fingerprinted; they change only with a deploy, so
 * they keep their day-long life and gain a validator rather than an expiry.
 */
export const AVATAR_POOL_CACHE_CONTROL = "public, max-age=86400";

/**
 * How a kept avatar file is opened: read-only, non-blocking and never through a
 * link. A named pipe opens at once instead of waiting for a writer, and a link
 * at the picture's path is refused (`ELOOP`) rather than followed to a file
 * elsewhere. Every avatar the routes load is a plain file this runtime wrote.
 */
export const AVATAR_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | fsConstants.O_NONBLOCK;

/**
 * What every avatar answer says about how its bytes may be read, owned here so
 * the generated faces, the project icons and the project pictures say the same
 * thing. `nosniff` makes the declared type binding on the browser; an SVG also
 * carries a policy that lets nothing in it load or run if it is opened as a
 * page rather than drawn in an `<img>`.
 */
export const AVATAR_NOSNIFF_HEADERS = { "X-Content-Type-Options": "nosniff" } as const;
export const AVATAR_SVG_SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'none'",
  ...AVATAR_NOSNIFF_HEADERS,
} as const;

/** The `?v=` fingerprint for a file. The one definition; never re-derive it. */
export function buildAvatarVersion(modifiedMs: number): string {
  return Math.floor(modifiedMs).toString(36);
}

/** Strong ETag over the source file's identity, in the shape the workspace-file route uses. */
export function buildAvatarEtag(size: number, modifiedMs: number): string {
  return `"${size.toString(16)}-${Math.trunc(modifiedMs).toString(16)}"`;
}

export type AvatarCacheHeaders = {
  "Cache-Control": string;
  ETag: string;
  "Last-Modified": string;
};

export function resolveAvatarCacheHeaders(params: {
  /** The request's `v` parameter, or null/undefined when it carries none. */
  requestedVersion?: string | null;
  modifiedMs: number;
  size: number;
  /** Policy for an unfingerprinted or stale request. Defaults to five minutes. */
  revalidateCacheControl?: string;
}): AvatarCacheHeaders {
  const fingerprintMatches =
    typeof params.requestedVersion === "string" &&
    params.requestedVersion.length > 0 &&
    params.requestedVersion === buildAvatarVersion(params.modifiedMs);
  return {
    "Cache-Control": fingerprintMatches
      ? AVATAR_IMMUTABLE_CACHE_CONTROL
      : (params.revalidateCacheControl ?? AVATAR_REVALIDATE_CACHE_CONTROL),
    ETag: buildAvatarEtag(params.size, params.modifiedMs),
    "Last-Modified": new Date(Math.floor(params.modifiedMs)).toUTCString(),
  };
}

function readHeader(headers: unknown, name: string): string | undefined {
  const raw = (headers as Record<string, unknown> | undefined | null)?.[name];
  if (typeof raw === "string") {
    return raw;
  }
  if (Array.isArray(raw) && typeof raw[0] === "string") {
    return raw[0];
  }
  return undefined;
}

function stripWeak(tag: string): string {
  return tag.startsWith("W/") ? tag.slice(2) : tag;
}

function ifNoneMatchMatches(header: string, etag: string): boolean {
  const candidates = header
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (candidates.includes("*")) {
    return true;
  }
  const target = stripWeak(etag);
  return candidates.some((candidate) => stripWeak(candidate) === target);
}

/**
 * Answer a conditional request. There is no framework in this HTTP layer, so
 * nothing else would: without this, adding an ETag would only make browsers ask
 * a question the route never answers, and every revalidation would still cost a
 * full body.
 *
 * `If-None-Match` takes precedence over `If-Modified-Since` (RFC 9110 13.2.2),
 * and the date comparison is at one-second resolution because that is all a
 * `Last-Modified` stamp carries -- comparing milliseconds against the client's
 * echo of a truncated value re-sends the body every time.
 */
export function isAvatarNotModified(params: { headers: unknown; etag: string; modifiedMs: number }): boolean {
  const ifNoneMatch = readHeader(params.headers, "if-none-match");
  if (ifNoneMatch !== undefined) {
    return ifNoneMatchMatches(ifNoneMatch, params.etag);
  }
  const ifModifiedSince = readHeader(params.headers, "if-modified-since");
  if (ifModifiedSince !== undefined) {
    const since = Date.parse(ifModifiedSince);
    if (!Number.isNaN(since)) {
      return Math.floor(params.modifiedMs / 1000) <= Math.floor(since / 1000);
    }
  }
  return false;
}
