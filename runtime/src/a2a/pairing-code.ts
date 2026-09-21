/**
 * The short-lived code one human reads out to another.
 *
 * This module owns ONE thing the runtime did not already have: an encoding a
 * person can say over a phone. Everything else about the code flow is borrowed.
 * The commitment is `deriveCodeChallenge` from `../infra/device-code.ts`, the
 * same S256 the desktop sign-in commits with, so there is one code-hash
 * spelling in the runtime rather than two. The comparison is `safeEqualSecret`.
 * The attempt rule is `recordFailedPairingAttempt` in
 * `../infra/pairing-attempts.ts`, extracted out of the device-code flow so both
 * use it. The TTL-prune-on-load and burn-on-last-miss shape is that flow's,
 * carried over to the A2A tables.
 *
 * WHY A NEW ENCODING AT ALL. `docs/access.md` step 3 has the requesting person
 * send the code to the owner "through their normal messaging or a phone call".
 * The two existing code generators are both for pasting: `pairing-token.ts` is
 * 32 random bytes of base64url for a URL, and the device-pair extension's
 * `encodeSetupCode` is a base64 JSON payload for a text field. Neither can be
 * read aloud, and a mis-heard character has to fail as a wrong code rather than
 * as a different code. So: ten characters of Crockford base32, which has no I,
 * L, O or U, grouped in fives, with the classic substitutions folded away on
 * the way in.
 *
 * Ten characters of a 32-symbol alphabet is 50 bits. With five attempts and a
 * ten-minute life, guessing is not the threat; the attempt counter is for a
 * code that leaked into a chat log or was read out in the wrong room, exactly
 * as the device code's is.
 */

import crypto from "node:crypto";
import { deriveCodeChallenge } from "../infra/device-code.js";
import { safeEqualSecret } from "../security/secret-equal.js";

/** Crockford base32 without I, L, O or U. 32 symbols, so one byte maps unbiased. */
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export const A2A_PAIRING_CODE_LENGTH = 10;

/** How the code is shown to a person: two groups of five. */
export const A2A_PAIRING_CODE_GROUP = 5;

export const A2A_PAIRING_CODE_TTL_MS = 10 * 60 * 1000;

/**
 * Entry attempts a single code survives, applied through
 * `recordFailedPairingAttempt`. Five covers a genuine mistype and stops a
 * leaked code being ground against a list of candidates.
 */
export const A2A_PAIRING_CODE_MAX_ATTEMPTS = 5;

/** The characters a person is likely to substitute, and what they meant. */
const CONFUSABLES: Record<string, string> = { I: "1", L: "1", O: "0", U: "V" };

export function generateA2aPairingCode(): string {
  const bytes = crypto.randomBytes(A2A_PAIRING_CODE_LENGTH);
  let code = "";
  for (const byte of bytes) {
    code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  }
  return code;
}

/**
 * The canonical form of whatever a person typed.
 *
 * Case, spaces, hyphens and the four confusable letters all fold away, so the
 * code on the phone and the code in the box are the same string before either
 * is hashed. Returns null when nothing usable is left, and every caller treats
 * that as a wrong code rather than as a distinct error -- a malformed code and
 * a wrong code must look the same from outside.
 */
export function normalizeA2aPairingCode(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  let out = "";
  for (const character of raw.toUpperCase()) {
    if (character === " " || character === "-" || character === "\t") {
      continue;
    }
    const mapped = CONFUSABLES[character] ?? character;
    if (!CODE_ALPHABET.includes(mapped)) {
      return null;
    }
    out += mapped;
  }
  return out.length === A2A_PAIRING_CODE_LENGTH ? out : null;
}

/** The code as a person should see it: `XXXXX-XXXXX`. */
export function formatA2aPairingCode(code: string): string {
  const groups: string[] = [];
  for (let index = 0; index < code.length; index += A2A_PAIRING_CODE_GROUP) {
    groups.push(code.slice(index, index + A2A_PAIRING_CODE_GROUP));
  }
  return groups.join("-");
}

// ---------------------------------------------------------------------------
// Pairing wire 4: the code is a SECRET one person copies to another
// ---------------------------------------------------------------------------

