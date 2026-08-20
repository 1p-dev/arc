import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __testing,
  clearAllFaults,
  clearFault,
  dispatchFaultHook,
  listFaults,
  MAX_ACTIVE_FAULTS,
  registerFaultAvailabilityProbe,
  setFault,
} from "./injection-store.js";

const T0 = 1_700_000_000_000;

afterEach(() => {
  __testing.resetForTest();
});

function set(overrides: Partial<Parameters<typeof setFault>[0]> = {}) {
  return setFault({
    entity: { kind: "provider", provider: "acme" },
    state: "overloaded",
    reason: "drill",
    ...overrides,
  });
}

describe("setFault input rules", () => {
  it("refuses a fault with no stated reason", () => {
    expect(() => set({ reason: "  " })).toThrow(/reason/i);
  });

  it("refuses a state outside the canonical vocabulary and names what is accepted", () => {
    expect(() => set({ state: "sleepy" })).toThrow(/sleepy/);
    // The accepted list is imported from canon, so this message cannot drift.
    expect(() => set({ state: "sleepy" })).toThrow(/overloaded/);
  });

  it("defaults the TTL to 15 minutes and caps it at 24 hours", () => {
    __testing.setNowForTest(() => T0);
    const short = set();
    expect(short.expiresAt).toBe(T0 + 15 * 60_000);
    clearAllFaults();
    const long = set({ ttlSeconds: 60 * 60 * 48 });
    expect(long.expiresAt).toBe(T0 + 24 * 60 * 60_000);
  });

  it("refuses a non-positive or non-finite TTL, so no fault can be immortal", () => {
    expect(() => set({ ttlSeconds: 0 })).toThrow(/ttl/i);
    expect(() => set({ ttlSeconds: -5 })).toThrow(/ttl/i);
    expect(() => set({ ttlSeconds: Number.POSITIVE_INFINITY })).toThrow(/ttl/i);
  });

  it("replaces and re-arms an existing fault on the same entity rather than stacking", () => {
    __testing.setNowForTest(() => T0);
    const first = set({ ttlSeconds: 60 });
    __testing.setNowForTest(() => T0 + 30_000);
    const second = set({ ttlSeconds: 60, state: "failed" });
    expect(listFaults()).toHaveLength(1);
    expect(second.replaced).toBe(first.id);
    expect(second.expiresAt).toBe(T0 + 30_000 + 60_000);
  });

  it("is bounded, so a runaway caller cannot fill memory", () => {
    for (let i = 0; i < MAX_ACTIVE_FAULTS; i += 1) {
      set({ entity: { kind: "provider", provider: `p${i}` } });
    }
    expect(listFaults()).toHaveLength(MAX_ACTIVE_FAULTS);
    expect(() => set({ entity: { kind: "provider", provider: "one-too-many" } })).toThrow(
      /limit/i,
    );
  });
});

describe("TTL expiry", () => {
  it("expires lazily on read, without depending on a timer", () => {
    __testing.setNowForTest(() => T0);
    set({ ttlSeconds: 60 });
    expect(listFaults()).toHaveLength(1);
    __testing.setNowForTest(() => T0 + 61_000);
    expect(listFaults()).toHaveLength(0);
  });

  it("stops matching dispatches the moment it expires", () => {
    __testing.setNowForTest(() => T0);
    set({ ttlSeconds: 60 });
    expect(dispatchFaultHook({ provider: "acme" })).not.toBeNull();
    __testing.setNowForTest(() => T0 + 61_000);
    expect(dispatchFaultHook({ provider: "acme" })).toBeNull();
  });

  it("reports each expiry once, with the record and its lifetime", () => {
    const onExpired = vi.fn();
    __testing.setNowForTest(() => T0);
    __testing.setExpiryReporterForTest(onExpired);
    const fault = set({ ttlSeconds: 60 });
    __testing.setNowForTest(() => T0 + 61_000);
    listFaults();
    listFaults();
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(onExpired.mock.calls[0][0]).toMatchObject({ id: fault.id, reason: "drill" });
  });
});

