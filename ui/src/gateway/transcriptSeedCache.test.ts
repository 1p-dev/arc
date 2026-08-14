import { afterEach, describe, expect, it, vi } from "vitest";
import type { RawChatMessage } from "@/lib/message-converter";
import {
  TRANSCRIPT_SEED_MAX_ENTRIES,
  TRANSCRIPT_SEED_TTL_MS,
  readTranscriptSeed,
  storeTranscriptSeed,
} from "./transcriptSeedCache";

function fakeGateway(url = "wss://gateway.test/ws") {
  return { httpBaseUrl: url };
}

function rows(prefix: string, count: number): RawChatMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    role: "assistant",
    content: `${prefix} ${index + 1}`,
  })) as RawChatMessage[];
}

describe("transcriptSeedCache", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("misses on an unknown session and round-trips a stored tail", () => {
    const gateway = fakeGateway();
    expect(readTranscriptSeed(gateway, "agent:a:1")).toBeNull();
    const tail = rows("a", 2);
    storeTranscriptSeed(gateway, "agent:a:1", tail);
    expect(readTranscriptSeed(gateway, "agent:a:1")).toBe(tail);
  });

  it("expires entries after the TTL", () => {
    vi.useFakeTimers();
    const gateway = fakeGateway();
    storeTranscriptSeed(gateway, "agent:a:1", rows("a", 1));
    vi.setSystemTime(Date.now() + TRANSCRIPT_SEED_TTL_MS);
    expect(readTranscriptSeed(gateway, "agent:a:1")).not.toBeNull();
    vi.setSystemTime(Date.now() + 1);
    expect(readTranscriptSeed(gateway, "agent:a:1")).toBeNull();
  });

  it("keeps at most the cap, evicting the oldest store", () => {
    const gateway = fakeGateway();
    const keys = Array.from(
      { length: TRANSCRIPT_SEED_MAX_ENTRIES + 1 },
      (_, index) => `agent:a:${index + 1}`,
    );
    for (const key of keys) storeTranscriptSeed(gateway, key, rows(key, 1));
    expect(readTranscriptSeed(gateway, keys[0])).toBeNull();
    for (const key of keys.slice(1)) {
      expect(readTranscriptSeed(gateway, key)).not.toBeNull();
    }
  });

  it("re-storing refreshes a session's eviction slot", () => {
    const gateway = fakeGateway();
    // Fill the cache, re-store the oldest, then add one more: the second
    // store becomes the oldest untouched entry and is the one evicted.
    const keys = Array.from(
      { length: TRANSCRIPT_SEED_MAX_ENTRIES },
      (_, index) => `agent:a:${index + 1}`,
    );
    for (const key of keys) storeTranscriptSeed(gateway, key, rows(key, 1));
    storeTranscriptSeed(gateway, keys[0], rows("again", 1));
    storeTranscriptSeed(gateway, "agent:a:extra", rows("extra", 1));
    expect(readTranscriptSeed(gateway, keys[1])).toBeNull();
    for (const key of [keys[0], ...keys.slice(2), "agent:a:extra"]) {
      expect(readTranscriptSeed(gateway, key)).not.toBeNull();
    }
  });

  it("an empty tail deletes the previous entry instead of storing", () => {
    const gateway = fakeGateway();
    storeTranscriptSeed(gateway, "agent:a:1", rows("a", 2));
    storeTranscriptSeed(gateway, "agent:a:1", []);
    expect(readTranscriptSeed(gateway, "agent:a:1")).toBeNull();
  });

  it("never serves across a different connection URL or client instance", () => {
    const gateway = fakeGateway("wss://tenant-one.test/ws");
    storeTranscriptSeed(gateway, "agent:main:main", rows("tenant-one", 1));

    // Same client object reconnected to a different gateway URL.
    gateway.httpBaseUrl = "wss://tenant-two.test/ws";
    expect(readTranscriptSeed(gateway, "agent:main:main")).toBeNull();
    gateway.httpBaseUrl = "wss://tenant-one.test/ws";
    expect(readTranscriptSeed(gateway, "agent:main:main")).not.toBeNull();

    // Different client instance, same URL: per-instance scope misses.
    expect(readTranscriptSeed(fakeGateway("wss://tenant-one.test/ws"), "agent:main:main")).toBeNull();
  });
});
