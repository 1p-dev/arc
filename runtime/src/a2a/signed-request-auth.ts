/**
 * The first half of every signed-request check: this instance's identity, the
 * origin the request arrived at, and the RFC 9421 signature against a key the
 * CALLER looks up, with its nonce spent.
 *
 * Lifted out of `service.ts` for the sharing round (private-repo/1p/plans/shared-documents/
 * D3): a paired peer's key comes from `a2a_peers`, a share member's from that
 * share's roster, and both run these statements in this order, so there is one
 * copy of them. What the signer may do is the caller's question, asked after
 * this and on every request: a verified signature says who is calling and
 * never that they may.
 */

import { loadA2aInstanceIdentity, type A2aInstanceIdentity } from "./identity.js";
import { normalizeA2aOrigin } from "./origin.js";
import { verifyA2aRequestSignature, type A2aSignatureDenialReason } from "./request-auth.js";
import type { A2aAuthorizationDenialReason } from "./service.js";
import { consumeA2aNonce } from "./store/nonces.js";

/** Signature failures we cannot attribute to a caller are 401; the rest are 403. */
const UNAUTHENTICATED_REASONS = new Set<A2aAuthorizationDenialReason>([
  "wrong_origin",
  "missing_signature",
  "malformed_signature",
  "unknown_peer",
  "bad_signature",
  "stale_signature",
  "wrong_tag",
  "digest_mismatch",
  "replayed_nonce",
]);

export type A2aDenial = {
  ok: false;
  reason: A2aAuthorizationDenialReason;
  status: 401 | 403 | 503;
  detail?: string;
};

export function denyA2aRequest(reason: A2aAuthorizationDenialReason, detail?: string): A2aDenial {
  const status = reason === "identity_unavailable" ? 503 : UNAUTHENTICATED_REASONS.has(reason) ? 401 : 403;
  return { ok: false, reason, status, ...(detail ? { detail } : {}) };
}

export type A2aSignedRequestInput = {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string | Uint8Array;
  expectedOrigin: string;
  now?: () => number;
  /** The raw Ed25519 public key the caller trusts for this key id, or null. */
  lookupPublicKey: (keyId: string) => string | null | Promise<string | null>;
};

export type A2aSignedRequestAuthentication =
  | {
      ok: true;
      identity: A2aInstanceIdentity;
      signature: { keyId: string; nonce: string; createdAtMs: number };
    }
  | A2aDenial;

/** Identity, origin, signature and nonce, in that order. */
export async function authenticateA2aSignedRequest(
  input: A2aSignedRequestInput,
): Promise<A2aSignedRequestAuthentication> {
  const now = input.now ?? Date.now;

  // Before anything else: can this instance still read its own key? If not it
  // cannot tell its own signature from a peer's, cannot sign a reply, and must
  // not guess.
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    return denyA2aRequest("identity_unavailable", identity.detail);
  }

  // Before the crypto: is this request even addressed to us? The signature
  // covers the authority the VERIFIER reconstructed, so on its own it proves
  // the peer and the reconstruction agree, not that either is this instance.
  const expected = normalizeA2aOrigin(input.expectedOrigin);
  const arrived = normalizeA2aOrigin(input.url);
  if (!expected || !arrived || expected !== arrived) {
    return denyA2aRequest(
      "wrong_origin",
      `this instance answers for ${expected ?? "no configured origin"}; the request was reconstructed at ${arrived ?? "an unreadable origin"}`,
    );
  }

  const verification = await verifyA2aRequestSignature({
    method: input.method,
    url: input.url,
    headers: input.headers,
    body: input.body,
    now,
    lookupPeerPublicKey: input.lookupPublicKey,
    consumeNonce: (params) => consumeA2aNonce({ ...params, now }),
  });
  if (!verification.ok) {
    return denyA2aRequest(verification.reason satisfies A2aSignatureDenialReason);
  }
  return {
    ok: true,
    identity: identity.identity,
    signature: { keyId: verification.keyId, nonce: verification.nonce, createdAtMs: verification.createdAtMs },
  };
}
