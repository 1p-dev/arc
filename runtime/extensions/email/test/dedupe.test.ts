// Includes the regression from upstream PR #39625: pagination-safe dedupe.
// The bug there was that after fetching N unseen messages, a fixed-size
// buffer would evict the NEWEST entries, so on the next cycle the oldest
// stayed in dedupe and the newest were treated as fresh (processed twice).
//
// Our DedupeCache evicts OLDEST, which is the correct ring policy. The
// 500-unread fixture below asserts that after inserting more than capacity
// items, the newest window is preserved.

import { describe, expect, it } from "vitest";
import { DedupeCache, hashBody } from "../src/inbound/dedupe.js";

describe("DedupeCache", () => {
  it("record returns false for exact-id duplicate", () => {
    const cache = new DedupeCache(100);
    expect(cache.record("a@host", hashBody("body"))).toBe(true);
    expect(cache.record("a@host", hashBody("body"))).toBe(false);
  });

  it("dedupes by body hash when Message-ID differs", () => {
    const cache = new DedupeCache(100);
    const bodyHash = hashBody("identical");
    expect(cache.record("a@host", bodyHash)).toBe(true);
    expect(cache.record("b@host", bodyHash)).toBe(false);
    expect(cache.has("b@host", bodyHash)).toBe(true);
  });

  it("has() returns false when unseen", () => {
    const cache = new DedupeCache(100);
    expect(cache.has("never@host", hashBody("x"))).toBe(false);
  });

  it("forgets a recorded message so downstream failures can retry", () => {
    const cache = new DedupeCache(100);
    const bodyHash = hashBody("retry me");
    cache.record("retry@host", bodyHash);

    expect(cache.forget("retry@host")).toBe(true);
    expect(cache.has("retry@host", bodyHash)).toBe(false);
    expect(cache.size()).toBe(0);
    expect(cache.record("retry@host", bodyHash)).toBe(true);
  });

  it("hands on only handled mail, by id and oldest first", () => {
    const a = new DedupeCache(100);
    a.record("1@h", hashBody("one"));
    a.record("2@h", hashBody("two"));
    a.record("3@h", hashBody("three"));
    expect(a.markHandled("1@h")).toBe(true);
    expect(a.markHandled("3@h")).toBe(true);
    expect(a.markHandled("3@h")).toBe(false);
    expect(a.handledIds()).toEqual(["1@h", "3@h"]);

    const b = new DedupeCache(100);
    b.restoreHandled(a.handledIds());
    expect(b.record("1@h", hashBody("one"))).toBe(false);
    // Its dispatch never succeeded, so it is tried again.
    expect(b.record("2@h", hashBody("two"))).toBe(true);
    // The same words under a new id are a new mail after a restart.
    expect(b.record("4@h", hashBody("three"))).toBe(true);
  });

  it("restores no more than it can hold, keeping the newest", () => {
    const cache = new DedupeCache(2);
    cache.restoreHandled(["1@h", "2@h", "3@h"]);
    expect(cache.handledIds()).toEqual(["2@h", "3@h"]);
  });

  describe("pagination-safe eviction (PR #39625 regression)", () => {
    it("keeps the newest window when overfilled", () => {
      const cache = new DedupeCache(10);
      for (let i = 0; i < 500; i++) {
        cache.record(`msg-${i}@host`, hashBody(`body-${i}`));
      }
      // Expect only the most recent 10 to survive.
      expect(cache.size()).toBe(10);
      // Newest 10 are ids 490..499.
      for (let i = 490; i < 500; i++) {
        expect(cache.has(`msg-${i}@host`)).toBe(true);
      }
      // Anything older than that window is evicted.
      for (let i = 0; i < 490; i++) {
        expect(cache.has(`msg-${i}@host`)).toBe(false);
      }
    });

    it("evicts in oldest-first order", () => {
      const cache = new DedupeCache(3);
      cache.record("a@h", hashBody("a"));
      cache.record("b@h", hashBody("b"));
      cache.record("c@h", hashBody("c"));
      cache.record("d@h", hashBody("d"));
      // "a" should be evicted; b,c,d present.
      expect(cache.has("a@h")).toBe(false);
      expect(cache.has("b@h")).toBe(true);
      expect(cache.has("c@h")).toBe(true);
      expect(cache.has("d@h")).toBe(true);
    });
  });

  it("rejects non-positive capacity", () => {
    expect(() => new DedupeCache(0)).toThrow();
    expect(() => new DedupeCache(-1)).toThrow();
  });
});

describe("hashBody", () => {
  it("is deterministic", () => {
    expect(hashBody("hello")).toBe(hashBody("hello"));
  });

  it("distinguishes different content", () => {
    expect(hashBody("hello")).not.toBe(hashBody("hello2"));
  });
});
