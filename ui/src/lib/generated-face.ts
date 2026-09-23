/**
 * The generated face: what an agent nobody has a picture of is drawn with.
 *
 * SERVED BY THIS INSTANCE, NEVER BY A THIRD PARTY. It used to be a URL to
 * DiceBear's public API, so every browser that drew one asked a third party,
 * with the agent's id in the request (engram `third-party-telemetry-opt-out.md`).
 * The runtime now renders it (`runtime/src/agents/generated-avatar.ts`) on the
 * avatar route, so this is a bare path of ours like every other avatar, and
 * `resolveAvatarRef` turns it into a URL. Rendering it in the page instead
 * would have cost the bundle about 118 KB gzipped for a fallback.
 *
 * DETERMINISTIC. One seed, one face: the seed is the caller's (an agent id, or
 * a peer- or contact-scoped id for a party from outside). The version names the
 * style and its revision, so the runtime can answer a URL carrying the current
 * one as immutable, and a style change reaches every browser as a new URL.
 */

/**
 * The runtime's `GENERATED_AVATAR_VERSION`, copied because the UI cannot import
 * across the wire; `test/generated-face.test.ts` reads the runtime file and
 * fails when this drifts.
 */
export const GENERATED_FACE_VERSION = "notionists-9.4.2-2";

/** The route the runtime serves generated faces on. */
export const GENERATED_FACE_PATH_PREFIX = "/__avatars__/generated";

/** The path of the generated face for a seed. */
export function generatedFacePath(seed: string): string {
  return `${GENERATED_FACE_PATH_PREFIX}/${encodeURIComponent(seed)}?v=${GENERATED_FACE_VERSION}`;
}
