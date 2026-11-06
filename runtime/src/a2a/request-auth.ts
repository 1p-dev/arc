/**
 * The A2A request-auth profile: RFC 9421 HTTP Message Signatures over Ed25519,
 * with an RFC 9530 `Content-Digest` binding the body.
 *
 * WHY THIS PROFILE. `docs/access.md` requires proof of possession on both
 * directions and on protected file requests, and forbids inventing the
 * canonicalization. RFC 9421 is the IETF standard for signing an HTTP request
 * and every component we bind is a registered one; `http-message-signatures`
 * owns the signature base, so no string concatenation of ours is load-bearing.
 * DPoP (RFC 9449) on `jose` was the cheaper option and was rejected: it binds
 * only method and target URI, and the A2A JSON-RPC transport puts every method
 * on one URL with one verb, so a DPoP proof would bind almost nothing about
 * what was asked, and binding the body would have meant a claim RFC 9449 does
 * not register.
 *
 * WHAT IS BOUND. `@method`, `@authority`, `@path`, `content-type` and
 * `content-digest`, plus the signature parameters `created`, `expires`,
 * `keyid`, `alg`, `nonce` and `tag`. The tag is `A2A_SIGNATURE_TAG`: a signature
 * minted for some other protocol on the same host cannot be lifted into the
 * A2A ingress, because the tag is inside the signature base.
 *
 * REPLAY DEFENCE IS THREE THINGS AND ALL THREE ARE REQUIRED.
 *  1. A freshness window. `created`/`expires` with a 60-second life and 5
 *     seconds of clock tolerance, enforced by the library.
 *  2. A single-use `nonce`. The window alone leaves a 60-second replay hole, so
 *     the caller passes `consumeNonce`, which records the nonce durably and
 *     returns false the second time it sees one. Durably, because a restart
 *     inside the window must not reopen the hole.
 *  3. An INDEPENDENT check that `Content-Digest` matches the bytes received.
 *     RFC 9421 signs the header's VALUE, not the body, so a deployment that
 *     verifies the signature and never hashes the body accepts a swapped body
 *     under a valid signature. This is the standard way to get 9421 wrong and
 *     `request-auth.test.ts` pins it.
 *
 * THE KNOWN TRAP. `@authority` and `@path` are reconstructed by the verifier
 * from the request it received. Behind a reverse proxy that rewrites host or
 * path, the verifier reconstructs something the signer never signed and every
 * request fails. That reconstruction belongs in ONE place on the ingress side;
 * this module takes the absolute URL the caller decided on and does not guess.
 *
 * This module holds no state and reaches no store: keys arrive through
 * `lookupPeerPublicKey` and nonces through `consumeNonce`, so the profile can
 * be tested without a database and the store cannot quietly become part of the
 * wire format.
 */

import { A2A_SIGNATURE_TAG } from "../canon/legacy-names.js";
// The one implementation of a signing profile, shared with the signed requests
// this instance makes to operator-approved services (`signed-requests/`). This
// module owns the A2A profile's VALUES and nothing else.
import {
  contentDigestHeaderValue,
  contentDigestMatches,
  generateSignatureNonce,
  signRequestWithProfile,
  verifyRequestWithProfile,
  type HttpSignatureDenialReason,
  type HttpSignatureProfile,
  type HttpSignatureVerification,
  type SignRequestParams,
  type VerifyRequestParams,
} from "../infra/http-message-signatures.js";

/** The signature label. One signature per request; extra labels are ignored. */
export const A2A_SIGNATURE_NAME = "a2a";

/**
 * Inside the signature base, so a signature cannot cross protocols.
 *
 * Stored format: a peer on any build signs and verifies with these exact
 * bytes, so the tag keeps the spelling it was first written with for good
 * (operator ruling 45, private-repo/1p/plans/rename-player-one/PLAN.md). Declared in
 * `canon/legacy-names.ts`; pinned by `canon/held-stored-formats.test.ts`.
 */
export { A2A_SIGNATURE_TAG };

export const A2A_SIGNATURE_ALG = "ed25519" as const;

/**
 * What the signature covers.
 *
 * `@scheme` and `@query` are here because leaving them out binds less than it
 * looks like it binds. Without `@query` a signature minted for `?task=1` is
 * valid at `?task=2`, which on a REST-shaped surface is a different object;
 * without `@scheme` the same signature is valid over plain HTTP. Both were
 * measured on this profile before they were added. It is a wire constant, so
 * the list is fixed at the moment a peer first verifies against it.
 */