describe("dispatchFaultHook (class O)", () => {
  it("declines when nothing is injected, so real dispatch proceeds", () => {
    expect(dispatchFaultHook({ provider: "acme" })).toBeNull();
  });

  it("returns a synthetic error and an assessment carrying injected provenance", () => {
    const fault = set({ state: "overloaded" });
    const hit = dispatchFaultHook({ provider: "acme", modelId: "acme/big" });
    expect(hit).not.toBeNull();
    expect(hit?.assessment.injected).toEqual({ faultId: fault.id });
    expect(hit?.assessment.verdict).toBe("overloaded");
    expect(hit?.error).toBeInstanceOf(Error);
    expect((hit?.error as Error).message).toContain(fault.id);
  });

  it("derives rotation and benching from the canon reason policy, not its own table", () => {
    // overloaded is provider-wide: never rotates to a sibling, never benches.
    set({ state: "overloaded" });
    const overloaded = dispatchFaultHook({ provider: "acme" });
    expect(overloaded?.assessment.shouldRotate).toBe(false);
    expect(overloaded?.assessment.profileFailureReason).toBeNull();
    clearAllFaults();
    // auth is account-specific: rotates, and benches the profile.
    set({ state: "auth" });
    const auth = dispatchFaultHook({ provider: "acme" });
    expect(auth?.assessment.shouldRotate).toBe(true);
    expect(auth?.assessment.profileFailureReason).toBe("auth");
  });

  it("scopes a profile fault to that profile alone", () => {
    set({ entity: { kind: "account", profileId: "acme:work" } });
    expect(dispatchFaultHook({ provider: "acme", profileId: "acme:work" })).not.toBeNull();
    expect(dispatchFaultHook({ provider: "acme", profileId: "acme:home" })).toBeNull();
    expect(dispatchFaultHook({ provider: "acme" })).toBeNull();
  });

  it("scopes a model fault to that model alone", () => {
    set({ entity: { kind: "model", modelId: "acme/big" } });
    expect(dispatchFaultHook({ provider: "acme", modelId: "acme/big" })).not.toBeNull();
    expect(dispatchFaultHook({ provider: "acme", modelId: "acme/small" })).toBeNull();
  });

  it("prefers the most specific fault when several match", () => {
    set({ entity: { kind: "provider", provider: "acme" }, state: "overloaded" });
    set({ entity: { kind: "account", profileId: "acme:work" }, state: "auth" });
    const hit = dispatchFaultHook({ provider: "acme", profileId: "acme:work" });
    expect(hit?.assessment.verdict).toBe("auth");
  });

  it("only answers for class O; a predicate-overlay state never short-circuits dispatch", () => {
    // `unavailable` is class P: it removes the entity from candidacy upstream.
    // Answering it here too would fail the attempt of an entity that should
    // never have been selected, hiding a broken candidate filter.
    set({ state: "unavailable" });
    expect(dispatchFaultHook({ provider: "acme" })).toBeNull();
  });
});

describe("clearing", () => {
  it("clears by id and reports what it cleared", () => {
    const fault = set();
    expect(clearFault({ id: fault.id })).toHaveLength(1);
    expect(listFaults()).toHaveLength(0);
    expect(clearFault({ id: fault.id })).toHaveLength(0);
  });

  it("clears by entity selector", () => {
    set({ entity: { kind: "provider", provider: "acme" } });
    set({ entity: { kind: "provider", provider: "other" } });
    expect(clearFault({ entity: { kind: "provider", provider: "acme" } })).toHaveLength(1);
    expect(listFaults()).toHaveLength(1);
  });
});

describe("the masked signal (W6 consumes this, not the log line)", () => {
  it("reports unknown while no availability probe exists, rather than claiming clear", () => {
    // Claiming "clear" when nobody checked is how a scenario passes vacuously.
    const fault = set();
    expect(fault.maskCheck).toEqual({
      status: "unknown",
      why: "no availability probe installed",
    });
  });

  it("reports masked, with who masked it, when the entity is durably disabled", () => {
    registerFaultAvailabilityProbe(() => ({
      disabled: true,
      by: "operator_disable",
      detail: "until 14:00",
    }));
    const fault = set({ entity: { kind: "account", profileId: "acme:work" } });
    expect(fault.maskCheck).toEqual({
      status: "masked",
      by: "operator_disable",
      detail: "until 14:00",
    });
  });

  it("reports clear when the probe says the entity is live", () => {
    registerFaultAvailabilityProbe(() => ({ disabled: false }));
    expect(set().maskCheck).toEqual({ status: "clear" });
  });

  it("still records a masked fault, so it applies if the disable is lifted in time", () => {
    registerFaultAvailabilityProbe(() => ({ disabled: true, by: "operator_disable" }));
    set();
    expect(listFaults()).toHaveLength(1);
    expect(dispatchFaultHook({ provider: "acme" })).not.toBeNull();
  });
});

describe("the durability rail", () => {
  it("keeps every fault in memory only, so a restart is a full reset", () => {
    set();
    set({ entity: { kind: "account", profileId: "acme:work" } });
    expect(listFaults()).toHaveLength(2);
    // A restart is modelled by a fresh module state: nothing is read back from
    // disk, because nothing was ever written there.
    __testing.simulateRestartForTest();
    expect(listFaults()).toHaveLength(0);
  });
});