/**
 * How many characters the copied secret has: thirty, so 150 bits.
 *
 * THE LENGTH IS THE SECURITY, AND THE FLOOR IS 128 BITS. Under wire 4 the
 * asking installation proves knowledge of this secret with a MAC
 * (`pairing/proof.ts`), and it proves FIRST: that MAC reaches whatever answered
 * the link before anything has been verified, and the owner's MAC reaches
 * whoever made a request. A MAC is a value anybody holding it can test guesses
 * against offline, at any speed, with no attempt counter in the way. At 150
 * bits there is nothing to search. At the fifty bits the spoken code had, a
 * forged link recovers the secret in minutes (the independent review of section
 * 01 measured that search against a bare hash) and completes the pairing it was
 * built to be unable to complete. So this number is never shortened to be
 * friendlier: the code is COPIED, not read aloud, and a person pastes thirty
 * characters as easily as ten. `pairing-code.test.ts` holds the floor.
 */
export const A2A_PAIRING_SECRET_LENGTH = 30;

/** The floor the length above is held to, in bits. */
export const A2A_PAIRING_SECRET_MIN_BITS = 128;

/** A fresh secret: thirty symbols of the alphabet above, one unbiased byte each. */
export function generateA2aPairingSecret(): string {
  const bytes = crypto.randomBytes(A2A_PAIRING_SECRET_LENGTH);
  let secret = "";
  for (const byte of bytes) {
    secret += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  }
  return secret;
}

/**
 * What a chat app does to a pasted string, folded away with the hyphens.
 *
 * The secret travels through somebody's messenger, and messengers wrap lines,
 * turn a hyphen between groups into a dash, and leave zero-width characters in
 * what a person copies back out. None of that is the person's mistake, and each
 * would otherwise cost them one of five attempts.
 */
const SECRET_SEPARATORS = /[\s\-‐-―−​-‍⁠]/u;

/**
 * The canonical form of whatever a person pasted, or null.
 *
 * Case, every kind of white space, hyphens and dashes, zero-width characters
 * and the four confusable letters fold away. Anything else, and any length but
 * the whole secret, is null, which every caller treats as a wrong code rather
 * than as a distinct error.
 */
export function normalizeA2aPairingSecret(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  let out = "";
  for (const character of raw.toUpperCase()) {
    if (SECRET_SEPARATORS.test(character)) {
      continue;
    }
    const mapped = CONFUSABLES[character] ?? character;
    if (!CODE_ALPHABET.includes(mapped)) {
      return null;
    }
    out += mapped;
    if (out.length > A2A_PAIRING_SECRET_LENGTH) {
      return null;
    }
  }
  return out.length === A2A_PAIRING_SECRET_LENGTH ? out : null;
}

/** The secret as a person sees it: six groups of five. */
export function formatA2aPairingSecret(secret: string): string {
  return formatA2aPairingCode(secret);
}

/** Bytes of randomness the commitment is bound to. Sent beside it. */
export const A2A_PAIRING_CODE_SALT_BYTES = 16;

export function generateA2aPairingCodeSalt(): string {
  return crypto.randomBytes(A2A_PAIRING_CODE_SALT_BYTES).toString("base64url");
}

/**
 * What the owner stores: the requester's commitment to its code.
 *
 * SALTED, AND THE SALT IS THE POINT. It was a bare S256 of the code, the same
 * one the device sign-in uses, and that is right there because a device code is
 * never seen by anybody but the person typing it. This one crosses the wire in
 * the request body and sits in the owner's `code_hash`, and the code behind it
 * is ten characters of a 32-symbol alphabet: fifty bits. The independent review
 * of chunks B and C measured the search -- about five minutes on eighty rented
 * GPUs against a ten-minute code, seconds on an ASIC -- so the docstring's old
 * claim that "a proxy that logged the request body has learned nothing" was
 * true of a casual proxy and false of a funded one.
 *
 * A per-request salt makes precomputation worthless and the work per-request.
 * It is not a secret: it travels in the same body, and its job is to stop one
 * table of hashes covering every pairing there will ever be.
 *
 * What this does NOT do is bind the commitment to the two instances. That is
 * the key-binding work, where the code stops being a value the requester picks
 * and becomes a function of a transcript carrying both keys.
 */
export function a2aPairingCodeCommitment(code: string, salt: string): string {
  return deriveCodeChallenge(`${A2A_PAIRING_CODE_COMMITMENT_LABEL}|${salt}|${code}`);
}

/** In the hash input so a digest from this scheme cannot be read as another's. */
const A2A_PAIRING_CODE_COMMITMENT_LABEL = "easy-a2a-code-v1";

/** Constant-time check of a typed code against a stored commitment. */
export function a2aPairingCodeMatches(typed: string, salt: string, commitment: string): boolean {
  return safeEqualSecret(a2aPairingCodeCommitment(typed, salt), commitment);
}
