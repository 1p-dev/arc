import { describe, expect, it } from "vitest";
import {
  A2A_PAIRING_SECRET_LENGTH,
  A2A_PAIRING_SECRET_MIN_BITS,
  formatA2aPairingSecret,
  generateA2aPairingSecret,
  normalizeA2aPairingSecret,
} from "./pairing-code.js";

/**
 * Pairing wire 4: the code is a secret one person COPIES to another.
 *
 * The case that bites is the floor. Everything that makes a forged link fail
 * rests on nobody being able to search this secret from a MAC made under it.
 */
describe("the copied pairing secret", () => {
  // THE ONE THAT BITES.
  it("never carries less than 128 bits, and says why", () => {
    // The asking side's proof (`pairing/proof.ts`) reaches whatever answered
    // the link BEFORE anything is verified, and the owner's reaches whoever
    // asked. Both are values a holder tests guesses against offline, with no
    // attempt counter in the way. The spoken code's fifty bits fall to that
    // search in minutes; this does not. Do not shorten it to be friendlier.
    const bitsPerSymbol = Math.log2(32);
    expect(A2A_PAIRING_SECRET_LENGTH * bitsPerSymbol).toBeGreaterThanOrEqual(A2A_PAIRING_SECRET_MIN_BITS);
    expect(A2A_PAIRING_SECRET_MIN_BITS).toBeGreaterThanOrEqual(128);
    expect(generateA2aPairingSecret()).toHaveLength(A2A_PAIRING_SECRET_LENGTH);
  });

  it("is drawn from the alphabet with no confusable character, and does not repeat", () => {
    const secrets = new Set<string>();
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const secret = generateA2aPairingSecret();
      expect(secret).toMatch(/^[0-9A-HJKMNP-TV-Z]{30}$/);
      secrets.add(secret);
    }
    expect(secrets.size).toBe(200);
  });

  it("shows as six groups of five", () => {
    expect(formatA2aPairingSecret("ABCDE12345FGHJK67890MNPQRSTVWX")).toBe("ABCDE-12345-FGHJK-67890-MNPQR-STVWX");
  });

  it("survives what a chat app does to a pasted string", () => {
    const secret = "ABCDE12345FGHJK67890MNPQRSTVWX";
    for (const pasted of [
      "ABCDE-12345-FGHJK-67890-MNPQR-STVWX",
      "abcde-12345-fghjk-67890-mnpqr-stvwx",
      "  ABCDE 12345 FGHJK 67890 MNPQR STVWX\n",
      "ABCDE-12345-FGHJK-\r\n67890-MNPQR-STVWX",
      "ABCDE\u201312345\u2013FGHJK\u201467890\u2011MNPQR\u2212STVWX",
      "ABCDE\u200B12345\u00A0FGHJK\u206067890\tMNPQR\u200DSTVWX",
    ]) {
      expect(normalizeA2aPairingSecret(pasted)).toBe(secret);
    }
    // And the four letters a person reads for a digit, as before.
    expect(normalizeA2aPairingSecret("OIL00-00000-00000-00000-00000-0000u")).toBe(`011${"0".repeat(26)}V`);
  });

  it("rejects anything that is not the whole secret, without saying how it is wrong", () => {
    for (const bad of [
      "",
      null,
      undefined,
      // The old spoken code, and a secret with one character missing or added.
      "ABCDE-12345",
      "ABCDE12345FGHJK67890MNPQRSTVW",
      "ABCDE12345FGHJK67890MNPQRSTVWXY",
      "ABCDE12345FGHJK67890MNPQRSTVW!",
      "~".repeat(30),
    ]) {
      expect(normalizeA2aPairingSecret(bad)).toBeNull();
    }
  });
});
