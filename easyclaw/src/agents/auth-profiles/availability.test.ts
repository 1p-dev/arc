import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "./types.js";
import { resolveProviderCapacity } from "./availability.js";

const NOW = 1_700_000_000_000;

function makeStore(
  profiles: Record<string, { provider: string; cooledUntil?: number; disabledUntil?: number }>,
): AuthProfileStore {
  const store: AuthProfileStore = { version: 1, profiles: {}, usageStats: {} };
  for (const [profileId, spec] of Object.entries(profiles)) {
    store.profiles[profileId] = { type: "api_key", provider: spec.provider, key: "k" };
    if (spec.cooledUntil !== undefined || spec.disabledUntil !== undefined) {
      store.usageStats![profileId] = {
        ...(spec.cooledUntil !== undefined ? { usageCooldownUntil: spec.cooledUntil } : {}),
        ...(spec.disabledUntil !== undefined ? { disabledUntil: spec.disabledUntil } : {}),
      };
    }
  }
  return store;
}

describe("resolveProviderCapacity", () => {
  it("reports available while one account is still usable", () => {
    const store = makeStore({
      "anthropic:default": { provider: "anthropic", cooledUntil: NOW + 60_000 },
      "openai:default": { provider: "openai" },
    });

    expect(resolveProviderCapacity({ store, now: NOW })).toEqual({ status: "available" });
  });

  it("reports exhausted with the soonest reset when every account is cooled", () => {
    const store = makeStore({
      "anthropic:default": { provider: "anthropic", cooledUntil: NOW + 600_000 },
      "openai:default": { provider: "openai", cooledUntil: NOW + 120_000 },
    });

    expect(resolveProviderCapacity({ store, now: NOW })).toEqual({
      status: "exhausted",
      retryAt: NOW + 120_000,
    });
  });

  it("treats an expired window as capacity, not as a wait", () => {
    const store = makeStore({
      "anthropic:default": { provider: "anthropic", cooledUntil: NOW - 1 },
    });

    expect(resolveProviderCapacity({ store, now: NOW })).toEqual({ status: "available" });
  });

  // A profile carrying both windows is unusable until the LATER of the two, and
  // that is the figure a caller must wait on -- taking the earlier one wakes it
  // into an account that is still benched.
  it("uses a profile's later window when it carries both", () => {
    const store = makeStore({
      "anthropic:default": {
        provider: "anthropic",
        cooledUntil: NOW + 60_000,
        disabledUntil: NOW + 900_000,
      },
    });

    expect(resolveProviderCapacity({ store, now: NOW })).toEqual({
      status: "exhausted",
      retryAt: NOW + 900_000,
    });
  });

  it("reports available for an empty store rather than an infinite wait", () => {
    expect(resolveProviderCapacity({ store: makeStore({}), now: NOW })).toEqual({
      status: "available",
    });
  });
});
