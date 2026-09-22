/**
 * One mechanism, for every secret this endpoint ISSUES rather than receives.
 *
 * The open endpoint mints two kinds of unguessable string and they are the same
 * mechanism with different lifetimes: the publication's token, which admits
 * anybody to the link for as long as it lives, and a visitor's conversation and
 * task ids, which admit one caller to one exchange. Both are 256 bits, both are
 * stored as a digest and looked up by it, both are compared in constant time,
 * and neither may ever appear in a log field, a refusal body or a metric label.
 *
 * WRITTEN ONCE BECAUSE THE FOURTH SPELLING WAS ALREADY A FINDING. The chunk A
 * review (A17) counted four places in this runtime that hash a bearer
 * credential at rest, each with its own encoding, and called four owners of one
 * shared fact what it is. Adding a fifth inside the same directory, for the
 * same endpoint, would have been that finding written down and then repeated.
 * So this module owns the mechanism and the two callers name their own objects:
 * `token.ts` keeps the publication credential's vocabulary and its reasoning,
 * `visitor-ids.ts` keeps the conversation binding's.
 *
 * WHAT EACH STEP IS FOR, stated here so neither caller restates it:
 *
 *   MINTED by `generatePairingToken()`, which is 256 bits of `randomBytes`
 *          rendered base64url. A second scheme would be a second thing to get
 *          wrong, and this one is already the instance's answer to "an
 *          unguessable string somebody may carry".
 *   BOUNDED and shape-checked BEFORE the digest. A stranger chooses the value
 *          on the way in, and hashing whatever arrives is work an
 *          unauthenticated caller can ask for by the megabyte. Refusing a
 *          value this endpoint could not have minted costs nothing.
 *   STORED as the hex SHA-256 and nothing else, so a row read by a page, a
 *          tool, a support dump or a backup of easy.db is not a hijack kit.
 *   COMPARED in constant time on the digests. Both lookups are point lookups
 *          by digest, so the compare can only fail on a read that raced a
 *          write; it is here anyway, because "we looked it up, so it matches"
 *          is the reasoning that makes a timing side channel invisible the day
 *          somebody turns a lookup into a scan.
 *   HANDLED in a log by the first eight hex of the digest, never by the secret.
 */

import { createHash } from "node:crypto";
import { generatePairingToken } from "../../infra/pairing-token.js";
import { safeEqualSecret } from "../../security/secret-equal.js";

/**
 * The longest value this endpoint will hash.
 *
 * A minted secret is 43 characters; the ceiling is generous enough to survive a
 * future scheme and small enough that refusing costs nothing.
 */
export const A2A_OPEN_SECRET_MAX_LENGTH = 256;

/** base64url, which is what `generatePairingToken` produces. */
const SECRET_SHAPE = /^[A-Za-z0-9_-]+$/;

/**
 * The constant a log line carries when the value cannot be hashed at all.
 *
 * A token that is too long or the wrong shape still produces a greppable line,
 * rather than a field that silently vanishes and leaves an operator reading a
 * refusal with nothing to match it to.
 */
export const A2A_OPEN_UNHASHABLE_HANDLE = "unhashable";

/** Eight hex is thirty-two bits: enough to tell an instance's handful apart. */
const HANDLE_HEX_CHARS = 8;

export type A2aOpenServerSecret = { secret: string; digest: string };

/** A fresh secret and the only part of it that is ever written down. */
export function mintA2aOpenServerSecret(): A2aOpenServerSecret {
  const secret = generatePairingToken();
  return { secret, digest: hashA2aOpenServerSecret(secret) ?? "" };
}

/**
 * The stored form of a secret, or null when it is not one this endpoint mints.
 *
 * Null rather than a digest of anything, so a bounded, keyable value is the only
 * thing that ever reaches the store: the shape and the length are checked BEFORE
 * the digest, which is the same rule the identifier bounds apply to every other
 * value a stranger chooses.
 */
export function hashA2aOpenServerSecret(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > A2A_OPEN_SECRET_MAX_LENGTH) {
    return null;
  }
  if (!SECRET_SHAPE.test(value)) {
    return null;
  }
  return createHash("sha256").update(value).digest("hex");
}

/** Whether a presented digest is the stored one, in constant time. */
export function a2aOpenServerSecretDigestMatches(
  presentedDigest: string | null,
  storedDigest: string | undefined,
): boolean {
  if (!presentedDigest || !storedDigest) {
    return false;
  }
  return safeEqualSecret(presentedDigest, storedDigest);
}

/**
 * A short, non-reversible handle for one secret, for a log line or a page row.
 *
 * It identifies a link or a conversation among an instance's handful, which is
 * the whole job. IT IS NOT A CREDENTIAL and must never be compared against one:
 * thirty-two bits is a label, and anything that admitted on a handle would
 * admit on a guess.
 */
export function a2aOpenServerSecretHandle(value: unknown): string {
  return hashA2aOpenServerSecret(value)?.slice(0, HANDLE_HEX_CHARS) ?? A2A_OPEN_UNHASHABLE_HANDLE;
}

/** The same handle, when the digest is what the caller already holds. */
export function a2aOpenDigestHandle(digest: string | undefined): string {
  return digest ? digest.slice(0, HANDLE_HEX_CHARS) : A2A_OPEN_UNHASHABLE_HANDLE;
}
