import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DURABLE_WAKE_MAX_AGE_MS,
  getDurableWake,
  reloadDurableWakes,
  resetDurableWakeLedgerForTests,
  setDurableWakeLedgerPathForTests,
  unregisterDurableWakeHandlerForTests,
  type DurableWakeInput,
  type DurableWakeSend,
} from "../agents/durable-wake-ledger.js";
import { haltSessionBranch } from "../agents/session-branch-halt.js";
import { decideSessionEndNotice, type SessionEndRow } from "../agents/session-end-notice.js";
import { readCooldownWaitResetAtFromError, SessionInputTurnFailedError } from "../agents/session-input/outage-retry.js";
import { resolveSubagentSessionStatus } from "../agents/subagent-registry.js";
import { holderHasEnded } from "../agents/team-chat/label-holder.js";
import { WAIT_ENDED_SYSTEM_ENTRY_TYPE } from "../agents/wait-wakes.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { lifecycleEndOf, taskEventOf } from "../journal/lifecycle-events.js";
import { JOURNAL_RUNTIME_NOTES } from "../journal/runtime-notes.js";
import type { TaggedLogger } from "../logging/tagged-log.js";
import type { SessionTreeNode } from "../sessions/session-subtree.js";
import {
  cancelSessionCooldownWake,
  COOLDOWN_WAKE_GRACE_MS,
  registerSessionCooldownWakeHandler,
  removeSessionCooldownWakeForHalt,
  resetSessionCooldownWakesForTests,
  scheduleSessionCooldownWake,
  SESSION_COOLDOWN_WAKE_KIND,
  sessionCooldownWakeKey,
  type SessionCooldownWakeDeps,
} from "./session-cooldown-wake.js";
import {
  deriveGatewaySessionLifecycleSnapshot,
  derivePersistedSessionLifecyclePatch,
  sessionWaitsForReset,
} from "./session-lifecycle-state.js";

const T0 = Date.parse("2026-12-10T16:51:00Z");
const RESET_AT = Date.parse("2026-12-10T18:20:00Z");
const WORKER_KEY = "agent:local-ops:subagent:a2a-worker1-worker";
const LEAD_KEY = "agent:local-platform:subagent:a2a-lead";

