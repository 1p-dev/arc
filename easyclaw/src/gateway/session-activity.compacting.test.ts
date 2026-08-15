import { describe, expect, it, beforeEach } from "vitest";
import {
  compactingSessionCountForTest,
  isSessionCompacting,
  markSessionCompacting,
  resetCompactingSessionsForTest,
  resolveSessionActivity,
} from "./session-activity.js";

const KEY = "agent:main:aa:compacting-fixture";

beforeEach(() => {
  resetCompactingSessionsForTest();
});

describe("in-flight compaction registry", () => {
  it("reports a marked session and clears on unmark", () => {
    expect(isSessionCompacting(KEY)).toBe(false);
    markSessionCompacting(KEY, true);
    expect(isSessionCompacting(KEY)).toBe(true);
    markSessionCompacting(KEY, false);
    expect(isSessionCompacting(KEY)).toBe(false);
  });

  it("expires an entry older than the compaction safety timeout", () => {
    // The second, independent guarantee. If a clear were ever skipped, the
    // indicator must self-heal rather than pin "compacting" on an idle
    // session forever -- no compaction outlives the safety timeout.
    const started = 1_000_000;
    markSessionCompacting(KEY, true, started);
    expect(isSessionCompacting(KEY, started + 899_000)).toBe(true);
    expect(isSessionCompacting(KEY, started + 901_000)).toBe(false);
    // The expiry is a real eviction, not a read-time filter.
    expect(isSessionCompacting(KEY, started)).toBe(false);
  });

  it("ignores an absent session key rather than throwing", () => {
    expect(() => markSessionCompacting(undefined, true)).not.toThrow();
    expect(() => markSessionCompacting("   ", true)).not.toThrow();
    expect(isSessionCompacting("   ")).toBe(false);
  });

  it("surfaces the flag on resolved activity, whatever the state", () => {
    markSessionCompacting(KEY, true);
    const idle = resolveSessionActivity({ sessionKey: KEY });
    expect(idle.state).toBe("idle");
    expect(idle.compacting).toBe(true);

    const running = resolveSessionActivity({ sessionKey: KEY, activeRunId: "run-1" });
    expect(running.state).toBe("running");
    expect(running.compacting).toBe(true);
  });

  it("reports compacting false for an untouched session", () => {
    expect(resolveSessionActivity({ sessionKey: "agent:main:aa:other" }).compacting).toBe(false);
  });

  it("lets an explicit parameter override the registry", () => {
    expect(resolveSessionActivity({ sessionKey: KEY, compacting: true }).compacting).toBe(true);
    markSessionCompacting(KEY, true);
    expect(resolveSessionActivity({ sessionKey: KEY, compacting: false }).compacting).toBe(false);
  });
});

describe("registry growth is bounded", () => {
  it("reclaims leaked entries on the next compaction start", () => {
    // The failure mode a lazy TTL alone cannot fix: a mark whose clear was
    // skipped AND whose key is never read again would sit in the map forever,
    // because lazy expiry only runs on a read of that same key.
    const started = 2_000_000;
    for (let index = 0; index < 500; index += 1) {
      markSessionCompacting(`agent:main:aa:leaked-${index}`, true, started);
    }
    expect(compactingSessionCountForTest()).toBe(500);

    // A later compaction start sweeps everything past the safety timeout.
    markSessionCompacting("agent:main:aa:fresh", true, started + 901_000);
    expect(compactingSessionCountForTest()).toBe(1);
    expect(isSessionCompacting("agent:main:aa:fresh", started + 901_000)).toBe(true);
  });

  it("holds one entry per concurrent compaction, not per compaction ever run", () => {
    for (let index = 0; index < 50; index += 1) {
      const key = `agent:main:aa:sequential-${index}`;
      markSessionCompacting(key, true);
      markSessionCompacting(key, false);
    }
    expect(compactingSessionCountForTest()).toBe(0);
  });
});
