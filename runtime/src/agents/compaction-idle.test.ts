import { describe, expect, it } from "vitest";
import { IDLE_MINIMUM_CACHE_LIFETIME_MS, resolveIdleApplicability } from "./compaction-idle.js";

const HOUR_MS = 60 * 60_000;
const on = { enabled: true, enabledSource: "default" as const, serverCompaction: false };

describe("resolveIdleApplicability", () => {
  it("applies on a route whose cache lasts at least thirty minutes", () => {
    expect(IDLE_MINIMUM_CACHE_LIFETIME_MS).toBe(30 * 60_000);
    expect(resolveIdleApplicability({ ...on, cacheLifetime: HOUR_MS })).toEqual({ applies: true });
    expect(resolveIdleApplicability({ ...on, cacheLifetime: IDLE_MINIMUM_CACHE_LIFETIME_MS })).toEqual({
      applies: true,
    });
  });

  it("does not apply on a route whose cache is shorter, unknown or absent", () => {
    expect(resolveIdleApplicability({ ...on, cacheLifetime: 5 * 60_000 })).toEqual({
      applies: false,
      reason: "cache_too_short",
    });
    expect(resolveIdleApplicability({ ...on, cacheLifetime: "unknown" })).toEqual({
      applies: false,
      reason: "cache_unknown",
    });
    expect(resolveIdleApplicability({ ...on, cacheLifetime: "none" })).toEqual({
      applies: false,
      reason: "cache_none",
    });
  });

  it("names the kind of chat when the built-in default is what keeps it off, and the setting otherwise", () => {
    expect(
      resolveIdleApplicability({ ...on, enabled: false, enabledSource: "default", cacheLifetime: HOUR_MS }),
    ).toEqual({ applies: false, reason: "chat_kind" });
    for (const enabledSource of ["session", "config"] as const) {
      expect(resolveIdleApplicability({ ...on, enabled: false, enabledSource, cacheLifetime: HOUR_MS })).toEqual({
        applies: false,
        reason: "off",
      });
    }
  });

  it("gives the provider's own compaction first, then the setting, then the cache", () => {
    expect(resolveIdleApplicability({ ...on, serverCompaction: true, enabled: false, cacheLifetime: "none" })).toEqual({
      applies: false,
      reason: "server_compaction",
    });
    expect(
      resolveIdleApplicability({ ...on, enabled: false, enabledSource: "session", cacheLifetime: "none" }),
    ).toEqual({ applies: false, reason: "off" });
  });
});
