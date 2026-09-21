/**
 * The open publication's own credential.
 *
 * It is a bearer credential in a URL path, so it gets the handling a pairing
 * code gets and then some: a pairing code admits one instance for a few minutes
 * after two people compared it, and this one admits ANYBODY to the publication
 * for as long as it lives.
 *
 *   MINTED by `generatePairingToken()`, which is 256 bits of `randomBytes`
 *          rendered base64url. A second scheme would be a second thing to get
 *          wrong, and this one is already the instance's answer to "an
 *          unguessable string a person may carry".
 *   STORED as its SHA-256 only. A row read by the page, the tool or a future
 *          projection cannot leak it, and an operator who loses the link rotates
 *          rather than reads it back.
 *   COMPARED in constant time, on the hashes, after the point lookup that found
 *          the row. The lookup is an index probe and the compare is what
 *          actually decides, so a near-miss cannot be timed out of the endpoint.
 *   NEVER   in a log field, a refusal body or a metric label. That needs care
 *          rather than intent, because `logA2aRefusal` runs BEFORE the
 *          `res.headersSent` short circuit, so a field passed to it is always
 *          written, and on the open route the path segment IS the credential.
 *
 * DELIBERATELY NOT THE SHARE CARD'S TOKEN. A cosmetic rotation of a share card
 * would otherwise kill every live public conversation, an open publication that
 * was never shared by link still needs an address, and the two secrets want
 * opposite handling: a share link is made to be pasted into a chat app where
 * every unfurler will fetch it.
 */

import { createHash } from "node:crypto";
import { generatePairingToken } from "../../infra/pairing-token.js";
import { safeEqualSecret } from "../../security/secret-equal.js";

/**
 * The longest path segment this endpoint will hash.
 *
 * A stranger controls the segment, and hashing whatever arrives is work an
 * unauthenticated caller can ask for by the megabyte. A minted token is 43
 * characters; the ceiling is generous enough to survive a future scheme and
 * small enough that refusing costs nothing.
 */
export const A2A_OPEN_TOKEN_MAX_LENGTH = 256;

/** base64url, which is what `generatePairingToken` produces. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]+$/;

export type A2aOpenTokenMint = { token: string; tokenHash: string };

/** A fresh credential and the only part of it that is ever written down. */
export function mintA2aOpenToken(): A2aOpenTokenMint {
  const token = generatePairingToken();
  return { token, tokenHash: hashA2aOpenToken(token) ?? "" };
}

/**
 * The stored form of a token, or null when it is not one this endpoint mints.
 *
 * Null rather than a hash of anything, so a bounded, keyable value is the only
 * thing that ever reaches the store: the shape and the length are checked BEFORE
 * the digest, which is the same rule the identifier bounds apply to every other
 * value a stranger chooses.
 */
export function hashA2aOpenToken(token: unknown): string | null {
  if (typeof token !== "string" || token.length === 0 || token.length > A2A_OPEN_TOKEN_MAX_LENGTH) {
    return null;
  }
  if (!TOKEN_SHAPE.test(token)) {
    return null;
  }
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Whether a presented token's hash is the one on the row, in constant time.
 *
 * The row was found by hash, so this compare can only ever fail on a read that
 * raced a rotation. It is here anyway, because "we looked it up, so it matches"
 * is the reasoning that makes a timing side channel invisible the day somebody
 * changes the lookup to a scan.
 */
export function a2aOpenTokenHashMatches(presentedHash: string | null, storedHash: string | undefined): boolean {
  if (!presentedHash || !storedHash) {
    return false;
  }
  return safeEqualSecret(presentedHash, storedHash);
}

/**
 * A short, non-reversible handle for a token, for a log line and a page row.
 *
 * THE TOKEN IS NEVER WHAT IDENTIFIES A LINK IN AN OPERATOR-FACING PLACE. The
 * paired route logs `agent=<id>`, which is a name; the equivalent value on the
 * open route is the credential itself, and a public endpoint refuses most of
 * what reaches it, so logging the token would put it in the journal on nearly
 * every request. This is the first eight hex of its SHA-256: stable across
 * requests, so an operator can match a run of refusals to one link, and
 * non-reversible, so the journal is not a list of live addresses.
 *
 * EIGHT HEX IS THIRTY-TWO BITS, deliberately. It identifies a link among an
 * instance's handful, which is the whole job; it is not a credential and must
 * never be compared against one. A token this cannot hash -- too long, wrong
 * shape -- gets a constant rather than an empty string, so a malformed request
 * still produces a greppable line instead of a field that silently vanishes.
 */
export const A2A_OPEN_UNHASHABLE_HANDLE = "unhashable";

export function a2aOpenTokenHandle(token: unknown): string {
  return hashA2aOpenToken(token)?.slice(0, 8) ?? A2A_OPEN_UNHASHABLE_HANDLE;
}
