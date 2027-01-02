import { describe, expect, it } from "vitest";
import { MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY } from "../memory-spaces/provider.js";
import {
  ENGRAM_PERIODIC_CLEANUP_MIN_INTERVAL_MS,
  evaluateAutomaticEngramCandidate,
  isPeriodicEngramCleanupDue,
  verifiedEngramProgress,
  withRequiredInitialCleanup,
} from "./policy.js";
import {
  ENGRAM_DEFAULT_THRESHOLD_MINUTES,
  ENGRAM_TIMER_MIN_INBOX_FILES,
  ENGRAM_TIMER_STALE_MINUTES,
  type EngramMemorySettings,
  type EngramPendingWork,
} from "./types.js";

const NOW = Date.parse("2026-07-21T12:00:00.000Z");

function memory(overrides: Partial<EngramMemorySettings> = {}): EngramMemorySettings {
  return {
    slug: "legal-memory",
    title: "Legal",
    sleepEnabled: true,
    thresholdFiles: 10,
    thresholdMinutes: 60,
    discoveredAt: "2026-07-01T00:00:00.000Z",
    lastSleepAt: "2026-07-21T10:00:00.000Z",
    lastStartedAt: null,
    faultAt: null,
    faultReason: null,
    faultScope: null,
    faultPermanence: null,
    faultCategory: null,
    faultCode: null,
    cooldownUntil: null,
    parkSignature: null,
    parkedAt: null,
    consecutiveParks: 0,
    successfulRunsSinceCleanup: 0,
    lastCleanupAttemptAt: null,
    lastCleanupCompletedAt: null,
    initialCleanupPending: false,
    baselineMaintenanceVersion: 0,
    baselineCheckedVersion: 0,
    baselineMemoryId: null,
    baselineBindingVersion: null,
    baselineRootFingerprint: null,
    baselineCheckedAt: null,
    baselineNextCheckAt: null,
    baselineStatus: null,
    baselineCode: null,
    baselineReason: null,
    heldBackNotes: [],
    sleepDisabledByFault: false,
    migratedAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-21T10:00:00.000Z",
    ...overrides,
  };
}

function pending(overrides: Partial<EngramPendingWork> = {}): EngramPendingWork {
  return {
    hasWork: true,
    inboxFiles: 1,
    pendingKeys: ["inbox:one.md"],
    hasZoneWork: false,
    ...overrides,
  };
}

