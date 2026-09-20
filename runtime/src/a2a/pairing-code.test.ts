import { describe, expect, it } from "vitest";
import { deriveCodeChallenge } from "../infra/device-code.js";
import {
  A2A_PAIRING_CODE_LENGTH,
  a2aPairingCodeCommitment,
  a2aPairingCodeMatches,
  formatA2aPairingCode,
  generateA2aPairingCode,
  normalizeA2aPairingCode,
} from "./pairing-code.js";

/**
 * The code a person reads out.
 *
 * The case that bites is `folds the characters a person mis-hears`: without it
 * a code containing a zero fails when the other person hears "oh", which turns
 * a correct pairing into a burnt attempt and, three of those later, a request
 * the owner has to raise again.
 */

describe("the pairing code", () => {
  it("has no character a person can confuse for another", () => {
    // I, L, O and U are absent, which is the whole point of the alphabet.
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const code = generateA2aPairingCode();
      expect(code).toHaveLength(A2A_PAIRING_CODE_LENGTH);
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]+$/);
    }
  });

  it("does not repeat itself", () => {
    const codes = new Set(Array.from({ length: 200 }, () => generateA2aPairingCode()));
    expect(codes.size).toBe(200);
  });

  it("shows as two groups of five", () => {
    expect(formatA2aPairingCode("ABCDE12345")).toBe("ABCDE-12345");
  });

  // THE ONE THAT BITES.
  it("folds the characters a person mis-hears", () => {
    const code = "0123456789";
    for (const heard of ["O123456789", "0i23456789", "0l23456789", "0123456789"]) {
      expect(normalizeA2aPairingCode(heard)).toBe(code);
    }
    expect(normalizeA2aPairingCode("VWXYZ01234")).toBe("VWXYZ01234");
    expect(normalizeA2aPairingCode("uWXYZ01234")).toBe("VWXYZ01234");
  });

  it("accepts the formatting a person types back", () => {
    expect(normalizeA2aPairingCode("abcde-12345")).toBe("ABCDE12345");
    expect(normalizeA2aPairingCode(" ABCDE 12345 ")).toBe("ABCDE12345");
  });

  it("rejects anything that is not a code, without saying how it is wrong", () => {
    for (const bad of ["", "ABCDE", "ABCDE123456", "ABCDE-1234!", null, undefined, "~~~~~~~~~~"]) {
      expect(normalizeA2aPairingCode(bad)).toBeNull();
    }
  });

  it("commits with the same hash the device sign-in commits with", () => {
    // One code-hash spelling in the runtime, not two.
    // Salted, so it is NOT the bare challenge any more: that is the change.
    expect(a2aPairingCodeCommitment("ABCDE12345", "s1")).not.toBe(deriveCodeChallenge("ABCDE12345"));
    // And two salts over one code give two commitments, which is what stops one
    // table of hashes covering every pairing there will ever be.
    expect(a2aPairingCodeCommitment("ABCDE12345", "s1")).not.toBe(a2aPairingCodeCommitment("ABCDE12345", "s2"));
  });

  it("matches its own code and nothing else", () => {
    const commitment = a2aPairingCodeCommitment("ABCDE12345", "s1");
    expect(a2aPairingCodeMatches("ABCDE12345", "s1", commitment)).toBe(true);
    expect(a2aPairingCodeMatches("ABCDE12346", "s1", commitment)).toBe(false);
    expect(a2aPairingCodeMatches("", "s1", commitment)).toBe(false);
    // The right code under the wrong salt is a wrong code.
    expect(a2aPairingCodeMatches("ABCDE12345", "s2", commitment)).toBe(false);
  });
});
