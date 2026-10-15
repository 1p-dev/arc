import { afterEach, describe, expect, it } from "vitest";
import {
  loadReadinessCache,
  saveReadinessCache,
  READINESS_CACHE_KEY,
  READINESS_CACHE_VERSION,
} from "./useGatewayReadiness";

// Regression coverage for old tracker #103: a stale onboarding-readiness cache
// must NOT survive an upgrade and pin the provider-setup page. The cache is
// guarded by a version stamp + TTL; old/expired entries are discarded on load.

afterEach(() => {
  localStorage.clear();
});

describe("readiness cache upgrade-safety guard (#103)", () => {
  it("round-trips a fresh entry", () => {
    saveReadinessCache(true, true);
    const c = loadReadinessCache();
    expect(c?.hasModels).toBe(true);
    expect(c?.hasPlugin).toBe(true);
    expect(c?.v).toBe(READINESS_CACHE_VERSION);
  });

  it("discards an entry with no version stamp (pre-guard / old build)", () => {
    localStorage.setItem(
      READINESS_CACHE_KEY,
      JSON.stringify({ hasModels: false, hasPlugin: true, ts: Date.now() }),
    );
    expect(loadReadinessCache()).toBeNull();
  });

  it("discards an entry from an older cache version", () => {
    localStorage.setItem(
      READINESS_CACHE_KEY,
      JSON.stringify({ v: READINESS_CACHE_VERSION - 1, hasModels: false, hasPlugin: true, ts: Date.now() }),
    );
    expect(loadReadinessCache()).toBeNull();
  });

  it("discards an entry past the TTL", () => {
    const twoDaysAgo = Date.now() - 2 * 24 * 60 * 60 * 1000;
    localStorage.setItem(
      READINESS_CACHE_KEY,
      JSON.stringify({ v: READINESS_CACHE_VERSION, hasModels: false, hasPlugin: true, ts: twoDaysAgo }),
    );
    expect(loadReadinessCache()).toBeNull();
  });

  it("keeps a current-version entry within the TTL", () => {
    saveReadinessCache(false, false);
    expect(loadReadinessCache()?.hasModels).toBe(false);
  });

  it("returns null on corrupt JSON", () => {
    localStorage.setItem(READINESS_CACHE_KEY, "{not json");
    expect(loadReadinessCache()).toBeNull();
  });
});