describe("Engram scheduling policy", () => {
  it("uses file, time and zone pressure in deterministic priority order", () => {
    expect(
      evaluateAutomaticEngramCandidate({
        memory: memory(),
        pending: pending({ inboxFiles: 10 }),
        now: NOW,
        minStartIntervalMinutes: 60,
      }),
    ).toMatchObject({ reason: "files", priority: 30 });
    expect(
      evaluateAutomaticEngramCandidate({
        memory: memory(),
        pending: pending({ inboxFiles: 5 }),
        now: NOW,
        minStartIntervalMinutes: 60,
      }),
    ).toMatchObject({ reason: "minutes", priority: 20 });
    expect(
      evaluateAutomaticEngramCandidate({
        memory: memory({ lastSleepAt: "2026-07-21T11:30:00.000Z" }),
        pending: pending({ inboxFiles: 0, hasZoneWork: true }),
        now: NOW,
        minStartIntervalMinutes: 60,
      }),
    ).toMatchObject({ reason: "zone", priority: 10 });
  });

  describe("timer path", () => {
    const HOUR_MS = 60 * 60_000;
    const DAY_MS = 24 * HOUR_MS;
    const staleMinutes = ENGRAM_DEFAULT_THRESHOLD_MINUTES;
    const slept = (agoMs: number) => new Date(NOW - agoMs).toISOString();
    const filesPending = (inboxFiles: number) =>
      pending({
        inboxFiles,
        pendingKeys: Array.from({ length: inboxFiles }, (_, i) => `inbox:${i}.md`),
      });
    const evaluate = (m: EngramMemorySettings, p: EngramPendingWork) =>
      evaluateAutomaticEngramCandidate({ memory: m, pending: p, now: NOW, minStartIntervalMinutes: 60 });
    // The default file threshold (15) with the default 48h timer.
    const defaults = (agoMs: number) =>
      memory({ thresholdFiles: 15, thresholdMinutes: staleMinutes, lastSleepAt: slept(agoMs) });

    it("pins the floor and the stale age", () => {
      expect(ENGRAM_TIMER_MIN_INBOX_FILES).toBe(5);
      expect(ENGRAM_TIMER_STALE_MINUTES).toBe(7 * 24 * 60);
    });

    it("does not wake at 48 hours for 3 inbox files", () => {
      expect(evaluate(defaults(48 * HOUR_MS), filesPending(3))).toBeNull();
    });

    it("wakes at 48 hours for 5 inbox files, with the reason minutes", () => {
      expect(evaluate(defaults(48 * HOUR_MS), filesPending(5))).toMatchObject({
        reason: "minutes",
        priority: 20,
      });
    });

    it("does not wake before the timer has passed, whatever the file count", () => {
      expect(evaluate(defaults(48 * HOUR_MS - 60_000), filesPending(14))).toBeNull();
    });

    it("wakes at 7 days for a single inbox file, with the reason minutes", () => {
      expect(evaluate(defaults(7 * DAY_MS), filesPending(1))).toMatchObject({
        reason: "minutes",
        priority: 20,
      });
      expect(evaluate(defaults(7 * DAY_MS - 60_000), filesPending(1))).toBeNull();
    });

    it("keeps a space with a low file threshold working at 48 hours", () => {
      const lowThreshold = (agoMs: number) =>
        memory({ thresholdFiles: 3, thresholdMinutes: staleMinutes, lastSleepAt: slept(agoMs) });
      expect(evaluate(lowThreshold(48 * HOUR_MS), filesPending(3))).toMatchObject({ reason: "files" });
      // Below its own threshold the floor is min(5, 3) = 3, so 2 files still wait.
      expect(evaluate(lowThreshold(48 * HOUR_MS), filesPending(2))).toBeNull();
      // A file threshold of 1 keeps the old one-file timer behaviour.
      expect(
        evaluate(memory({ thresholdFiles: 1, thresholdMinutes: 60, lastSleepAt: slept(2 * HOUR_MS) }), filesPending(1)),
      ).toMatchObject({ reason: "files" });
    });

    it("waits for the stale age when the space's own timer is longer than 7 days", () => {
      const slow = (agoMs: number) =>
        memory({ thresholdFiles: 15, thresholdMinutes: 10 * 24 * 60, lastSleepAt: slept(agoMs) });
      expect(evaluate(slow(8 * DAY_MS), filesPending(1))).toBeNull();
      expect(evaluate(slow(10 * DAY_MS), filesPending(1))).toMatchObject({ reason: "minutes" });
      expect(evaluate(slow(10 * DAY_MS), filesPending(5))).toMatchObject({ reason: "minutes" });
    });

    it("still reports files above the file threshold, and zone and cleanup work, below the floor", () => {
      expect(evaluate(defaults(HOUR_MS), filesPending(15))).toMatchObject({ reason: "files", priority: 30 });
      expect(evaluate(defaults(HOUR_MS), pending({ inboxFiles: 0, hasZoneWork: true }))).toMatchObject({
        reason: "zone",
        priority: 10,
      });
      expect(
        evaluate(
          defaults(HOUR_MS),
          pending({
            inboxFiles: 1,
            pendingKeys: ["inbox:one.md", MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY],
          }),
        ),
      ).toMatchObject({ reason: "zone", priority: 10 });
    });

    it("keeps the one-hour start floor on a timer start", () => {
      const candidate = evaluate({ ...defaults(48 * HOUR_MS), lastStartedAt: slept(30 * 60_000) }, filesPending(5));
      expect(candidate).toMatchObject({ reason: "minutes", notBeforeAt: NOW + 30 * 60_000 });
    });
  });

  it("skips a Memory Space in its own cooldown until the cooldown lapses (#710)", () => {
    const parked = memory({ cooldownUntil: NOW + 60_000 });
    expect(
      evaluateAutomaticEngramCandidate({
        memory: parked,
        pending: pending({ inboxFiles: 10 }),
        now: NOW,
        minStartIntervalMinutes: 60,
      }),
    ).toBeNull();
    // Control: the same space with the same work is due once the cooldown has
    // passed, so the null above is the cooldown and not the fixture.
    expect(
      evaluateAutomaticEngramCandidate({
        memory: parked,
        pending: pending({ inboxFiles: 10 }),
        now: NOW + 60_000,
        minStartIntervalMinutes: 60,
      }),
    ).toMatchObject({ reason: "files" });
  });

  it("never schedules a start less than one hour after the previous start", () => {
    const candidate = evaluateAutomaticEngramCandidate({
      memory: memory({
        lastStartedAt: "2026-07-21T11:30:00.000Z",
        thresholdFiles: 1,
      }),
      pending: pending(),
      now: NOW,
      minStartIntervalMinutes: 0,
    });
    expect(candidate?.notBeforeAt).toBe(Date.parse("2026-07-21T12:30:00.000Z"));
  });

  it("does not wake for disabled or empty Memory Spaces", () => {
    expect(
      evaluateAutomaticEngramCandidate({
        memory: memory({ sleepEnabled: false }),
        pending: pending(),
        now: NOW,
        minStartIntervalMinutes: 60,
      }),
    ).toBeNull();
    expect(
      evaluateAutomaticEngramCandidate({
        memory: memory(),
        pending: pending({ hasWork: false, inboxFiles: 0, pendingKeys: [] }),
        now: NOW,
        minStartIntervalMinutes: 60,
      }),
    ).toBeNull();
  });

  it("schedules an otherwise empty first-sleep cleanup through the normal one-hour gate", () => {
    const candidate = evaluateAutomaticEngramCandidate({
      memory: memory({
        initialCleanupPending: true,
        lastStartedAt: "2026-07-21T11:30:00.000Z",
      }),
      pending: pending({
        hasWork: false,
        inboxFiles: 0,
        pendingKeys: [],
        hasZoneWork: false,
      }),
      now: NOW,
      minStartIntervalMinutes: 5,
    });

    expect(candidate).toMatchObject({
      reason: "zone",
      priority: 10,
      notBeforeAt: Date.parse("2026-07-21T12:30:00.000Z"),
    });
  });

  it("defers automatic initial cleanup for a never-slept empty Space until real work arrives", () => {
    const freshSpace = memory({
      lastSleepAt: null,
      initialCleanupPending: true,
      thresholdFiles: 15,
      thresholdMinutes: ENGRAM_DEFAULT_THRESHOLD_MINUTES,
      discoveredAt: new Date(NOW - 5 * 60_000).toISOString(),
    });
    const emptyCleanup = pending({
      hasWork: true,
      inboxFiles: 0,
      pendingKeys: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY],
      hasZoneWork: false,
      cleanupHasContent: false,
    });

    expect(
      evaluateAutomaticEngramCandidate({
        memory: freshSpace,
        pending: emptyCleanup,
        now: NOW,
        minStartIntervalMinutes: 60,
      }),
    ).toBeNull();

    // Any inbox note on a new Space counts as content and queues initial cleanup at once.
    expect(
      evaluateAutomaticEngramCandidate({
        memory: freshSpace,
        pending: pending({
          hasWork: true,
          inboxFiles: 1,
          pendingKeys: ["inbox:note.md", MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY],
          hasZoneWork: false,
          cleanupHasContent: false,
        }),
        now: NOW,
        minStartIntervalMinutes: 60,
      }),
    ).toMatchObject({ reason: "zone", priority: 10 });

    // A new Space over a folder with content outside inbox still queues immediately.
    expect(
      evaluateAutomaticEngramCandidate({
        memory: freshSpace,
        pending: { ...emptyCleanup, cleanupHasContent: true },
        now: NOW,
        minStartIntervalMinutes: 60,
      }),
    ).toMatchObject({ reason: "zone", priority: 10 });

    // A Space that has slept before keeps existing cleanup behavior even when empty.
    expect(
      evaluateAutomaticEngramCandidate({
        memory: memory({ initialCleanupPending: true }),
        pending: emptyCleanup,
        now: NOW,
        minStartIntervalMinutes: 60,
      }),
    ).toMatchObject({ reason: "zone", priority: 10 });

    // Once inbox hits threshold, the first real sleep queues and retains initial cleanup.
    expect(
      evaluateAutomaticEngramCandidate({
        memory: freshSpace,
        pending: pending({
          hasWork: true,
          inboxFiles: 15,
          pendingKeys: [
            ...Array.from({ length: 15 }, (_, index) => `inbox:${index}.md`),
            MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY,
          ],
          hasZoneWork: false,
          cleanupHasContent: false,
        }),
        now: NOW,
        minStartIntervalMinutes: 60,
      }),
    ).toMatchObject({ reason: "files", priority: 30 });
  });

  it("unions durable state with the compatible WRITE.md cleanup marker", () => {
    const raw = pending({
      hasWork: true,
      inboxFiles: 0,
      pendingKeys: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY],
      hasZoneWork: false,
    });

    expect(withRequiredInitialCleanup(memory(), raw)).toBe(raw);
    expect(
      withRequiredInitialCleanup(memory({ initialCleanupPending: true }), {
        ...raw,
        hasWork: false,
        pendingKeys: [],
      }),
    ).toEqual({
      hasWork: true,
      inboxFiles: 0,
      pendingKeys: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY],
      hasZoneWork: false,
    });
  });

  it("requires a real reduction in the work the run was admitted for", () => {
    expect(verifiedEngramProgress(["a", "b"], ["b"])).toBe(true);
    expect(verifiedEngramProgress(["a"], ["a"])).toBe(false);
    expect(verifiedEngramProgress([], [])).toBe(false);
    // A run that clears nothing at all still fails, however much arrives.
    expect(verifiedEngramProgress(["a", "b"], ["a", "b", "arrived"])).toBe(false);
  });

  // old tracker #644. These two used to expect `false`, and that expectation
  // was the bug: both describe a run that cleared its admitted work while a new
  // inbox item arrived beside it. Keys that were never admitted say nothing
  // about this run.
  it("ignores inbox items that arrived while the run was working", () => {
    // mai `dc27ddd6`, reduced: six admitted, all cleared, one new key arrives.
    expect(verifiedEngramProgress(["a", "b", "c", "d", "e", "f"], ["arrived"])).toBe(true);
    // mai `3b6adcf5`: one admitted, cleared, one arrival. The old count clause
    // faulted this because the only passing value of `after` was zero.
    expect(verifiedEngramProgress(["only"], ["arrived"])).toBe(true);
    // Partial progress against the admitted set still counts, arrival or not.
    expect(verifiedEngramProgress(["a", "b"], ["b", "arrived"])).toBe(true);
  });

  it("attaches periodic cleanup to the fifteenth run after a fourteen-day gap", () => {
    expect(
      isPeriodicEngramCleanupDue({
        successfulRunsSinceCleanup: 13,
        lastCleanupAttemptAt: null,
        now: NOW,
      }),
    ).toBe(false);
    expect(
      isPeriodicEngramCleanupDue({
        successfulRunsSinceCleanup: 14,
        lastCleanupAttemptAt: null,
        now: NOW,
      }),
    ).toBe(true);
    expect(
      isPeriodicEngramCleanupDue({
        successfulRunsSinceCleanup: 14,
        lastCleanupAttemptAt: new Date(NOW - ENGRAM_PERIODIC_CLEANUP_MIN_INTERVAL_MS + 1).toISOString(),
        now: NOW,
      }),
    ).toBe(false);
    expect(
      isPeriodicEngramCleanupDue({
        successfulRunsSinceCleanup: 14,
        lastCleanupAttemptAt: new Date(NOW - ENGRAM_PERIODIC_CLEANUP_MIN_INTERVAL_MS).toISOString(),
        now: NOW,
      }),
    ).toBe(true);
  });
});