describe("T-1210 cooldown wait lifecycle, manager notice, label retention, subagents, and durable wake", () => {
  let dir: string | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-cooldown-wake-"));
    setDurableWakeLedgerPathForTests(path.join(dir, "wake-ledger.json"));
  });

  afterEach(() => {
    resetSessionCooldownWakesForTests();
    unregisterDurableWakeHandlerForTests(SESSION_COOLDOWN_WAKE_KIND);
    resetDurableWakeLedgerForTests();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
      dir = null;
    }
    vi.useRealTimers();
  });

  it("lifecycle error with cooldownResetAt sets status=waiting (never failed), writes waiting journal event, tells manager reset time with no died, and keeps label", () => {
    const event = {
      ts: T0,
      runId: "run-limit-1",
      data: {
        phase: "error",
        startedAt: T0 - 30_000,
        endedAt: T0,
        error: "All accounts cooling down",
        cooldownResetAt: RESET_AT,
      },
    };

    const snapshot = deriveGatewaySessionLifecycleSnapshot({ event, waitsForReset: true });
    expect(snapshot.status).toBe("waiting");

    const patch = derivePersistedSessionLifecyclePatch({
      sessionKey: WORKER_KEY,
      entry: { reportsTo: LEAD_KEY },
      event,
    });
    expect(patch.status).toBe("waiting");
    expect(patch.waiting).toEqual({
      until: RESET_AT,
      since: T0,
      reason: "all-accounts-resting",
    });

    // Label stays held (not in STOPPED_STATUSES).
    const waitingEntry: SessionEntry = {
      sessionId: "sess-worker1",
      updatedAt: T0,
      status: patch.status,
      waiting: patch.waiting,
      label: "worker1-sealed-stack",
      reportsTo: LEAD_KEY,
    };
    expect(holderHasEnded(waitingEntry, false)).toBe(false);

    // Journal records waiting, not failed.
    expect(taskEventOf(event)).toEqual({
      note: JOURNAL_RUNTIME_NOTES.waitingForReset,
      urgency: "routine",
      status: "waiting",
    });

    // Lifecycle end produces waiting (not died) -> manager notice names reset time, never "died".
    const ended = lifecycleEndOf(event);
    expect(ended).toEqual({ outcome: "waiting", waitingUntil: RESET_AT });

    const decision = decideSessionEndNotice({
      facts: {
        sessionKey: WORKER_KEY,
        outcome: "waiting",
        waitingUntil: RESET_AT,
        at: T0,
        runId: "run-limit-1",
      },
      row: waitingEntry as SessionEndRow,
      leadKey: LEAD_KEY,
      leadRow: { sessionId: "sess-lead" },
      pending: [],
    });
    expect(decision.tell).toBe(true);
    if (decision.tell) {
      expect(decision.wake).toBe(false);
      expect(decision.text).toContain("2026-12-10T18:20:00.000Z");
      expect(decision.text).toContain("waiting");
      expect(decision.text.toLowerCase()).not.toContain("died");
      expect(decision.text.toLowerCase()).not.toContain("failed");
    }

    // Even if a died notice were ever evaluated while waiting, waitsForReset skips it.
    const diedDecision = decideSessionEndNotice({
      facts: {
        sessionKey: WORKER_KEY,
        outcome: "died",
        died: "run-failed",
        at: T0 + 1_000,
        runId: "run-limit-1",
      },
      row: waitingEntry as SessionEndRow,
      leadKey: LEAD_KEY,
      leadRow: { sessionId: "sess-lead" },
      pending: [],
    });
    expect(diedDecision).toEqual({ tell: false, skip: "waiting-for-reset" });

    // A subsequent run start clears `waiting` cleanly.
    const startPatch = derivePersistedSessionLifecyclePatch({
      sessionKey: WORKER_KEY,
      entry: waitingEntry,
      event: { ts: RESET_AT + 5_000, data: { phase: "start", startedAt: RESET_AT + 5_000 } },
    });
    expect(startPatch.status).toBe("running");
    expect(startPatch.waiting).toBeUndefined();
  });

  it("halted run error still reads as killed even if cooldownResetAt is present", () => {
    const patch = derivePersistedSessionLifecyclePatch({
      sessionKey: WORKER_KEY,
      entry: { haltedAt: T0 - 1_000, startedAt: T0 - 5_000, reportsTo: LEAD_KEY },
      event: {
        ts: T0,
        data: { phase: "error", startedAt: T0 - 5_000, endedAt: T0, cooldownResetAt: RESET_AT },
      },
    });
    expect(patch.status).toBe("killed");
    expect(patch.waiting).toBeUndefined();
  });

  it("subagent outcome waiting maps to status=waiting (never failed) and outage-retry exposes cooldownResetAt", () => {
    expect(
      resolveSubagentSessionStatus({
        endedAt: T0,
        outcome: { status: "waiting", waitingUntil: RESET_AT },
      }),
    ).toBe("waiting");

    const err = new SessionInputTurnFailedError("cooling down", "rate_limit", RESET_AT);
    expect(readCooldownWaitResetAtFromError(err, T0)).toBe(RESET_AT);
    expect(readCooldownWaitResetAtFromError(err, RESET_AT + 1_000)).toBeUndefined();
  });

  it("durable wake fires at reset + grace, delivers wait-ended turn, and notifies manager resumed", async () => {
    const delivered: Array<{ sessionKey: string; idempotencyKey: string; wake: DurableWakeInput }> = [];
    const resumedNotices: Array<{ sessionKey: string; until: number }> = [];
    const row: SessionEntry = {
      sessionId: "sess-worker1",
      updatedAt: T0,
      status: "waiting",
      waiting: { until: RESET_AT, since: T0, reason: "all-accounts-resting" },
      reportsTo: LEAD_KEY,
    };
    const send: DurableWakeSend = async (params) => {
      delivered.push(params);
      return "delivered";
    };
    const deps: SessionCooldownWakeDeps = {
      now: () => Date.now(),
      graceMs: COOLDOWN_WAKE_GRACE_MS,
      readSession: () => ({ canonicalKey: WORKER_KEY, entry: row }),
      isSessionTrashed: () => false,
      send,
      notifyResumed: async ({ sessionKey, until }) => {
        resumedNotices.push({ sessionKey, until });
      },
      resolveOrigin: async () => ({ originRecorded: true }),
    };
    registerSessionCooldownWakeHandler(deps);

    const key = scheduleSessionCooldownWake({ sessionKey: WORKER_KEY, until: RESET_AT, since: T0 }, deps);
    expect(key).toBe(sessionCooldownWakeKey(WORKER_KEY, RESET_AT));
    expect(getDurableWake(key!)).toBeDefined();

    // Advance right before reset: nothing delivered yet.
    await vi.advanceTimersByTimeAsync(RESET_AT - T0);
    expect(delivered).toHaveLength(0);

    // Cross grace window: wake delivers and manager hears resumed.
    await vi.advanceTimersByTimeAsync(COOLDOWN_WAKE_GRACE_MS + 10);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.sessionKey).toBe(WORKER_KEY);
    expect(delivered[0]?.idempotencyKey).toBe(key);
    expect(delivered[0]?.wake.type).toBe(WAIT_ENDED_SYSTEM_ENTRY_TYPE);
    expect(delivered[0]?.wake.text).toContain("2026-12-10T18:20:00.000Z");
    expect(resumedNotices).toEqual([{ sessionKey: WORKER_KEY, until: RESET_AT }]);
    expect(getDurableWake(key!)).toBeUndefined();
  });

  it("durable wake survives simulated gateway restart (delivers when overdue at boot) and drops if halted or already resumed", async () => {
    const delivered: Array<{ sessionKey: string; idempotencyKey: string; wake: DurableWakeInput }> = [];
    let currentRow: SessionEntry = {
      sessionId: "sess-worker1",
      updatedAt: T0,
      status: "waiting",
      waiting: { until: RESET_AT, since: T0, reason: "all-accounts-resting" },
      reportsTo: LEAD_KEY,
    };
    const send: DurableWakeSend = async (params) => {
      delivered.push(params);
      return "delivered";
    };
    const deps: SessionCooldownWakeDeps = {
      now: () => Date.now(),
      graceMs: COOLDOWN_WAKE_GRACE_MS,
      readSession: () => ({ canonicalKey: WORKER_KEY, entry: currentRow }),
      isSessionTrashed: () => false,
      send,
      notifyResumed: async () => undefined,
      resolveOrigin: async () => ({ originRecorded: true }),
    };
    registerSessionCooldownWakeHandler(deps);

    const key = scheduleSessionCooldownWake({ sessionKey: WORKER_KEY, until: RESET_AT, since: T0 }, deps);
    expect(getDurableWake(key!)).toBeDefined();

    // Simulate gateway restart past reset time.
    resetSessionCooldownWakesForTests();
    vi.setSystemTime(RESET_AT + COOLDOWN_WAKE_GRACE_MS + 1_000);
    const summary = await reloadDurableWakes({ now: () => Date.now(), send, gapMs: 0 });
    expect(summary.delivered).toBe(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.wake.type).toBe(WAIT_ENDED_SYSTEM_ENTRY_TYPE);

    // Scheduling a wake then halting or cancelling drops it cleanly.
    const nextReset = RESET_AT + 3_600_000;
    currentRow = {
      ...currentRow,
      waiting: { until: nextReset, since: RESET_AT, reason: "all-accounts-resting" },
    };
    const key2 = scheduleSessionCooldownWake({ sessionKey: WORKER_KEY, until: nextReset, since: RESET_AT }, deps);
    expect(cancelSessionCooldownWake(WORKER_KEY)).toBe(true);
    expect(getDurableWake(key2!)).toBeUndefined();
  });

  // #1211 review P1-1: a manager's stop over a waiting worker. Its run ended before the stop, so only the wake it holds
  // makes it pending work; the gateway's quiet removes that wake, the halt marks it, and the reset wakes nothing.
  it("a manager's branch stop halts a waiting worker below it, and its cooldown wake never delivers", async () => {
    // The halt yields a `setImmediate` per session; under the suite's every-timer fakes it never settles (#1211 gate,
    // 10 Dec). Only the wake's own clock is faked here, before the wake is armed, so the halt runs as it does live.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(T0);
    const delivered: string[] = [];
    let workerRow: SessionEntry = {
      sessionId: "sess-worker1",
      updatedAt: T0,
      status: "waiting",
      waiting: { until: RESET_AT, since: T0, reason: "all-accounts-resting" },
      reportsTo: LEAD_KEY,
    };
    const deps: SessionCooldownWakeDeps = {
      now: () => Date.now(),
      graceMs: COOLDOWN_WAKE_GRACE_MS,
      readSession: () => ({ canonicalKey: WORKER_KEY, entry: workerRow }),
      isSessionTrashed: () => false,
      send: async (params) => {
        delivered.push(params.sessionKey);
        return "delivered";
      },
      resolveOrigin: async () => ({ originRecorded: true }),
    };
    registerSessionCooldownWakeHandler(deps);
    const key = scheduleSessionCooldownWake({ sessionKey: WORKER_KEY, until: RESET_AT, since: T0 }, deps);
    expect(getDurableWake(key!)).toBeDefined();

    const result = await haltSessionBranch({
      sessionKey: LEAD_KEY,
      includeSelf: true,
      stopperKey: "agent:main:main",
      stoppedAtMs: T0 + 60_000,
      stopped: new Set([LEAD_KEY]),
      deps: {
        markHalted: async (sessionKey, halt) => {
          if (sessionKey === WORKER_KEY) {
            workerRow = { ...workerRow, haltedAt: halt.haltedAt, haltedBy: halt.haltedBy };
          }
        },
        // The gateway's quiet for a session with no cron wake and no queued input: what it removes is the cooldown wake.
        quiet: async (sessionKey) => ({ wakes: removeSessionCooldownWakeForHalt(sessionKey), queuedInputs: 0 }),
        recordStop: async () => undefined,
        markBackgroundCommands: () => ({
          marked: 0,
          end: async () => ({ ended: [], notEnded: [] }),
          dropOwedExits() {},
        }),
        leaveLockQueues: async () => [],
        giveUpUnstartedLocks: async () => [],
        nameOf: () => undefined,
        listBelow: () => [
          [{ key: WORKER_KEY, kind: "subagent", depth: 1, parentKey: LEAD_KEY, state: "waiting" } as SessionTreeNode],
        ],
        belowCheck: () => () => true,
        log: { info: vi.fn(), warn: vi.fn() } as unknown as TaggedLogger,
      },
    });

    expect(result.halted).toContain(WORKER_KEY);
    expect(result.left).not.toContain(WORKER_KEY);
    expect(workerRow.haltedAt).toBe(T0 + 60_000);
    expect(getDurableWake(key!)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(RESET_AT - T0 + COOLDOWN_WAKE_GRACE_MS + 1_000);
    expect(delivered).toEqual([]);
  });

  it("cancelling a wake a restart has not re-armed yet removes its ledger record too", () => {
    const deps: SessionCooldownWakeDeps = {
      now: () => Date.now(),
      readSession: () => ({ canonicalKey: WORKER_KEY, entry: undefined }),
      isSessionTrashed: () => false,
    };
    const key = scheduleSessionCooldownWake({ sessionKey: WORKER_KEY, until: RESET_AT, since: T0 }, deps);
    // A restart: the timer is gone, the ledger record stays until the boot's reload.
    resetSessionCooldownWakesForTests();
    expect(getDurableWake(key!)).toBeDefined();
    expect(removeSessionCooldownWakeForHalt(WORKER_KEY)).toEqual([`cooldown-reset:${WORKER_KEY}`]);
    expect(getDurableWake(key!)).toBeUndefined();
    expect(removeSessionCooldownWakeForHalt(WORKER_KEY)).toEqual([]);
  });

  // #1211 review P2-2, the lead's ruling: only a session with a lead waits for the reset. The rest keep today's failure.
  it.each([
    ["the operator's main chat", "agent:main:main", {}],
    ["a cron session", "agent:main:cron:nightly-digest", { reportsTo: LEAD_KEY }],
    ["a contact's chat", "agent:main:telegram:direct:12345", {}],
  ] as const)("%s ends a cooling run as failed, with no wait and no wake", (_name, sessionKey, lineage) => {
    const event = {
      ts: T0,
      data: { phase: "error", startedAt: T0 - 30_000, endedAt: T0, cooldownResetAt: RESET_AT },
    };
    expect(sessionWaitsForReset(sessionKey, lineage)).toBe(false);
    const patch = derivePersistedSessionLifecyclePatch({ sessionKey, entry: { ...lineage }, event });
    expect(patch.status).toBe("failed");
    expect(patch.waiting).toBeUndefined();
  });

  it("a teammate, a subagent and a moved session wait for the reset", () => {
    expect(sessionWaitsForReset("agent:local-dev:dashboard:writer", { reportsTo: LEAD_KEY })).toBe(true);
    expect(sessionWaitsForReset(WORKER_KEY, {})).toBe(true);
    expect(sessionWaitsForReset("agent:local-dev:dashboard:helper", { parentSessionKey: LEAD_KEY })).toBe(true);
  });

  it("survives four simulated gateway restarts before reset and fires once at reset + grace", async () => {
    const delivered: Array<{ sessionKey: string; idempotencyKey: string; wake: DurableWakeInput }> = [];
    const resumedNotices: Array<{ sessionKey: string; until: number }> = [];
    const longResetAt = T0 + 24 * 60 * 60_000 + 15 * 60_000;
    const row: SessionEntry = {
      sessionId: "sess-worker1",
      updatedAt: T0,
      status: "waiting",
      waiting: { until: longResetAt, since: T0, reason: "all-accounts-resting" },
      reportsTo: LEAD_KEY,
    };
    const send: DurableWakeSend = async (params) => {
      delivered.push(params);
      return "delivered";
    };
    const deps: SessionCooldownWakeDeps = {
      now: () => Date.now(),
      graceMs: COOLDOWN_WAKE_GRACE_MS,
      readSession: () => ({ canonicalKey: WORKER_KEY, entry: row }),
      isSessionTrashed: () => false,
      send,
      notifyResumed: async ({ sessionKey, until }) => {
        resumedNotices.push({ sessionKey, until });
      },
      resolveOrigin: async () => ({ originRecorded: true }),
    };
    registerSessionCooldownWakeHandler(deps);

    const key = scheduleSessionCooldownWake({ sessionKey: WORKER_KEY, until: longResetAt, since: T0 }, deps);
    expect(key).toBe(sessionCooldownWakeKey(WORKER_KEY, longResetAt));

    for (const hoursElapsed of [2, 8, 14, 20]) {
      resetSessionCooldownWakesForTests();
      vi.setSystemTime(T0 + hoursElapsed * 60 * 60_000);
      const summary = await reloadDurableWakes({ now: () => Date.now(), send, gapMs: 0 });
      expect(summary).toMatchObject({ found: 1, rearmed: 1, delivered: 0, parked: 0 });
      expect(getDurableWake(key!)).toMatchObject({ state: "pending", attempts: 0 });
    }

    const remainingMs = longResetAt + COOLDOWN_WAKE_GRACE_MS - Date.now();
    await vi.advanceTimersByTimeAsync(remainingMs - 1);
    expect(delivered).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.idempotencyKey).toBe(key);
    expect(resumedNotices).toEqual([{ sessionKey: WORKER_KEY, until: longResetAt }]);
    expect(getDurableWake(key!)).toBeUndefined();
  });

  it("measures 7-day ledger expiry from until rather than createdAt", async () => {
    const delivered: Array<{ sessionKey: string; idempotencyKey: string; wake: DurableWakeInput }> = [];
    const weeklyResetAt = T0 + DURABLE_WAKE_MAX_AGE_MS - 60_000;
    let currentRow: SessionEntry = {
      sessionId: "sess-weekly",
      updatedAt: T0,
      status: "waiting",
      waiting: { until: weeklyResetAt, since: T0, reason: "all-accounts-resting" },
      reportsTo: LEAD_KEY,
    };
    const send: DurableWakeSend = async (params) => {
      delivered.push(params);
      return "delivered";
    };
    const deps: SessionCooldownWakeDeps = {
      now: () => Date.now(),
      graceMs: COOLDOWN_WAKE_GRACE_MS,
      readSession: () => ({ canonicalKey: WORKER_KEY, entry: currentRow }),
      isSessionTrashed: () => false,
      send,
      notifyResumed: async () => undefined,
      resolveOrigin: async () => ({ originRecorded: true }),
    };
    registerSessionCooldownWakeHandler(deps);

    const key = scheduleSessionCooldownWake({ sessionKey: WORKER_KEY, until: weeklyResetAt, since: T0 }, deps);

    // Gateway restarts 7d + 1m after createdAt (~2m past weeklyResetAt): still fresh relative to until.
    resetSessionCooldownWakesForTests();
    vi.setSystemTime(T0 + DURABLE_WAKE_MAX_AGE_MS + 60_000);
    const summary = await reloadDurableWakes({ now: () => Date.now(), send, gapMs: 0 });
    expect(summary).toMatchObject({ found: 1, expired: 0, delivered: 1 });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.idempotencyKey).toBe(key);

    // A cooldown whose until itself is >7 days in the past expires on reload.
    vi.setSystemTime(T0);
    const oldResetAt = T0 + 60_000;
    currentRow = {
      ...currentRow,
      waiting: { until: oldResetAt, since: T0, reason: "all-accounts-resting" },
    };
    scheduleSessionCooldownWake({ sessionKey: WORKER_KEY, until: oldResetAt, since: T0 }, deps);
    resetSessionCooldownWakesForTests();
    vi.setSystemTime(oldResetAt + DURABLE_WAKE_MAX_AGE_MS + 1);
    const expiredSummary = await reloadDurableWakes({ now: () => Date.now(), send, gapMs: 0 });
    expect(expiredSummary).toMatchObject({ found: 1, expired: 1, delivered: 0 });
  });
});
