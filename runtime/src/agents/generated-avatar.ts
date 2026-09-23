/**
 * The generated face, served by this instance.
 *
 *   GET /__avatars__/generated/<seed>?v=<GENERATED_AVATAR_VERSION>
 *
 * The face an agent is drawn with when nobody has a picture of it. It used to
 * be a URL to DiceBear's public API, so every browser that drew one asked a
 * third party, with the agent's id in the request. Rendering it in the page
 * instead cost the UI bundle about 118 KB gzipped for a fallback, so the
 * runtime renders it: the same library, pinned, on the existing avatar route,
 * and the UI asks for a path of ours like every other avatar
 * (`ui/src/lib/generated-face.ts`).
 *
 * A PURE FUNCTION OF THE SEED, THE STYLE AND THIS VERSION. So a request that
 * names the current version is answered `immutable`, and a change to the style,
 * the library or the backgrounds must bump `GENERATED_AVATAR_VERSION`, which
 * the UI copies (pinned by a parity test there) and puts in every URL. A
 * request naming any other version is still answered, briefly cached.
 *
 * THE SEED is the caller's: an agent id, or a peer- or contact-scoped id for a
 * party from outside. It is used as it is, so one seed is one face everywhere,
 * bounded in length and refused when it holds control characters. Nothing is
 * read or written on disk.
 *
 * NOTHING ACTIVE. DiceBear's output is static SVG (paths and fills, no script,
 * no external reference); the response carries `Content-Security-Policy:
 * default-src 'none'` and `nosniff` anyway, so opened on its own it can do
 * nothing. Same authentication as every other `/__avatars__` path.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { createAvatar } from "@dicebear/core";
import * as notionists from "@dicebear/notionists";
import { AVATAR_IMMUTABLE_CACHE_CONTROL, AVATAR_VERSION_PARAM } from "./avatar-cache.js";

export const GENERATED_AVATAR_URL_PREFIX = "/__avatars__/generated";

/** The DiceBear style every generated face is drawn in. Changing it means bumping the version below. */
export const GENERATED_AVATAR_STYLE = notionists;

/**
 * The style, its package version and this module's own revision (the
 * backgrounds). The UI copies it into every URL; a parity test there reads it
 * from this file.
 */
export const GENERATED_AVATAR_VERSION = "notionists-9.4.2-1";

/**
 * Backgrounds, one per seed. Light tints of the house indigo, violet, blue and
 * sky: this style is black line art, which disappears on dark shades.
 */
const BACKGROUND_POOL = ["c7d2fe", "e0e7ff", "ddd6fe", "bfdbfe", "bae6fd", "a5b4fc"];

/** A seed longer than this is not one of ours. */
const MAX_SEED_LENGTH = 256;

/** Faces kept rendered. Each is about 14 KB; a page asks for a few dozen. */
const MAX_CACHED_FACES = 256;

/** For a request that does not name the current version: served, not promised. */
const STALE_VERSION_CACHE_CONTROL = "public, max-age=300";

const cache = new Map<string, string>();

function hashSeed(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return h;
}

/** The seed a generated face may be drawn for, or null. */
export function acceptGeneratedAvatarSeed(seed: string): string | null {
  if (!seed || seed.length > MAX_SEED_LENGTH) {
    return null;
  }
  for (let i = 0; i < seed.length; i++) {
    const code = seed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return null;
    }
  }
  return seed;
}

/** The SVG for a seed, rendered once and kept (least recently used goes first). */
export function renderGeneratedAvatarSvg(seed: string): string {
  const cached = cache.get(seed);
  if (cached !== undefined) {
    cache.delete(seed);
    cache.set(seed, cached);
    return cached;
  }
  const background = BACKGROUND_POOL[hashSeed(encodeURIComponent(seed)) % BACKGROUND_POOL.length] ?? "e0e7ff";
  const svg = createAvatar(GENERATED_AVATAR_STYLE, { seed, radius: 50, backgroundColor: [background] }).toString();
  if (cache.size >= MAX_CACHED_FACES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }
  cache.set(seed, svg);
  return svg;
}

/** The seed on this path: undefined when the path is not this route's, null when it names no acceptable seed. */
export function parseGeneratedAvatarPath(rawUrl: string | undefined): string | null | undefined {
  const path = (rawUrl ?? "").split("?")[0] ?? "";
  // path-comparison-allow: a URL route prefix on a request path, not a filesystem path
  if (!path.startsWith(`${GENERATED_AVATAR_URL_PREFIX}/`)) {
    return undefined;
  }
  const rest = path.slice(GENERATED_AVATAR_URL_PREFIX.length + 1);
  if (!rest || rest.includes("/")) {
    return null;
  }
  try {
    return acceptGeneratedAvatarSeed(decodeURIComponent(rest));
  } catch {
    return null;
  }
}

/**
 * Answer a request for a generated face. True when this route owned it.
 *
 * Reached from `createAgentAvatarHttpHandler` before the agent-id shape, like
 * the project and shared avatars.
 */
export function handleGeneratedAvatarRequest(req: IncomingMessage, res: ServerResponse): boolean {
  const seed = parseGeneratedAvatarPath(req.url);
  if (seed === undefined) {
    return false;
  }
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain" });
    res.end("method not allowed");
    return true;
  }
  if (seed === null) {
    res.writeHead(400, { "Content-Type": "text/plain" });
    res.end("bad seed");
    return true;
  }
  const version = new URL(req.url ?? "/", "http://localhost").searchParams.get(AVATAR_VERSION_PARAM);
  const body = Buffer.from(renderGeneratedAvatarSvg(seed), "utf8");
  res.writeHead(200, {
    "Content-Type": "image/svg+xml; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control":
      version === GENERATED_AVATAR_VERSION ? AVATAR_IMMUTABLE_CACHE_CONTROL : STALE_VERSION_CACHE_CONTROL,
    "Content-Security-Policy": "default-src 'none'",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(method === "HEAD" ? undefined : body);
  return true;
}
