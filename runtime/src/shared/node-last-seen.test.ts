// The pairing record's answer to "when was this computer last recorded", read
// from both shapes it arrives in: the store's token map and the RPC's array.

import { describe, expect, it } from "vitest";
import { maxStamp, pairedLastSeenMs } from "./node-last-seen.js";

describe("pairedLastSeenMs", () => {
  it("takes the latest stamp from a token map", () => {
    expect(
      pairedLastSeenMs({
        createdAtMs: 100,
        approvedAtMs: 200,
        tokens: { a: { lastUsedAtMs: 900 }, b: { lastUsedAtMs: 500 } },
      }),
    ).toBe(900);
  });

  it("reads the same answer out of the RPC's token array", () => {
    expect(pairedLastSeenMs({ createdAtMs: 100, approvedAtMs: 200, tokens: [{ lastUsedAtMs: 900 }, {}] })).toBe(900);
  });

  it("counts a live connection and falls back to the pairing dates", () => {
    expect(pairedLastSeenMs({ createdAtMs: 100, approvedAtMs: 200 }, 1_000)).toBe(1_000);
    expect(pairedLastSeenMs({ createdAtMs: 100 })).toBe(100);
    expect(pairedLastSeenMs(undefined, 42)).toBe(42);
    expect(pairedLastSeenMs(undefined)).toBeUndefined();
  });

  it("ignores anything that is not a finite number", () => {
    expect(pairedLastSeenMs({ createdAtMs: "yesterday", approvedAtMs: Number.NaN, tokens: 7 })).toBeUndefined();
    expect(maxStamp(undefined, undefined)).toBeUndefined();
    expect(maxStamp(1, undefined, 3)).toBe(3);
  });
});
