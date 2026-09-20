/**
 * The unguessable half of a share link, and the reason the card is safe to
 * show at all.
 *
 * WHAT THIS REPLACED. The share URL was `/__a2a__/agent/<hostAgentId>`, and an
 * agent id is a word an operator chose: `general`, `main`, `researcher`. One
 * GET per guess. That is why `{02t}`'s card at that path is deliberately blank
 * -- a name, a description or a picture there would be handed to anybody who
 * guessed the word, and section 01 had already closed exactly that oracle on
 * the pairing route. The operator's ruling of 2026-09-20 wants the card, so the
 * link has to stop being guessable first.
 *
 * 256 BITS, FROM `crypto.randomBytes`. Not a UUID: v4 carries 122 bits and is
 * conventionally treated as an identifier rather than a secret, and a reader
 * who sees a UUID in a URL reasonably assumes it is safe to log. base64url so
 * it survives a URL, a chat message and a copy-paste without escaping, and so a
 * person can read the shape of it back.
 *
 * A TOKEN IS NOT AN AUTHORIZATION, and nothing here should be read as saying
 * otherwise. Holding the link discloses the card its operator wrote for the
 * share and nothing else; using the agent still needs a pairing two people
 * complete out loud (`docs/access.md`: a public URL never grants access). What
 * the entropy buys is that the disclosure is the operator's deliberate act
 * rather than a consequence of somebody guessing a word.
 */

import crypto from "node:crypto";

/** 32 bytes, so 256 bits, so 43 base64url characters. */
export const A2A_SHARE_TOKEN_BYTES = 32;

/** What a token looks like: base64url, no padding, exactly the length above. */
const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** A fresh token. Never derived from anything: derivation is what made ids guessable. */
export function mintA2aShareToken(): string {
  return crypto.randomBytes(A2A_SHARE_TOKEN_BYTES).toString("base64url");
}

/**
 * Is this the shape of one of our tokens?
 *
 * Checked before a store read so a path segment that cannot be a token costs
 * nothing, and so the route's answer for a malformed token is the same answer
 * it gives for a well-formed one nobody published.
 */
export function isA2aShareTokenShape(value: unknown): value is string {
  return typeof value === "string" && SHARE_TOKEN_RE.test(value);
}

/**
 * A short, stable, NON-REVERSIBLE name for a token, for a local file or a log.
 *
 * The token is a secret, so it never becomes a filename and never reaches a log
 * line: anything that can read the state directory or the journal would then
 * hold the link. Sixteen hex characters is 64 bits, which is far more than
 * enough to tell apart the handful of links one instance is waiting on and far
 * too little to invert.
 */
export function a2aShareTokenFingerprint(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex").slice(0, 16);
}

/**
 * Constant-time equality for two tokens.
 *
 * The route resolves a token through an indexed store read rather than by
 * comparing candidates, so this is not on the hot path; it is here for the one
 * place that does compare (a rotation checking it actually changed) and so that
 * nobody reaches for `===` on a secret out of habit.
 */
export function a2aShareTokensEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
