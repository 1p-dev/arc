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

import crypto from "node:crypto";
import { createSigner, createVerifier, httpbis } from "http-message-signatures";
import { A2A_SIGNATURE_TAG } from "../canon/legacy-names.js";
// The one DER prefix for an Ed25519 SPKI key in this runtime. Restating it here
// would be a second copy of a constant that must match byte for byte.
import { ED25519_SPKI_PREFIX } from "../infra/device-identity.js";

/** The signature label. One signature per request; extra labels are ignored. */
export const A2A_SIGNATURE_NAME = "a2a";

/**
 * Inside the signature base, so a signature cannot cross protocols.
 *
 * Stored format: a peer on any build signs and verifies with these exact
 * bytes, so the tag keeps the spelling it was first written with for good
 * (operator ruling 45, planning/rename-player-one/PLAN.md). Declared in
 * `canon/legacy-names.ts`; pinned by `canon/held-stored-formats.test.ts`.
 */
export { A2A_SIGNATURE_TAG };

export const A2A_SIGNATURE_ALG = "ed25519";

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

export type A2aSignatureDenialReason =
  | "missing_signature"
  | "malformed_signature"
  | "unknown_peer"
  | "bad_signature"
  | "stale_signature"
  | "wrong_tag"
  | "digest_mismatch"
  | "replayed_nonce";

export type A2aSignatureVerification =
  | { ok: true; keyId: string; nonce: string; createdAtMs: number }
  | {
      ok: false;
      reason: A2aSignatureDenialReason;
      keyId?: string;
      /**
       * For `stale_signature` only: how far the peer's `created` sat from our
       * clock, in seconds, signed so the direction is readable. A clock problem
       * is the likeliest cause of a stale denial and the hardest to guess at
       * from the other end, so the number travels with the refusal.
       */
      clockOffsetSeconds?: number;
    };

type MutableHeaders = Record<string, string | string[]>;

function normalizeHeaders(headers: Record<string, string | string[] | undefined>): MutableHeaders {
  const out: MutableHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }
    out[name.toLowerCase()] = value;
  }
  return out;
}

function headerValue(headers: MutableHeaders, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  if (value === undefined) {
    return undefined;
  }
  return Array.isArray(value) ? value.join(", ") : value;
}

function bodyBytes(body: string | Uint8Array): Buffer {
  return typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
}

/** RFC 9530 `Content-Digest` for a body: `sha-256=:<base64>:`. */
export function contentDigestHeaderValue(body: string | Uint8Array): string {
  const digest = crypto.createHash("sha256").update(bodyBytes(body)).digest("base64");
  return `sha-256=:${digest}:`;
}

/**
 * Does the `Content-Digest` header actually describe these bytes?
 *
 * A dictionary may carry several algorithms; we require `sha-256` to be present
 * and correct and ignore the rest, rather than accepting a header whose only
 * entry is one we cannot check.
 */
export function contentDigestMatches(headerLine: string | undefined, body: string | Uint8Array): boolean {
  if (!headerLine) {
    return false;
  }
  const expected = crypto.createHash("sha256").update(bodyBytes(body)).digest("base64");
  for (const member of headerLine.split(",")) {
    const separator = member.indexOf("=");
    if (separator < 0) {
      continue;
    }
    const algorithm = member.slice(0, separator).trim().toLowerCase();
    if (algorithm !== "sha-256") {
      continue;
    }
    const raw = member.slice(separator + 1).trim();
    const value = raw.startsWith(":") && raw.endsWith(":") ? raw.slice(1, -1) : raw;
    const provided = Buffer.from(value, "base64");
    const wanted = Buffer.from(expected, "base64");
    return provided.length === wanted.length && crypto.timingSafeEqual(provided, wanted);
  }
  return false;
}

export function generateA2aNonce(): string {
  return crypto.randomBytes(A2A_NONCE_BYTES).toString("base64url");
}

export type A2aSignRequestParams = {
  method: string;
  /** Absolute URL, exactly as it will be sent. `@authority` and `@path` come from it. */
  url: string;
  body: string | Uint8Array;
  contentType?: string;
  /** The signer's key id: the SHA-256 of its raw public key. */
  keyId: string;
  privateKeyPem: string;
  /** Extra headers to send. They are not signed unless they are in the field list. */
  headers?: Record<string, string | string[] | undefined>;
  nonce?: string;
  now?: () => number;
};

/**
 * Sign one request and return the headers to send with it, `Content-Digest`
 * included. The caller sends exactly this body; a body that changes afterwards
 * invalidates the digest, which is the point.
 */
