import { describe, expect, it, beforeEach } from "vitest";
import { LONGEST_REQUESTED_COMPACTION_MS } from "../agents/compaction-deadlines.js";
import {
  COMPACTING_ENTRY_MAX_AGE_MS,
  compactingSessionCountForTest,
  isSessionCompacting,
  markSessionCompacting,
  readCompactingEpisodeId,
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
    expect(isSessionCompacting(KEY, started + COMPACTING_ENTRY_MAX_AGE_MS - 1_000)).toBe(true);
    expect(isSessionCompacting(KEY, started + COMPACTING_ENTRY_MAX_AGE_MS + 1_000)).toBe(false);
    // The expiry is a real eviction, not a read-time filter.
    expect(isSessionCompacting(KEY, started)).toBe(false);
  });

  it("outlives the longest requested compaction: the run that only compacts, then the separate compactor", () => {
    const started = 1_000_000;
    markSessionCompacting(KEY, true, started, "cmp-a");
    expect(isSessionCompacting(KEY, started + LONGEST_REQUESTED_COMPACTION_MS)).toBe(true);
  });

  it("ends only the episode a release names, so a request that outlived its entry leaves the next one", () => {
    const started = 1_000_000;
    markSessionCompacting(KEY, true, started, "cmp-a");
    // Episode A's entry expires while A still runs, and a second request takes the session.
    const later = started + COMPACTING_ENTRY_MAX_AGE_MS + 1_000;
    expect(isSessionCompacting(KEY, later)).toBe(false);
    markSessionCompacting(KEY, true, later, "cmp-b");

    markSessionCompacting(KEY, false, later, "cmp-a");
    expect(readCompactingEpisodeId(KEY, later)).toBe("cmp-b");

    markSessionCompacting(KEY, false, later, "cmp-b");
    expect(isSessionCompacting(KEY, later)).toBe(false);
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

  it("names the episode in flight beside the flag, whatever the state, so a page opened mid-compaction can name its card", () => {
    markSessionCompacting(KEY, true, Date.now(), "run-1:cache-call-abc");
    for (const activity of [
      resolveSessionActivity({ sessionKey: KEY }),
      resolveSessionActivity({ sessionKey: KEY, activeRunId: "run-1" }),
      resolveSessionActivity({ sessionKey: KEY, queuedRunPending: true }),
      resolveSessionActivity({ sessionKey: KEY, status: "done" }),
    ]) {
      expect(activity).toMatchObject({ compacting: true, compactionEpisodeId: "run-1:cache-call-abc" });
    }

    markSessionCompacting(KEY, false, Date.now(), "run-1:cache-call-abc");
    expect(resolveSessionActivity({ sessionKey: KEY })).not.toHaveProperty("compactionEpisodeId");
    // An episode marked without an id is compacting with nothing to name.
    markSessionCompacting(KEY, true);
    expect(resolveSessionActivity({ sessionKey: KEY })).not.toHaveProperty("compactionEpisodeId");
    expect(resolveSessionActivity({ sessionKey: KEY, compacting: false })).not.toHaveProperty("compactionEpisodeId");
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
    markSessionCompacting("agent:main:aa:fresh", true, started + COMPACTING_ENTRY_MAX_AGE_MS + 1_000);
    expect(compactingSessionCountForTest()).toBe(1);
    expect(isSessionCompacting("agent:main:aa:fresh", started + COMPACTING_ENTRY_MAX_AGE_MS + 1_000)).toBe(true);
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
