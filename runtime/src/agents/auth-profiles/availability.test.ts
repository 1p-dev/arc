import { describe, expect, it } from "vitest";
import { resolveChainCapacity, resolveProviderCapacity } from "./availability.js";
import type { AuthProfileStore } from "./types.js";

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

// #505. The chain-scoped question the resume gate asks after a capacity
// failure. Scoped to the chain the turn would walk, answered by canon.
describe("resolveChainCapacity", () => {
  const CHAIN = ["anthropic/claude-opus-5", "anthropic/claude-sonnet-5"];

  it("reports exhausted for the incident shape the instance-wide question lets through", () => {
    // Every Anthropic account cooled, one Groq account free. Instance-wide says
    // available -- that is the reported loop. The chain says otherwise.
    const store = makeStore({
      "anthropic:a": { provider: "anthropic", cooledUntil: NOW + 15 * 60_000 },
      "anthropic:b": { provider: "anthropic", cooledUntil: NOW + 40 * 60_000 },
      "groq:default": { provider: "groq" },
    });

    expect(resolveProviderCapacity({ store, now: NOW })).toEqual({ status: "available" });
    expect(resolveChainCapacity({ store, chain: CHAIN, now: NOW })).toEqual({
      status: "exhausted",
      retryAt: NOW + 15 * 60_000,
      chain: CHAIN,
    });
  });

  it("reports available when any account on any model in the chain is usable", () => {
    const store = makeStore({
      "anthropic:a": { provider: "anthropic", cooledUntil: NOW + 15 * 60_000 },
      "anthropic:b": { provider: "anthropic" },
    });

    expect(resolveChainCapacity({ store, chain: CHAIN, now: NOW })).toEqual({ status: "available" });
  });

  it("an operator-disabled chain is exhausted with no window", () => {
    // An operator disable carries no cooldown window, so there is no `until`
    // anywhere and retryAt is null -- which the gate must read as "escalate",
    // never as "wait". (Not a canon-versus-legacy distinction: the legacy
    // predicate has been a canon wrapper since 007dab4a3 and answers the same.)
    const store = makeStore({
      "anthropic:a": { provider: "anthropic" },
    });
    store.operatorDisabled = { "anthropic:a": { setAt: NOW - 1_000 } };

    expect(resolveChainCapacity({ store, chain: CHAIN, now: NOW })).toEqual({
      status: "exhausted",
      retryAt: null,
      chain: CHAIN,
    });
  });

  it("reports available for a chain whose providers have no profiles at all", () => {
    // Absence of evidence is not a cooldown, same as the instance-wide rule.
    const store = makeStore({ "groq:default": { provider: "groq" } });

    expect(resolveChainCapacity({ store, chain: CHAIN, now: NOW })).toEqual({ status: "available" });
  });

  it("ignores a window that has already passed when choosing retryAt", () => {
    const store = makeStore({
      "anthropic:a": { provider: "anthropic", cooledUntil: NOW - 1 },
      "anthropic:b": { provider: "anthropic", cooledUntil: NOW + 5 * 60_000 },
    });
    // The first account's window has lapsed, so canon calls it available and
    // the chain is not exhausted at all. This pins that a stale window is not
    // read as a reason to hold.
    expect(resolveChainCapacity({ store, chain: CHAIN, now: NOW })).toEqual({ status: "available" });
  });
});
