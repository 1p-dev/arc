/**
 * Signing and verifying one HTTP request under a named PROFILE: RFC 9421 HTTP
 * Message Signatures over Ed25519, with an RFC 9530 `Content-Digest` binding
 * the body, via `http-message-signatures`.
 *
 * WHY PROFILES. The A2A wire (`a2a/request-auth.ts`) was the first user, and
 * the signed requests this instance makes to an operator-approved service
 * (`signed-requests/`) are the second. Both sign the same way; what differs is
 * the label, the tag and, in principle, the fields. A profile is those values,
 * fixed in code, and this module is the one implementation that applies one.
 * The tag sits inside the signature base, so a signature minted under one
 * profile can never verify under another: that is what keeps an A2A signature
 * from being lifted into a service's ingress, and the reverse.
 *
 * A PROFILE IS A WIRE CONTRACT. Its values are compared byte for byte by a
 * program this repository does not own, so nothing here derives, normalizes or
 * defaults them: the caller's profile is used exactly as written.
 *
 * WHAT VERIFYING CHECKS, and all of it is required (`a2a/request-auth.ts` has
 * the long version): the `Content-Digest` against the bytes received, BEFORE
 * the signature, because RFC 9421 signs the header's value and not the body;
 * the freshness window, enforced by the library; the tag; and a single-use
 * nonce through the caller's `consumeNonce`.
 *
 * This module holds no state and reaches no store: keys and nonces arrive
 * through callbacks, so a profile can be tested without a database.
 */

import crypto from "node:crypto";
import { createSigner, createVerifier, httpbis } from "http-message-signatures";
import { ED25519_SPKI_PREFIX } from "./device-identity.js";

export type HttpSignatureProfile = {
  /** The signature's label in `Signature` and `Signature-Input`. */
  label: string;
  /** The `tag` parameter. Inside the signature base, so profiles cannot cross. */
  tag: string;
  alg: "ed25519";
  /** The covered components, in order. */
  fields: readonly string[];
  /** The signature parameters, in order. */
  params: readonly string[];
  /** `expires` is `created` plus this. */
  ttlSeconds: number;
  /** The verifier's clock tolerance; see `A2A_SIGNATURE_TTL_SECONDS` for how the library applies it. */
  clockToleranceSeconds: number;
  /** Random bytes in each nonce, sent base64url. */
  nonceBytes: number;
};

/**
 * How long a consumed nonce must be remembered under a profile: the whole
 * acceptance window plus both tolerances, so a replay can never land after the
 * record is pruned and before the signature expires.
 */
export function nonceRetentionMs(profile: HttpSignatureProfile): number {
  return (profile.ttlSeconds + 2 * profile.clockToleranceSeconds) * 1000;
}

export type HttpSignatureDenialReason =
  | "missing_signature"
  | "malformed_signature"
  | "unknown_peer"
  | "bad_signature"
  | "stale_signature"
  | "wrong_tag"
  | "digest_mismatch"
  | "replayed_nonce";

export type HttpSignatureVerification =
  | { ok: true; keyId: string; nonce: string; createdAtMs: number }
  | {
      ok: false;
      reason: HttpSignatureDenialReason;
      keyId?: string;
      /**
       * For `stale_signature` only: how far the signer's `created` sat from our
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

export function generateSignatureNonce(profile: HttpSignatureProfile): string {
  return crypto.randomBytes(profile.nonceBytes).toString("base64url");
}

export type SignRequestParams = {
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
 * Sign one request under a profile and return the headers to send with it,
 * `Content-Digest` included. The caller sends exactly this body; a body that
 * changes afterwards invalidates the digest, which is the point.
 */
export async function signRequestWithProfile(
  profile: HttpSignatureProfile,
  params: SignRequestParams,
): Promise<Record<string, string>> {
  const now = params.now ?? Date.now;
  const issuedAtMs = now();
  const headers = normalizeHeaders(params.headers ?? {});
  headers["content-type"] = params.contentType ?? headerValue(headers, "content-type") ?? "application/json";
  headers["content-digest"] = contentDigestHeaderValue(params.body);

  const signer = createSigner(crypto.createPrivateKey(params.privateKeyPem), profile.alg, params.keyId);
  const signed = await httpbis.signMessage(
    {
      key: signer,
      name: profile.label,
      fields: [...profile.fields],
      params: [...profile.params],
      paramValues: {
        created: new Date(issuedAtMs),
        expires: new Date(issuedAtMs + profile.ttlSeconds * 1000),
        nonce: params.nonce ?? generateSignatureNonce(profile),
        tag: profile.tag,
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

export type VerifyRequestParams = {
  method: string;
  /** Absolute URL the verifier reconstructed for this request. */
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string | Uint8Array;
  /** The signer's raw Ed25519 public key for this key id, or null when we do not know it. */
  lookupPeerPublicKey: (keyId: string) => string | null | Promise<string | null>;
  /** Record the nonce; false means it has been used before. Omitting it disables the single-use check. */
  consumeNonce?: (params: { keyId: string; nonce: string; expiresAtMs: number }) => boolean | Promise<boolean>;
  now?: () => number;
};

/**
 * Verify one incoming request against a profile.
 *
 * Fail closed on every path: an unreadable header, an unknown key, an expired
 * window, a wrong tag, a mismatched digest and a reused nonce are all denials,
 * and none of them is distinguishable to the caller beyond its reason code.
 */
export async function verifyRequestWithProfile(
  profile: HttpSignatureProfile,
  params: VerifyRequestParams,
): Promise<HttpSignatureVerification> {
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
            algs: [profile.alg],
            verify: createVerifier(
              crypto.createPublicKey({
                key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey, "base64url")]),
                type: "spki",
                format: "der",
              }),
              profile.alg,
            ),
          };
        },
        requiredParams: [...profile.params],
        requiredFields: [...profile.fields],
        maxAge: profile.ttlSeconds,
        tolerance: profile.clockToleranceSeconds,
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
  if (seenTag !== profile.tag) {
    return { ok: false, reason: "wrong_tag", keyId: seenKeyId };
  }
  if (!seenKeyId || !seenNonce) {
    return { ok: false, reason: "malformed_signature", keyId: seenKeyId };
  }

  if (params.consumeNonce) {
    const fresh = await params.consumeNonce({
      keyId: seenKeyId,
      nonce: seenNonce,
      expiresAtMs: now() + nonceRetentionMs(profile),
    });
    if (!fresh) {
      return { ok: false, reason: "replayed_nonce", keyId: seenKeyId };
    }
  }

  return { ok: true, keyId: seenKeyId, nonce: seenNonce, createdAtMs: seenCreatedMs ?? now() };
}
