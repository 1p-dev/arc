import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import { consumeA2aNonce } from "./nonces.js";

/**
 * Spent nonces.
 *
 * The case that bites is `still refuses a nonce after a restart`: hold these in
 * memory and every gateway restart reopens a replay window as wide as the
 * signature's life, which is the whole reason this is a table.
 */

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-nonces-");
});

afterEach(() => {
  env.dispose();
});

describe("replay nonces", () => {
  it("accepts a nonce once", async () => {
    const use = { keyId: "key-a", nonce: "n1", expiresAtMs: Date.now() + 60_000 };
    expect(await consumeA2aNonce(use)).toBe(true);
    expect(await consumeA2aNonce(use)).toBe(false);
  });

  it("scopes a nonce to its key, so two peers may pick the same one", async () => {
    const expiresAtMs = Date.now() + 60_000;
    expect(await consumeA2aNonce({ keyId: "key-a", nonce: "same", expiresAtMs })).toBe(true);
    expect(await consumeA2aNonce({ keyId: "key-b", nonce: "same", expiresAtMs })).toBe(true);
  });

  // THE ONE THAT BITES.
  it("still refuses a nonce after a restart", async () => {
    const use = { keyId: "key-a", nonce: "n1", expiresAtMs: Date.now() + 60_000 };
    expect(await consumeA2aNonce(use)).toBe(true);
    env.restart();
    expect(await consumeA2aNonce(use)).toBe(false);
  });

  it("sweeps records that outlived the window they protected", async () => {
    const now = 1_000_000;
    expect(await consumeA2aNonce({ keyId: "key-a", nonce: "old", expiresAtMs: now + 10, now: () => now })).toBe(true);
    // A later request sweeps anything already past its expiry. The swept nonce
    // could only ever have denied a signature too old to verify anyway.
    const later = now + 1_000;
    expect(await consumeA2aNonce({ keyId: "key-a", nonce: "new", expiresAtMs: later + 10, now: () => later })).toBe(
      true,
    );
    expect(await consumeA2aNonce({ keyId: "key-a", nonce: "old", expiresAtMs: later + 10, now: () => later })).toBe(
      true,
    );
  });
});
