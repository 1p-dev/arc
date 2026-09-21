/**
 * The pairing code: a short-lived SECRET one person copies to another.
 *
 * To the two people it is "the code", and that word stays on every surface
 * they see. In this source it is called the secret wherever its nature matters,
 * because that is what changed under pairing wire 4 and what everything else
 * rests on: the asking installation MINTS it and never sends it, its person
 * copies it to their friend, the friend enters it on their own installation,
 * and each installation proves to the other that it holds it
 * (`pairing/proof.ts`). Whoever receives the code is who gets connected, so a
 * link that leads anywhere else cannot complete.
 *
 * WHAT IT REPLACED. Wires 2 and 3 used a ten-character string both sides
 * DERIVED from an ephemeral exchange and two people compared, read aloud. It
 * was fifty bits, which is right for a compared string and useless for a
 * secret; and whatever answered the link always knew it, so it proved nothing
 * to the asking side. The commitment, the salt and the derivation went with it.
 *
 * This module owns the ENCODING and the two numbers a person meets: how long a
 * code lives and how many wrong tries it survives. The attempt rule itself is
 * `recordFailedPairingAttempt` in `../infra/pairing-attempts.ts`, shared with
 * the desktop sign-in's device code, and the TTL-prune and burn-on-last-miss
 * shape is that flow's, carried over to the A2A tables.
 *
 * THE ALPHABET IS STILL CROCKFORD'S, without I, L, O or U, though the code is
 * pasted now rather than spoken: a person still reads it, checks it and
 * sometimes retypes it, thirty-two symbols map one byte each without bias, and
 * the four classic substitutions fold away on the way in.
 */

import crypto from "node:crypto";

/** Crockford base32 without I, L, O or U. 32 symbols, so one byte maps unbiased. */
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * How many characters the copied secret has: thirty, so 150 bits.
 *
 * THE LENGTH IS THE SECURITY, AND THE FLOOR IS 128 BITS. The asking
 * installation proves knowledge of this secret with a MAC, and it proves
 * FIRST: that MAC reaches whatever answered the link before anything has been
 * verified, and the owner's MAC reaches whoever made a request. A MAC is a
 * value anybody holding it can test guesses against offline, at any speed, with
 * no attempt counter in the way. At 150 bits there is nothing to search. At the
 * fifty bits the spoken code had, a forged link recovers the secret in minutes
 * (the independent review of section 01 measured that search against a bare
 * hash) and completes the pairing it was built to be unable to complete. So
 * this number is never shortened to be friendlier: the code is COPIED, not read
 * aloud, and a person pastes thirty characters as easily as ten.
 * `pairing-code.test.ts` holds the floor.
 */
export const A2A_PAIRING_SECRET_LENGTH = 30;

/** The floor the length above is held to, in bits. */
export const A2A_PAIRING_SECRET_MIN_BITS = 128;

/** How the code is shown to a person: groups of five, six of them. */
export const A2A_PAIRING_SECRET_GROUP = 5;

export const A2A_PAIRING_CODE_TTL_MS = 10 * 60 * 1000;

/**
 * Wrong tries a single request survives, applied through
 * `recordFailedPairingAttempt` ON BOTH SIDES. On the owner's, a wrong code
 * entered against the asking side's proof: five covers a genuine mis-paste.
 * On the asking side, an `approved` whose proof does not verify: that is never
 * a typo, and the request is ended after the same few because nothing good is
 * left for it to wait for.
 */
export const A2A_PAIRING_CODE_MAX_ATTEMPTS = 5;

/** The characters a person is likely to substitute, and what they meant. */
const CONFUSABLES: Record<string, string> = { I: "1", L: "1", O: "0", U: "V" };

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
 * than as a distinct error: a malformed code and a wrong code must look the
 * same from outside.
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

/** The secret as a person sees it: `XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX`. */
export function formatA2aPairingSecret(secret: string): string {
  const groups: string[] = [];
  for (let index = 0; index < secret.length; index += A2A_PAIRING_SECRET_GROUP) {
    groups.push(secret.slice(index, index + A2A_PAIRING_SECRET_GROUP));
  }
  return groups.join("-");
}