export const A2A_SIGNED_FIELDS = [
  "@method",
  "@scheme",
  "@authority",
  "@path",
  "@query",
  "content-type",
  "content-digest",
] as const;

export const A2A_SIGNATURE_PARAMS = ["created", "expires", "keyid", "alg", "nonce", "tag"] as const;

/**
 * The acceptance window, and it is NOT the two numbers it looks like.
 *
 * The library subtracts `tolerance` from `created` BEFORE comparing against
 * `maxAge`, so the effective past window is `maxAge - tolerance` and the
 * effective future window is `tolerance` alone. With the first pair tried here
 * (60 and 5) that meant accepting `[now - 55s, now + 5s]`: a peer whose clock
 * ran six seconds fast failed EVERY request, and failed it as a blanket
 * `bad_signature`-shaped refusal that says nothing about a clock. Two home
 * servers with nothing keeping their clocks together drift further than that
 * in a week.
 *
 * 600 and 300 give a symmetric five minutes either side. That is safe against
 * replay for one reason and it has to stay true: the nonce is single-use and
 * DURABLE, so a wider window widens the period in which a captured request is
 * refused as a replay rather than the period in which it works. Narrowing the
 * nonce's life below the window is what would break it, which is why the
 * retention below is derived from these numbers rather than written down.
 */
export const A2A_SIGNATURE_TTL_SECONDS = 600;

/** Clock skew forgiven at each end. See the note above: this also sets the future window. */
export const A2A_SIGNATURE_CLOCK_TOLERANCE_SECONDS = 300;

export const A2A_NONCE_BYTES = 16;

/**
 * How long a consumed nonce must be remembered: the whole acceptance window
 * plus both tolerances, derived so it can never fall behind the window. Shorter
 * and a replay lands after the record is pruned but before the signature
 * expires, which is the one arrangement that turns the nonce table into
 * decoration.
 */
export const A2A_NONCE_RETENTION_MS = (A2A_SIGNATURE_TTL_SECONDS + 2 * A2A_SIGNATURE_CLOCK_TOLERANCE_SECONDS) * 1000;

/**
 * The A2A profile, assembled from the constants above. Every value is one of
 * them, so the wire is still read from this file, and
 * `canon/held-stored-formats.test.ts` still pins the tag.
 */
export const A2A_SIGNATURE_PROFILE: HttpSignatureProfile = {
  label: A2A_SIGNATURE_NAME,
  tag: A2A_SIGNATURE_TAG,
  alg: A2A_SIGNATURE_ALG,
  fields: A2A_SIGNED_FIELDS,
  params: A2A_SIGNATURE_PARAMS,
  ttlSeconds: A2A_SIGNATURE_TTL_SECONDS,
  clockToleranceSeconds: A2A_SIGNATURE_CLOCK_TOLERANCE_SECONDS,
  nonceBytes: A2A_NONCE_BYTES,
};

export type A2aSignatureDenialReason = HttpSignatureDenialReason;

export type A2aSignatureVerification = HttpSignatureVerification;

export { contentDigestHeaderValue, contentDigestMatches };

export function generateA2aNonce(): string {
  return generateSignatureNonce(A2A_SIGNATURE_PROFILE);
}

export type A2aSignRequestParams = SignRequestParams;

/**
 * Sign one request and return the headers to send with it, `Content-Digest`
 * included. The caller sends exactly this body; a body that changes afterwards
 * invalidates the digest, which is the point.
 */
export async function signA2aRequest(params: A2aSignRequestParams): Promise<Record<string, string>> {
  return await signRequestWithProfile(A2A_SIGNATURE_PROFILE, params);
}

export type A2aVerifyRequestParams = VerifyRequestParams;

/**
 * Verify one incoming request against the profile.
 *
 * Fail closed on every path: an unreadable header, an unknown key, an expired
 * window, a wrong tag, a mismatched digest and a reused nonce are all denials,
 * and none of them is distinguishable to the caller beyond its reason code.
 * The `url` is the one the verifier reconstructed for this request; see the
 * trap above.
 */
export async function verifyA2aRequestSignature(params: A2aVerifyRequestParams): Promise<A2aSignatureVerification> {
  return await verifyRequestWithProfile(A2A_SIGNATURE_PROFILE, params);
}
