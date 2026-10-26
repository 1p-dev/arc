/**
 * The credential, in its two halves, pinned separately.
 *
 * They are separate cases because a mutation run showed they defend each other:
 * breaking the store's lookup so it returns ANY open row left every admission
 * test green, because the constant-time compare caught it. That is the defence
 * working, and it is also the reason a behavioural test cannot pin either half
 * on its own. So the bound, the shape and the compare each get a case here.
 */

import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { deriveShareToken } from "../../sharing/link.js";
import { A2A_OPEN_TOKEN_MAX_LENGTH, a2aOpenTokenHashMatches, hashA2aOpenToken } from "./token.js";

/** A link secret of the shape the instance keeps, for a test's derivations. */
const SECRET = randomBytes(32); // secret-scan-ok: a derived or random test value, not a literal

/** A public link's token, as the share derivation mints it (F12). */
function derived(shareId: string, generation = 0): { token: string; tokenHash: string } {
  const token = deriveShareToken(shareId, generation, SECRET) ?? ""; // secret-scan-ok: a derived or random test value, not a literal
  return { token, tokenHash: hashA2aOpenToken(token) ?? "" };
}

describe("a derived token", () => {
  it("is the shape this endpoint hashes, different per share and per generation, and only its hash is stored", () => {
    const first = derived("share-a");
    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(derived("share-b").token).not.toBe(first.token);
    // Rotation moves the generation, so the old token stops matching.
    expect(derived("share-a", 1).token).not.toBe(first.token);
    // The hash is not the token, which is the only property that makes storing
    // it instead of the token worth anything.
    expect(first.tokenHash).not.toContain(first.token);
  });
});

describe("hashing what a stranger sent", () => {
  it("refuses a segment that is not the shape this endpoint mints, before the digest", () => {
    // The bound and the shape precede the digest, so an unauthenticated caller
    // cannot ask for hashing work by the megabyte.
    expect(hashA2aOpenToken("x".repeat(A2A_OPEN_TOKEN_MAX_LENGTH + 1))).toBeNull();
    expect(hashA2aOpenToken("")).toBeNull();
    expect(hashA2aOpenToken("has spaces")).toBeNull();
    expect(hashA2aOpenToken("a/b")).toBeNull();
    expect(hashA2aOpenToken("a.b")).toBeNull();
    expect(hashA2aOpenToken(undefined)).toBeNull();
    expect(hashA2aOpenToken(42)).toBeNull();
  });

  it("hashes what it does mint, at the bound and under it (the control)", () => {
    // Without this the case above would pass against a function that refuses
    // everything, which would make every open link unreachable.
    expect(hashA2aOpenToken("x".repeat(A2A_OPEN_TOKEN_MAX_LENGTH))).toMatch(/^[0-9a-f]{64}$/);
    expect(hashA2aOpenToken(derived("share-a").token)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashA2aOpenToken("a-b_C9")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("the compare", () => {
  // THE ONE THAT BITES, and nothing else in the suite pins it: the store's
  // lookup finds the row by hash, so a compare that answered true for anything
  // would be invisible until the day somebody changed the lookup to a scan.
  it("refuses a hash that is not the one on the row", () => {
    const a = derived("share-a");
    const b = derived("share-b");
    expect(a2aOpenTokenHashMatches(a.tokenHash, b.tokenHash)).toBe(false);
    expect(a2aOpenTokenHashMatches(a.tokenHash, a.tokenHash)).toBe(true);
  });

  it("refuses when either side is absent", () => {
    const minted = derived("share-a");
    expect(a2aOpenTokenHashMatches(null, minted.tokenHash)).toBe(false);
    expect(a2aOpenTokenHashMatches(minted.tokenHash, undefined)).toBe(false);
    expect(a2aOpenTokenHashMatches("", "")).toBe(false);
  });
});
