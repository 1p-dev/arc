/**
 * The generated face: what an agent nobody has a picture of is drawn with.
 *
 * DRAWN HERE, NEVER FETCHED. It used to be a URL to DiceBear's public API, so
 * every browser that drew an agent without a picture asked a third party for
 * it, with the agent's id in the request (engram
 * `third-party-telemetry-opt-out.md`). The same library now renders the SVG in
 * the page, and the face is a data URI: no request at all, so it cannot fail
 * or leak, and the CSP's `img-src data:` already admits it.
 *
 * DETERMINISTIC. One seed, one face, on every page and every reload: the seed
 * is the caller's (an agent id, or a peer- or contact-scoped id for a party
 * from outside) and the background is picked from the pool by the same hash as
 * before, so each seed keeps its colour slot.
 *
 * MEMOISED. Rendering walks the style's parts and builds a string of several
 * kilobytes; a roster or a chat draws the same few faces on every render, so
 * each seed is rendered once and kept, within a bound.
 */
import { createAvatar } from "@dicebear/core";
import * as notionists from "@dicebear/notionists";

/** The DiceBear style every generated face is drawn in. Changing the style is this one line. */
export const GENERATED_FACE_STYLE = notionists;

/**
 * Backgrounds, one per seed. Light tints of the house indigo, violet, blue and
 * sky: this style is black line art, which disappears on the dark shades the
 * earlier style was drawn on.
 */
const BACKGROUND_POOL = ["c7d2fe", "e0e7ff", "ddd6fe", "bfdbfe", "bae6fd", "a5b4fc"];

/**
 * How many faces are kept. Each is about 14 KB of text, so the bound is about
 * 3 MB; a page draws far fewer, and the bound only stops a long session
 * growing it for ever.
 */
const MAX_CACHED_FACES = 200;

const cache = new Map<string, string>();

function hashSeed(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return h;
}

/** The generated face for a seed, as a `data:` URI. */
export function generatedFaceDataUri(seed: string): string {
  const cached = cache.get(seed);
  if (cached) return cached;
  // Hashed on the encoded seed, as the pool index always was, so a seed keeps its colour.
  const background = BACKGROUND_POOL[hashSeed(encodeURIComponent(seed)) % BACKGROUND_POOL.length];
  const uri = createAvatar(GENERATED_FACE_STYLE, { seed, radius: 50, backgroundColor: [background] }).toDataUri();
  if (cache.size >= MAX_CACHED_FACES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(seed, uri);
  return uri;
}
