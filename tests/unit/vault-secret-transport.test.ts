/**
 * Characterisation of the temporary secret transport: the in-memory,
 * TTL-bounded token store behind `POST /__jobs__/vault/store`.
 *
 * Written against `plugin/src/vault.ts` before the move (plugin-migration
 * chunk 23) and run unchanged against `easyclaw/src/vault/secret-transport.ts`
 * after; only the import and the owner-map cases changed. What is pinned
 * is the logic the HTTP handler and the setup flows rely on: the token shape,
 * that a token resolves repeatedly until it expires or is invalidated, that a
 * one-time consume deletes even when the entry has expired, that the sweep runs
 * every thirty seconds and stops when the store is empty (it never keeps the
 * process alive), that the size count excludes expired entries, and the TTL
 * rule that gives owner agents a working-session lifetime and everyone else an
 * hour.
 *
 * The owner-map branch of `ttlForAgent` could be pinned only once the module
 * was gateway code: in the plugin it was a lazy `require()` of the agents seam,
 * which under vitest's ESM graph had no `require` to call and always took the
 * fail-open path. The gateway module imports the owner map statically, so both
 * halves are pinned now: an owner gets the day, and a map that throws fails
 * open to the hour.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ownership = vi.hoisted(() => ({
  getAllAgentOwners: vi.fn<() => Record<string, string>>(() => ({})),
}));

vi.mock("../../easyclaw/src/agents/sandbox/ownership.js", () => ({
  getAllAgentOwners: ownership.getAllAgentOwners,
}));

import {
  ttlForAgent,
  vaultClear,
  vaultConsumeOnce,
  vaultInvalidate,
  vaultResolve,
  vaultSize,
  vaultStore,
} from "../../easyclaw/src/vault/secret-transport.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SWEEP_MS = 30 * 1000;

describe("vault secret transport", () => {
  // `vaultClear()` empties the store but leaves the sweep timer running, and
  // `ensureSweep` starts a new one only when none is held -- so a timer left by
  // an earlier case would make a later case's `setInterval` spy see nothing.
  // Invalidating on an empty store is the public path that stops the sweep.
  function resetTransport() {
    vaultClear();
    vaultInvalidate("vault:reset-sentinel");
  }

  beforeEach(() => {
    vi.useFakeTimers();
    resetTransport();
    ownership.getAllAgentOwners.mockClear();
  });

  afterEach(() => {
    resetTransport();
    vi.useRealTimers();
  });

  it("stores a value behind a vault: token and resolves it repeatedly", () => {
    const token = vaultStore("plain-value"); // secret-scan-ok: test fixture
    expect(token).toMatch(/^vault:[0-9a-f-]{36}$/);
    expect(vaultResolve(token)).toBe("plain-value");
    expect(vaultResolve(token)).toBe("plain-value");
    expect(vaultSize()).toBe(1);
  });

  it("mints a distinct token per store, even for the same value", () => {
    const a = vaultStore("same");
    const b = vaultStore("same");
    expect(a).not.toBe(b);
    expect(vaultSize()).toBe(2);
  });

  it("answers null for an unknown token and false for invalidating one", () => {
    expect(vaultResolve("vault:00000000-0000-4000-8000-000000000000")).toBeNull();
    expect(vaultInvalidate("vault:00000000-0000-4000-8000-000000000000")).toBe(false);
    expect(vaultConsumeOnce("vault:00000000-0000-4000-8000-000000000000")).toBeNull();
  });

  it("expires a token after its TTL and drops it on the resolve that finds it expired", () => {
    const token = vaultStore("short-lived", 1_000);
    vi.advanceTimersByTime(999);
    expect(vaultResolve(token)).toBe("short-lived");
    vi.advanceTimersByTime(1);
    expect(vaultSize()).toBe(0);
    expect(vaultResolve(token)).toBeNull();
    // Control: the entry is gone, not merely hidden -- a later resolve within
    // no TTL at all still finds nothing.
    expect(vaultResolve(token)).toBeNull();
  });

  it("defaults the TTL to one hour", () => {
    const token = vaultStore("hour");
    vi.advanceTimersByTime(HOUR_MS - 1);
    expect(vaultResolve(token)).toBe("hour");
    vi.advanceTimersByTime(1);
    expect(vaultResolve(token)).toBeNull();
  });

  it("invalidates explicitly, without returning the value", () => {
    const token = vaultStore("to-invalidate");
    expect(vaultInvalidate(token)).toBe(true);
    expect(vaultResolve(token)).toBeNull();
    // Second invalidation of the same token reports nothing removed.
    expect(vaultInvalidate(token)).toBe(false);
  });

  it("consumes once: the value is returned exactly once and the token is gone", () => {
    const token = vaultStore("single-use");
    expect(vaultConsumeOnce(token)).toBe("single-use");
    expect(vaultConsumeOnce(token)).toBeNull();
    expect(vaultResolve(token)).toBeNull();
  });

  it("consuming an expired token deletes it and answers null", () => {
    const token = vaultStore("stale", 10);
    vi.advanceTimersByTime(10);
    expect(vaultConsumeOnce(token)).toBeNull();
    // Control: nothing remains that a resolve could find either.
    expect(vaultResolve(token)).toBeNull();
    expect(vaultSize()).toBe(0);
  });

  it("counts only unexpired entries", () => {
    vaultStore("long", HOUR_MS);
    vaultStore("short", 100);
    expect(vaultSize()).toBe(2);
    vi.advanceTimersByTime(100);
    // Expired but not yet swept: the count already excludes it.
    expect(vaultSize()).toBe(1);
  });

  it("sweeps expired entries every thirty seconds and stops the timer when the store empties", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    try {
      const token = vaultStore("swept", 45_000);
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      expect(setIntervalSpy.mock.calls[0]?.[1]).toBe(SWEEP_MS);
      // A second store while the sweep runs does not start a second timer.
      vaultStore("also-swept", 45_000);
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(SWEEP_MS);
      // Both still live at the first sweep (30 s of a 45 s TTL): nothing
      // swept, timer still running.
      expect(vaultSize()).toBe(2);
      expect(clearIntervalSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(SWEEP_MS);
      // At the second sweep (60 s) both expired at 45 s and the sweep removed
      // them; the store is empty, so the sweep stops itself. The clearInterval
      // is the evidence the SWEEP deleted them: it fires only on a store the
      // sweep itself emptied, and vaultSize would read 0 for expired entries
      // whether or not anything had swept.
      expect(vaultSize()).toBe(0);
      expect(vaultResolve(token)).toBeNull();
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);

      // A new store after the stop starts the sweep again.
      vaultStore("again", 45_000);
      expect(setIntervalSpy).toHaveBeenCalledTimes(2);
    } finally {
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    }
  });

  it("stops the sweep when an explicit invalidation empties the store", () => {
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    try {
      const token = vaultStore("only-one");
      expect(vaultInvalidate(token)).toBe(true);
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
      // Control: invalidating one of two does not stop it.
      const a = vaultStore("a");
      vaultStore("b");
      clearIntervalSpy.mockClear();
      expect(vaultInvalidate(a)).toBe(true);
      expect(clearIntervalSpy).not.toHaveBeenCalled();
    } finally {
      clearIntervalSpy.mockRestore();
    }
  });

  it("never keeps the process alive: the sweep timer is unref'd", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    try {
      vaultStore("unref");
      const timer = setIntervalSpy.mock.results[0]?.value as { hasRef?: () => boolean } | undefined;
      expect(timer).toBeDefined();
      expect(typeof timer?.hasRef).toBe("function");
      expect(timer?.hasRef?.()).toBe(false);
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it("gives the main agent a day, and everyone it cannot classify an hour", () => {
    expect(ttlForAgent("main")).toBe(DAY_MS);
    expect(ttlForAgent(null)).toBe(HOUR_MS);
    expect(ttlForAgent(undefined)).toBe(HOUR_MS);
    expect(ttlForAgent("")).toBe(HOUR_MS);
    // A non-owner, non-main agent: the one-hour defence-in-depth boundary.
    expect(ttlForAgent("sandboxed-worker")).toBe(HOUR_MS);
  });

  it("gives an agent recorded as another agent's owner the day", () => {
    ownership.getAllAgentOwners.mockReturnValueOnce({ "sandboxed-worker": "ops-lead" });
    expect(ttlForAgent("ops-lead")).toBe(DAY_MS);
    // Control: the OWNED agent is not an owner, and the map was consulted.
    ownership.getAllAgentOwners.mockReturnValueOnce({ "sandboxed-worker": "ops-lead" });
    expect(ttlForAgent("sandboxed-worker")).toBe(HOUR_MS);
    expect(ownership.getAllAgentOwners).toHaveBeenCalledTimes(2);
  });

  it("fails open to the hour when the owner map cannot be read", () => {
    ownership.getAllAgentOwners.mockImplementationOnce(() => {
      throw new Error("plugin-state.json unreadable");
    });
    expect(ttlForAgent("ops-lead")).toBe(HOUR_MS);
  });
});
