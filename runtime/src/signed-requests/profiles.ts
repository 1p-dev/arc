/**
 * The signature profiles a signed-request destination may use, by id.
 *
 * A destination names its profile, and the profile is a wire contract with the
 * service on the other end: the label, the tag, the covered components and the
 * parameters are compared byte for byte by a verifier this repository does not
 * own. So each profile's values are written out here in full rather than
 * borrowed from another profile, even where they coincide: a change to one
 * protocol must never move another one's wire.
 *
 * THE A2A PROFILE IS NOT HERE, and that is the rule this list exists to keep.
 * A destination is a service the operator approved, reached because an agent
 * asked; an A2A signature is this instance proving itself to a paired peer. A
 * request an agent causes must never carry the A2A tag, so the A2A profile
 * cannot be named by a destination at all, and the Meme tag is never used on
 * the A2A wire (`a2a/request-auth.ts` owns that profile).
 */

import type { HttpSignatureProfile } from "../infra/http-message-signatures.js";

/**
 * Meme's creator API (`https://<cluster>.meme.1p.dev/owner/` and `/v1/`).
 *
 * Player One's A2A profile with its own label and tag: RFC 9421 over Ed25519,
 * an RFC 9530 `Content-Digest` of the exact body bytes on every request, and
 * `Content-Type` sent on every request, GETs included, so the covered
 * components never change. `expires` is `created` plus 600 seconds; Meme
 * allows 300 seconds of clock skew, applied the way the library applies it
 * (see `A2A_SIGNATURE_TTL_SECONDS`). The `keyid` is the lowercase hex SHA-256
 * of the raw 32-byte Ed25519 public key, which is this instance's key id.
 */
export const MEME_OWNER_SIGNATURE_PROFILE: HttpSignatureProfile = {
  label: "meme",
  tag: "meme-owner-v1",
  alg: "ed25519",
  fields: ["@method", "@scheme", "@authority", "@path", "@query", "content-type", "content-digest"],
  params: ["created", "expires", "keyid", "alg", "nonce", "tag"],
  ttlSeconds: 600,
  clockToleranceSeconds: 300,
  nonceBytes: 16,
};

/** Every profile a destination may name. Its id is its tag. */
export const SIGNED_REQUEST_PROFILES = {
  "meme-owner-v1": MEME_OWNER_SIGNATURE_PROFILE,
} as const satisfies Record<string, HttpSignatureProfile>;

export type SignedRequestProfileId = keyof typeof SIGNED_REQUEST_PROFILES;

export const SIGNED_REQUEST_PROFILE_IDS = Object.keys(SIGNED_REQUEST_PROFILES) as [
  SignedRequestProfileId,
  ...SignedRequestProfileId[],
];

export function signedRequestProfile(id: string): HttpSignatureProfile | null {
  return Object.hasOwn(SIGNED_REQUEST_PROFILES, id) ? SIGNED_REQUEST_PROFILES[id as SignedRequestProfileId] : null;
}