export async function signA2aRequest(params: A2aSignRequestParams): Promise<Record<string, string>> {
  const now = params.now ?? Date.now;
  const issuedAtMs = now();
  const headers = normalizeHeaders(params.headers ?? {});
  headers["content-type"] = params.contentType ?? headerValue(headers, "content-type") ?? "application/json";
  headers["content-digest"] = contentDigestHeaderValue(params.body);

  const signer = createSigner(crypto.createPrivateKey(params.privateKeyPem), A2A_SIGNATURE_ALG, params.keyId);
  const signed = await httpbis.signMessage(
    {
      key: signer,
      name: A2A_SIGNATURE_NAME,
      fields: [...A2A_SIGNED_FIELDS],
      params: [...A2A_SIGNATURE_PARAMS],
      paramValues: {
        created: new Date(issuedAtMs),
        expires: new Date(issuedAtMs + A2A_SIGNATURE_TTL_SECONDS * 1000),
        nonce: params.nonce ?? generateA2aNonce(),
        tag: A2A_SIGNATURE_TAG,
      },
    },
    { method: params.method.toUpperCase(), url: params.url, headers },
  );

  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(signed.headers)) {
    out[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

export type A2aVerifyRequestParams = {
  method: string;
  /** Absolute URL the verifier reconstructed for this request. See the trap above. */
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string | Uint8Array;
  /** The peer's raw Ed25519 public key for this key id, or null when we do not know it. */
  lookupPeerPublicKey: (keyId: string) => string | null | Promise<string | null>;
  /** Record the nonce; false means it has been used before. Omitting it disables the single-use check. */
  consumeNonce?: (params: { keyId: string; nonce: string; expiresAtMs: number }) => boolean | Promise<boolean>;
  now?: () => number;
};

/**
 * Verify one incoming request against the profile.
 *
 * Fail closed on every path: an unreadable header, an unknown key, an expired
 * window, a wrong tag, a mismatched digest and a reused nonce are all denials,
 * and none of them is distinguishable to the caller beyond its reason code.
 */
export async function verifyA2aRequestSignature(params: A2aVerifyRequestParams): Promise<A2aSignatureVerification> {
  const now = params.now ?? Date.now;
  const headers = normalizeHeaders(params.headers);

  if (headerValue(headers, "signature") === undefined || headerValue(headers, "signature-input") === undefined) {
    return { ok: false, reason: "missing_signature" };
  }

  // Before anything else: the signature covers the DIGEST HEADER, so the body
  // is only bound once we have checked that the header describes these bytes.
  if (!contentDigestMatches(headerValue(headers, "content-digest"), params.body)) {
    return { ok: false, reason: "digest_mismatch" };
  }

  let seenKeyId: string | undefined;
  let seenNonce: string | undefined;
  let seenTag: string | undefined;
  let seenCreatedMs: number | undefined;
  let lookupFailed = false;

  let verified: boolean | null;
  try {
    verified = await httpbis.verifyMessage(
      {
        keyLookup: async (signatureParams) => {
          const keyId = typeof signatureParams.keyid === "string" ? signatureParams.keyid : undefined;
          seenKeyId = keyId;
          seenNonce = typeof signatureParams.nonce === "string" ? signatureParams.nonce : undefined;
          seenTag = typeof signatureParams.tag === "string" ? signatureParams.tag : undefined;
          const created = signatureParams.created;
          seenCreatedMs = created instanceof Date ? created.getTime() : undefined;
          if (!keyId) {
            lookupFailed = true;
            return null;
          }
          const publicKey = await params.lookupPeerPublicKey(keyId);
          if (!publicKey) {
            lookupFailed = true;
            return null;
          }
          return {
            id: keyId,
            algs: [A2A_SIGNATURE_ALG],
            verify: createVerifier(
              crypto.createPublicKey({
                key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey, "base64url")]),
                type: "spki",
                format: "der",
              }),
              A2A_SIGNATURE_ALG,
            ),
          };
        },
        requiredParams: [...A2A_SIGNATURE_PARAMS],
        requiredFields: [...A2A_SIGNED_FIELDS],
        maxAge: A2A_SIGNATURE_TTL_SECONDS,
        tolerance: A2A_SIGNATURE_CLOCK_TOLERANCE_SECONDS,
      },
      { method: params.method.toUpperCase(), url: params.url, headers },
    );
  } catch (error) {
    const name = error instanceof Error ? error.constructor.name : "";
    if (name === "ExpiredError") {
      const offset = seenCreatedMs === undefined ? undefined : Math.round((seenCreatedMs - now()) / 1000);
      return {
        ok: false,
        reason: "stale_signature",
        keyId: seenKeyId,
        ...(offset === undefined ? {} : { clockOffsetSeconds: offset }),
      };
    }
    return { ok: false, reason: "malformed_signature", keyId: seenKeyId };
  }

  if (lookupFailed) {
    return { ok: false, reason: "unknown_peer", keyId: seenKeyId };
  }
  if (verified !== true) {
    return { ok: false, reason: "bad_signature", keyId: seenKeyId };
  }
  if (seenTag !== A2A_SIGNATURE_TAG) {
    return { ok: false, reason: "wrong_tag", keyId: seenKeyId };
  }
  if (!seenKeyId || !seenNonce) {
    return { ok: false, reason: "malformed_signature", keyId: seenKeyId };
  }

  if (params.consumeNonce) {
    const fresh = await params.consumeNonce({
      keyId: seenKeyId,
      nonce: seenNonce,
      expiresAtMs: now() + A2A_NONCE_RETENTION_MS,
    });
    if (!fresh) {
      return { ok: false, reason: "replayed_nonce", keyId: seenKeyId };
    }
  }

  return { ok: true, keyId: seenKeyId, nonce: seenNonce, createdAtMs: seenCreatedMs ?? now() };
}
