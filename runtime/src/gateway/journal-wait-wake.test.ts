import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DURABLE_WAKE_MAX_AGE_MS,
  getDurableWake,
  MAX_DURABLE_WAKE_ATTEMPTS,
  MAX_DURABLE_WAKE_RELOAD_ACTIONS,
  reloadDurableWakes,
  resetDurableWakeLedgerForTests,
  setDurableWakeLedgerPathForTests,
  unregisterDurableWakeHandlerForTests,
  type DurableWakeInput,
  type DurableWakeSend,
} from "../agents/durable-wake-ledger.js";
import { JOURNAL_WAIT_WAKE_KIND, WAIT_ENDED_SYSTEM_ENTRY_TYPE, waitEndedIdempotencyKey } from "../agents/wait-wakes.js";
import { ARC, arcServiceDeps, memoryJournal } from "../journal/journal.test-helpers.js";
import { appendJournalEntry } from "../journal/service.js";
import { readOpenWaitByEntryId } from "../journal/wait-subscribers.js";
import {
  cancelSupersededJournalTimeWaits,
  registerJournalWaitWakeHandler,
  resetJournalWaitTimersForTests,
  scheduleJournalTimeWait,
  type JournalWaitWakeDeps,
} from "./journal-wait-wake.js";

/**
 * Durable `time` waits through the `journal-wait` wake-ledger producer
 * (arc-arc arc-000000000000/plans/open-work-surfaces/plan.md, S3): live firing,
 * early cancellation on close, and survival across a simulated gateway restart
 * (both overdue at boot and re-armed for a future time).
 */

const T0 = Date.parse("2026-12-01T10:00:00Z");
const SESSION_A = ARC.worker1.sessionKey;
const PROJECT = ARC.worker1.project;

let dir: string | null = null;
let db: DatabaseSync | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "journal-wait-wake-"));
  setDurableWakeLedgerPathForTests(path.join(dir, "wake-ledger.json"));
});

afterEach(() => {
  resetJournalWaitTimersForTests();
  unregisterDurableWakeHandlerForTests(JOURNAL_WAIT_WAKE_KIND);
  resetDurableWakeLedgerForTests();
  db?.close();
  db = null;
  if (dir) {
    fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  }
  vi.useRealTimers();
});

function setup(live: Set<string> = new Set([SESSION_A])) {
  const journal = memoryJournal();
  db = journal.db;
  const delivered: Array<{ sessionKey: string; idempotencyKey: string; wake: DurableWakeInput }> = [];
  const send: DurableWakeSend = async (params) => {
    delivered.push(params);
    return "delivered";
  };
  const wakeDeps: JournalWaitWakeDeps = {
    now: () => Date.now(),
    readOpenWait: (entryId) => readOpenWaitByEntryId(journal.db, entryId),
    isSessionLive: (sessionKey) => live.has(sessionKey),
    send,
  };
  registerJournalWaitWakeHandler(wakeDeps);
  const serviceDeps = arcServiceDeps(journal.store, () => Date.now());

  async function write(raw: Record<string, unknown>, sessionKey = SESSION_A) {
    const result = await appendJournalEntry(
      {
        sessionKey,
        raw: {
          kind: "status",
          scale: "task",
          urgency: "routine",
          status: "waiting",
          note: "waiting",
          ...raw,
        },
        idemKey: null,
      },
      serviceDeps,
    );
    if (!result.ok) {
      throw new Error(result.message);
    }
    return result;
  }

  return { db: journal.db, delivered, send, wakeDeps, live, write };
}

describe("journal-wait time wakes", () => {
  it("fires a live time wake at dueAt and retires the durable ledger record", async () => {
    const ctx = setup();
    const dueAtIso = new Date(T0 + 60_000).toISOString();
    const wait = await ctx.write({
      taskId: "T-sleep",
      headline: "Recheck after deploy",
      waitsOn: { kind: "time", ref: dueAtIso },
    });

    scheduleJournalTimeWait(
      {
        entryId: wait.id,
        sessionKey: SESSION_A,
        taskId: "T-sleep",
        project: PROJECT,
        at: wait.at,
        dueAtIso,
        headline: "Recheck after deploy",
      },
      ctx.wakeDeps,
    );

    const key = waitEndedIdempotencyKey(wait.id);
    expect(getDurableWake(key)).toMatchObject({
      kind: JOURNAL_WAIT_WAKE_KIND,
      sessionKey: SESSION_A,
    });

    await vi.advanceTimersByTimeAsync(59_999);
    expect(ctx.delivered).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(ctx.delivered).toHaveLength(1);
    expect(ctx.delivered[0]).toMatchObject({
      sessionKey: SESSION_A,
      idempotencyKey: key,
      wake: {
        type: WAIT_ENDED_SYSTEM_ENTRY_TYPE,
        rollupKey: "wait-ended:T-sleep",
        data: {
          source: "journal-wait",
          waitKind: "time",
          waitRef: dueAtIso,
          entryId: wait.id,
          taskId: "T-sleep",
        },
      },
    });
    expect(ctx.delivered[0]?.wake.text).toContain(dueAtIso);
    expect(ctx.delivered[0]?.wake.text).toContain("Recheck after deploy");
    expect(getDurableWake(key)).toBeUndefined();
  });

  it("cancels and never wakes when the wait is closed before dueAt", async () => {
    const ctx = setup();
    const dueAtIso = new Date(T0 + 60_000).toISOString();
    const wait = await ctx.write({ taskId: "T-early", waitsOn: { kind: "time", ref: dueAtIso } });

    scheduleJournalTimeWait(
      {
        entryId: wait.id,
        sessionKey: SESSION_A,
        taskId: "T-early",
        project: PROJECT,
        at: wait.at,
        dueAtIso,
      },
      ctx.wakeDeps,
    );

    const closed = await ctx.write({ taskId: "T-early", status: "completed", note: "done early" });
    expect(
      cancelSupersededJournalTimeWaits({
        taskId: "T-early",
        project: PROJECT,
        newerEntryId: closed.id,
      }),
    ).toBe(1);
    expect(getDurableWake(waitEndedIdempotencyKey(wait.id))).toBeUndefined();

    await vi.advanceTimersByTimeAsync(120_000);
    expect(ctx.delivered).toHaveLength(0);
  });

  it("re-checks journal openness when a live timer fires without prior cancellation", async () => {
    const ctx = setup();
    const dueAtIso = new Date(T0 + 60_000).toISOString();
    const wait = await ctx.write({
      taskId: "T-live-closed",
      waitsOn: { kind: "time", ref: dueAtIso },
    });

    scheduleJournalTimeWait(
      {
        entryId: wait.id,
        sessionKey: SESSION_A,
        taskId: "T-live-closed",
        project: PROJECT,
        at: wait.at,
        dueAtIso,
      },
      ctx.wakeDeps,
    );

    // Close the task in journal.db without cancelling the in-process timer.
    await ctx.write({ taskId: "T-live-closed", status: "completed", note: "closed elsewhere" });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(ctx.delivered).toHaveLength(0);
    expect(getDurableWake(waitEndedIdempotencyKey(wait.id))).toBeUndefined();
  });

  it("survives a simulated restart when dueAt passed while the gateway was down", async () => {
    const ctx = setup();
    const dueAtIso = new Date(T0 + 60_000).toISOString();
    const wait = await ctx.write({
      taskId: "T-restart-due",
      headline: "Check roll result",
      waitsOn: { kind: "time", ref: dueAtIso },
    });

    scheduleJournalTimeWait(
      {
        entryId: wait.id,
        sessionKey: SESSION_A,
        taskId: "T-restart-due",
        project: PROJECT,
        at: wait.at,
        dueAtIso,
        headline: "Check roll result",
      },
      ctx.wakeDeps,
    );

    // Simulate process death: clear all in-memory timers, keep wake-ledger.json on disk.
    resetJournalWaitTimersForTests();

    // Gateway restarts 2 minutes later (past dueAt).
    vi.setSystemTime(T0 + 120_000);
    const summary = await reloadDurableWakes({ now: () => Date.now(), send: ctx.send, gapMs: 0 });
    expect(summary).toMatchObject({ found: 1, delivered: 1, rearmed: 0, dropped: 0 });
    expect(ctx.delivered).toHaveLength(1);
    expect(ctx.delivered[0]).toMatchObject({
      sessionKey: SESSION_A,
      idempotencyKey: waitEndedIdempotencyKey(wait.id),
      wake: {
        type: WAIT_ENDED_SYSTEM_ENTRY_TYPE,
        data: { restartRecovered: true, entryId: wait.id, taskId: "T-restart-due" },
      },
    });
    expect(getDurableWake(waitEndedIdempotencyKey(wait.id))).toBeUndefined();
  });

  it("re-arms on simulated restart when dueAt is still in the future, then fires on time", async () => {
    const ctx = setup();
    const dueAtIso = new Date(T0 + 120_000).toISOString();
    const wait = await ctx.write({
      taskId: "T-restart-future",
      headline: "Future check",
      waitsOn: { kind: "time", ref: dueAtIso },
    });

    scheduleJournalTimeWait(
      {
        entryId: wait.id,
        sessionKey: SESSION_A,
        taskId: "T-restart-future",
        project: PROJECT,
        at: wait.at,
        dueAtIso,
        headline: "Future check",
      },
      ctx.wakeDeps,
    );

    // Simulate process death 30s in; gateway comes back with 90s remaining.
    resetJournalWaitTimersForTests();
    vi.setSystemTime(T0 + 30_000);

    const summary = await reloadDurableWakes({ now: () => Date.now(), send: ctx.send, gapMs: 0 });
    expect(summary).toMatchObject({ found: 1, rearmed: 1, delivered: 0, dropped: 0 });
    expect(ctx.delivered).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(89_999);
    expect(ctx.delivered).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(ctx.delivered).toHaveLength(1);
    expect(ctx.delivered[0]?.idempotencyKey).toBe(waitEndedIdempotencyKey(wait.id));
    expect(getDurableWake(waitEndedIdempotencyKey(wait.id))).toBeUndefined();
  });

  it("drops a time wake on reload if the wait was closed before or after restart", async () => {
    const ctx = setup();
    const due1 = new Date(T0 + 60_000).toISOString();
    const due2 = new Date(T0 + 120_000).toISOString();
    const waitClosedBefore = await ctx.write({
      taskId: "T-closed-before",
      waitsOn: { kind: "time", ref: due1 },
    });
    const waitClosedAfter = await ctx.write({
      taskId: "T-closed-after",
      waitsOn: { kind: "time", ref: due2 },
    });

    scheduleJournalTimeWait(
      {
        entryId: waitClosedBefore.id,
        sessionKey: SESSION_A,
        taskId: "T-closed-before",
        project: PROJECT,
        at: waitClosedBefore.at,
        dueAtIso: due1,
      },
      ctx.wakeDeps,
    );
    scheduleJournalTimeWait(
      {
        entryId: waitClosedAfter.id,
        sessionKey: SESSION_A,
        taskId: "T-closed-after",
        project: PROJECT,
        at: waitClosedAfter.at,
        dueAtIso: due2,
      },
      ctx.wakeDeps,
    );

    // Close the first task without cancelling timers (simulating crash before cancellation).
    resetJournalWaitTimersForTests();
    await ctx.write({ taskId: "T-closed-before", status: "completed", note: "done" });

    vi.setSystemTime(T0 + 70_000);
    const summary = await reloadDurableWakes({ now: () => Date.now(), send: ctx.send, gapMs: 0 });
    expect(summary).toMatchObject({ found: 2, dropped: 1, rearmed: 1, delivered: 0 });
    expect(getDurableWake(waitEndedIdempotencyKey(waitClosedBefore.id))).toBeUndefined();

    // Now close the second task AFTER reload re-armed it, before due2 arrives.
    await ctx.write({ taskId: "T-closed-after", status: "stopped", note: "cancelled" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ctx.delivered).toHaveLength(0);
    expect(getDurableWake(waitEndedIdempotencyKey(waitClosedAfter.id))).toBeUndefined();
  });

  it("drops a time wake on reload when the waiting session is no longer live", async () => {
    const ctx = setup();
    const dueAtIso = new Date(T0 + 60_000).toISOString();
    const wait = await ctx.write({ taskId: "T-gone", waitsOn: { kind: "time", ref: dueAtIso } });

    scheduleJournalTimeWait(
      {
        entryId: wait.id,
        sessionKey: SESSION_A,
        taskId: "T-gone",
        project: PROJECT,
        at: wait.at,
        dueAtIso,
      },
      ctx.wakeDeps,
    );

    resetJournalWaitTimersForTests();
    ctx.live.delete(SESSION_A);
    vi.setSystemTime(T0 + 90_000);

    const summary = await reloadDurableWakes({ now: () => Date.now(), send: ctx.send, gapMs: 0 });
    expect(summary).toMatchObject({ found: 1, dropped: 1, delivered: 0 });
    expect(ctx.delivered).toHaveLength(0);
  });

  it("fires a ~24 h time wait once after four simulated gateway restarts", async () => {
    const ctx = setup();
    const waitMs = 24 * 60 * 60_000 + 15 * 60_000; // 24h 15m ahead (crosses MAX_TIMEOUT_MS and multiple restarts)
    const dueAtIso = new Date(T0 + waitMs).toISOString();
    const wait = await ctx.write({
      taskId: "T-24h-restarts",
      headline: "Re-read after Friday batch",
      waitsOn: { kind: "time", ref: dueAtIso },
    });

    scheduleJournalTimeWait(
      {
        entryId: wait.id,
        sessionKey: SESSION_A,
        taskId: "T-24h-restarts",
        project: PROJECT,
        at: wait.at,
        dueAtIso,
        headline: "Re-read after Friday batch",
      },
      ctx.wakeDeps,
    );

    const key = waitEndedIdempotencyKey(wait.id);
    for (const hoursElapsed of [2, 8, 14, 20]) {
      resetJournalWaitTimersForTests();
      vi.setSystemTime(T0 + hoursElapsed * 60 * 60_000);
      const summary = await reloadDurableWakes({ now: () => Date.now(), send: ctx.send, gapMs: 0 });
      expect(summary).toMatchObject({ found: 1, rearmed: 1, delivered: 0, parked: 0 });
      expect(getDurableWake(key)).toMatchObject({ state: "pending", attempts: 0 });
    }

    const remainingMs = T0 + waitMs - Date.now();
    await vi.advanceTimersByTimeAsync(remainingMs - 1);
    expect(ctx.delivered).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(ctx.delivered).toHaveLength(1);
    expect(ctx.delivered[0]?.idempotencyKey).toBe(key);
    expect(getDurableWake(key)).toBeUndefined();
  });

  it("re-arms all future time waits beyond the 20-turn boot cap while capping only overdue deliveries", async () => {
    const ctx = setup();
    const futureCount = MAX_DURABLE_WAKE_RELOAD_ACTIONS + 5;
    const overdueCount = MAX_DURABLE_WAKE_RELOAD_ACTIONS + 2;
    const futureDueAt = T0 + 24 * 60 * 60_000;
    const futureDueIso = new Date(futureDueAt).toISOString();
    const overdueDueIso = new Date(T0 + 60_000).toISOString();

    // Write future waits FIRST (older createdAt) so the old 20-record slice would have parked all of them.
    const futureKeys: string[] = [];
    for (let i = 0; i < futureCount; i += 1) {
      vi.setSystemTime(T0 + i * 10);
      const wait = await ctx.write({
        taskId: `T-future-${i}`,
        waitsOn: { kind: "time", ref: futureDueIso },
      });
      scheduleJournalTimeWait(
        {
          entryId: wait.id,
          sessionKey: SESSION_A,
          taskId: `T-future-${i}`,
          project: PROJECT,
          at: wait.at,
          dueAtIso: futureDueIso,
        },
        ctx.wakeDeps,
      );
      futureKeys.push(waitEndedIdempotencyKey(wait.id));
    }

    // Write overdue waits AFTER (newer createdAt) so they fill the 20-turn boot deliver cap first.
    for (let i = 0; i < overdueCount; i += 1) {
      vi.setSystemTime(T0 + 10_000 + i * 10);
      const wait = await ctx.write({
        taskId: `T-overdue-${i}`,
        waitsOn: { kind: "time", ref: overdueDueIso },
      });
      scheduleJournalTimeWait(
        {
          entryId: wait.id,
          sessionKey: SESSION_A,
          taskId: `T-overdue-${i}`,
          project: PROJECT,
          at: wait.at,
          dueAtIso: overdueDueIso,
        },
        ctx.wakeDeps,
      );
    }

    resetJournalWaitTimersForTests();
    vi.setSystemTime(T0 + 120_000);

    const summary = await reloadDurableWakes({ now: () => Date.now(), send: ctx.send, gapMs: 0 });
    expect(summary).toMatchObject({
      found: futureCount + overdueCount,
      delivered: MAX_DURABLE_WAKE_RELOAD_ACTIONS,
      rearmed: futureCount,
      parked: 2,
    });
    expect(ctx.delivered).toHaveLength(MAX_DURABLE_WAKE_RELOAD_ACTIONS);

    // Every future wait fires when its 24 h deadline arrives.
    await vi.advanceTimersByTimeAsync(futureDueAt - Date.now());
    expect(ctx.delivered).toHaveLength(MAX_DURABLE_WAKE_RELOAD_ACTIONS + futureCount);
    const deliveredKeys = new Set(ctx.delivered.map((d) => d.idempotencyKey));
    for (const key of futureKeys) {
      expect(deliveredKeys.has(key)).toBe(true);
      expect(getDurableWake(key)).toBeUndefined();
    }
  });

  it("measures the 7-day ledger expiry from dueAt rather than createdAt", async () => {
    const ctx = setup();
    const almostSevenDaysMs = DURABLE_WAKE_MAX_AGE_MS - 60_000;
    const dueAtIso = new Date(T0 + almostSevenDaysMs).toISOString();
    const wait = await ctx.write({
      taskId: "T-7day-edge",
      waitsOn: { kind: "time", ref: dueAtIso },
    });

    scheduleJournalTimeWait(
      {
        entryId: wait.id,
        sessionKey: SESSION_A,
        taskId: "T-7day-edge",
        project: PROJECT,
        at: wait.at,
        dueAtIso,
      },
      ctx.wakeDeps,
    );

    // Gateway restarts 7d + 1m after createdAt (2m past dueAt): still fresh relative to dueAt.
    resetJournalWaitTimersForTests();
    vi.setSystemTime(T0 + DURABLE_WAKE_MAX_AGE_MS + 60_000);

    const summary = await reloadDurableWakes({ now: () => Date.now(), send: ctx.send, gapMs: 0 });
    expect(summary).toMatchObject({ found: 1, expired: 0, delivered: 1 });
    expect(ctx.delivered).toHaveLength(1);
    expect(ctx.delivered[0]?.idempotencyKey).toBe(waitEndedIdempotencyKey(wait.id));

    // A wait whose dueAt itself is more than 7 days in the past expires on reload.
    vi.setSystemTime(T0);
    const dueOldIso = new Date(T0 + 60_000).toISOString();
    const oldWait = await ctx.write({
      taskId: "T-7day-expired",
      waitsOn: { kind: "time", ref: dueOldIso },
    });
    scheduleJournalTimeWait(
      {
        entryId: oldWait.id,
        sessionKey: SESSION_A,
        taskId: "T-7day-expired",
        project: PROJECT,
        at: oldWait.at,
        dueAtIso: dueOldIso,
      },
      ctx.wakeDeps,
    );
    resetJournalWaitTimersForTests();
    vi.setSystemTime(T0 + 60_000 + DURABLE_WAKE_MAX_AGE_MS + 1);
    const expiredSummary = await reloadDurableWakes({ now: () => Date.now(), send: ctx.send, gapMs: 0 });
    expect(expiredSummary).toMatchObject({ found: 1, expired: 1, delivered: 0 });
  });

  it("burns an attempt on a throwing journal-wait reload and permanently parks it without recovering", async () => {
    const ctx = setup();
    let shouldThrow = true;
    registerJournalWaitWakeHandler({
      ...ctx.wakeDeps,
      readOpenWait: (entryId) => {
        if (shouldThrow) {
          throw new Error("journal db unreadable");
        }
        return ctx.wakeDeps.readOpenWait(entryId);
      },
    });
    const dueAtIso = new Date(T0 + 24 * 60 * 60_000).toISOString();
    const wait = await ctx.write({
      taskId: "T-crash-reload",
      waitsOn: { kind: "time", ref: dueAtIso },
    });
    scheduleJournalTimeWait(
      {
        entryId: wait.id,
        sessionKey: SESSION_A,
        taskId: "T-crash-reload",
        project: PROJECT,
        at: wait.at,
        dueAtIso,
      },
      ctx.wakeDeps,
    );
    const key = waitEndedIdempotencyKey(wait.id);

    resetJournalWaitTimersForTests();
    for (let i = 0; i < MAX_DURABLE_WAKE_ATTEMPTS; i += 1) {
      const s = await reloadDurableWakes({ now: () => Date.now(), send: ctx.send, gapMs: 0 });
      expect(s.failed).toBe(1);
    }
    const fourth = await reloadDurableWakes({ now: () => Date.now(), send: ctx.send, gapMs: 0 });
    expect(fourth.parked).toBe(1);
    expect(getDurableWake(key)).toMatchObject({
      state: "parked",
      parkedReason: "attempts",
      attempts: MAX_DURABLE_WAKE_ATTEMPTS,
    });

    // Even on a later boot where the DB works again, an attempts-exhausted record stays parked.
    shouldThrow = false;
    const fifth = await reloadDurableWakes({ now: () => Date.now(), send: ctx.send, gapMs: 0 });
    expect(fifth).toMatchObject({ rearmed: 0, delivered: 0 });
    expect(getDurableWake(key)?.state).toBe("parked");
  });

  it("heals legacy parked future waits only when still open and live, never re-opening moved-on or past waits", async () => {
    const ctx = setup();
    const futureDueAt = T0 + 24 * 60 * 60_000;
    const futureDueIso = new Date(futureDueAt).toISOString();
    const pastDueAt = T0 + 60_000;
    const pastDueIso = new Date(pastDueAt).toISOString();

    const openFuture = await ctx.write({
      taskId: "T-legacy-open-future",
      waitsOn: { kind: "time", ref: futureDueIso },
    });
    const movedOnFuture = await ctx.write({
      taskId: "T-legacy-moved-on",
      waitsOn: { kind: "time", ref: futureDueIso },
    });
    await ctx.write({ taskId: "T-legacy-moved-on", status: "completed", note: "already done" });
    const openPast = await ctx.write({
      taskId: "T-legacy-past",
      waitsOn: { kind: "time", ref: pastDueIso },
    });

    // Write legacy parked rows (no parkedReason, as written by older builds on mai).
    const ledgerPath = path.join(dir!, "wake-ledger.json");
    fs.writeFileSync(
      ledgerPath,
      JSON.stringify([
        {
          kind: JOURNAL_WAIT_WAKE_KIND,
          idempotencyKey: waitEndedIdempotencyKey(openFuture.id),
          sessionKey: SESSION_A,
          agentId: "worker1",
          createdAt: T0,
          attempts: 3,
          state: "parked",
          payload: {
            entryId: openFuture.id,
            taskId: "T-legacy-open-future",
            project: PROJECT,
            dueAtMs: futureDueAt,
            dueAtIso: futureDueIso,
          },
        },
        {
          kind: JOURNAL_WAIT_WAKE_KIND,
          idempotencyKey: waitEndedIdempotencyKey(movedOnFuture.id),
          sessionKey: SESSION_A,
          agentId: "worker1",
          createdAt: T0,
          attempts: 0,
          state: "parked",
          payload: {
            entryId: movedOnFuture.id,
            taskId: "T-legacy-moved-on",
            project: PROJECT,
            dueAtMs: futureDueAt,
            dueAtIso: futureDueIso,
          },
        },
        {
          kind: JOURNAL_WAIT_WAKE_KIND,
          idempotencyKey: waitEndedIdempotencyKey(openPast.id),
          sessionKey: SESSION_A,
          agentId: "worker1",
          createdAt: T0,
          attempts: 2,
          state: "parked",
          payload: {
            entryId: openPast.id,
            taskId: "T-legacy-past",
            project: PROJECT,
            dueAtMs: pastDueAt,
            dueAtIso: pastDueIso,
          },
        },
      ]),
    );

    vi.setSystemTime(T0 + 120_000);
    const summary = await reloadDurableWakes({ now: () => Date.now(), send: ctx.send, gapMs: 0 });
    expect(summary).toMatchObject({ found: 3, rearmed: 1, delivered: 0, dropped: 0 });
    expect(getDurableWake(waitEndedIdempotencyKey(openFuture.id))).toMatchObject({
      state: "pending",
      attempts: 0,
    });
    expect(getDurableWake(waitEndedIdempotencyKey(movedOnFuture.id))?.state).toBe("parked");
    expect(getDurableWake(waitEndedIdempotencyKey(openPast.id))?.state).toBe("parked");

    await vi.advanceTimersByTimeAsync(futureDueAt - Date.now());
    expect(ctx.delivered).toHaveLength(1);
    expect(ctx.delivered[0]?.idempotencyKey).toBe(waitEndedIdempotencyKey(openFuture.id));
    expect(getDurableWake(waitEndedIdempotencyKey(openFuture.id))).toBeUndefined();
  });

  it("one-shot heals a legacy pending future wait already at attempts=3 so it fires on time, while a crash-looping one parks after 3 more boots", async () => {
    const ctx = setup();
    const futureDueAt = T0 + 24 * 60 * 60_000;
    const futureDueIso = new Date(futureDueAt).toISOString();

    const healthyWait = await ctx.write({
      taskId: "T-legacy-pending-at-3",
      waitsOn: { kind: "time", ref: futureDueIso },
    });
    const crashingWait = await ctx.write({
      taskId: "T-legacy-pending-crash",
      waitsOn: { kind: "time", ref: futureDueIso },
    });

    let crashEntryId: number | null = crashingWait.id;
    registerJournalWaitWakeHandler({
      ...ctx.wakeDeps,
      readOpenWait: (entryId) => {
        if (entryId === crashEntryId) {
          throw new Error("corrupt row");
        }
        return ctx.wakeDeps.readOpenWait(entryId);
      },
    });

    const ledgerPath = path.join(dir!, "wake-ledger.json");
    fs.writeFileSync(
      ledgerPath,
      JSON.stringify([
        {
          kind: JOURNAL_WAIT_WAKE_KIND,
          idempotencyKey: waitEndedIdempotencyKey(healthyWait.id),
          sessionKey: SESSION_A,
          agentId: "worker1",
          createdAt: T0,
          attempts: MAX_DURABLE_WAKE_ATTEMPTS,
          state: "pending",
          payload: {
            entryId: healthyWait.id,
            taskId: "T-legacy-pending-at-3",
            project: PROJECT,
            dueAtMs: futureDueAt,
            dueAtIso: futureDueIso,
          },
        },
        {
          kind: JOURNAL_WAIT_WAKE_KIND,
          idempotencyKey: waitEndedIdempotencyKey(crashingWait.id),
          sessionKey: SESSION_A,
          agentId: "worker1",
          createdAt: T0,
          attempts: MAX_DURABLE_WAKE_ATTEMPTS,
          state: "pending",
          payload: {
            entryId: crashingWait.id,
            taskId: "T-legacy-pending-crash",
            project: PROJECT,
            dueAtMs: futureDueAt,
            dueAtIso: futureDueIso,
          },
        },
      ]),
    );

    // Boot 1: healthyWait heals once (attempts 3 -> 0, attemptsHealed: true) and re-arms.
    // crashingWait cannot pass canRecoverParked while readOpenWait throws, so claim parks it immediately.
    vi.setSystemTime(T0 + 60_000);
    const boot1 = await reloadDurableWakes({ now: () => Date.now(), send: ctx.send, gapMs: 0 });
    expect(boot1).toMatchObject({ found: 2, rearmed: 1, parked: 1, delivered: 0 });
    expect(getDurableWake(waitEndedIdempotencyKey(healthyWait.id))).toMatchObject({
      state: "pending",
      attempts: 0,
      attemptsHealed: true,
    });
    expect(getDurableWake(waitEndedIdempotencyKey(crashingWait.id))).toMatchObject({
      state: "parked",
      parkedReason: "attempts",
    });

    // Advance to dueAt: healed healthyWait fires once and retires.
    await vi.advanceTimersByTimeAsync(futureDueAt - Date.now());
    expect(ctx.delivered).toHaveLength(1);
    expect(ctx.delivered[0]?.idempotencyKey).toBe(waitEndedIdempotencyKey(healthyWait.id));
    expect(getDurableWake(waitEndedIdempotencyKey(healthyWait.id))).toBeUndefined();

    // Now test a legacy pending row at attempts=3 that passes canRecoverParked once, then crashes inside reload.
    const crashAfterHeal = await ctx.write({
      taskId: "T-legacy-heal-then-crash",
      waitsOn: { kind: "time", ref: new Date(Date.now() + 24 * 60 * 60_000).toISOString() },
    });
    const laterDueAt = Date.now() + 24 * 60 * 60_000;
    const laterDueIso = new Date(laterDueAt).toISOString();
    let reads = 0;
    crashEntryId = null;
    registerJournalWaitWakeHandler({
      ...ctx.wakeDeps,
      readOpenWait: (entryId) => {
        if (entryId === crashAfterHeal.id) {
          reads += 1;
          // First read (canRecoverParked) succeeds; subsequent reads (reload) throw.
          if (reads > 1) {
            throw new Error("reload throws after heal");
          }
        }
        return ctx.wakeDeps.readOpenWait(entryId);
      },
    });
    fs.writeFileSync(
      ledgerPath,
      JSON.stringify([
        {
          kind: JOURNAL_WAIT_WAKE_KIND,
          idempotencyKey: waitEndedIdempotencyKey(crashAfterHeal.id),
          sessionKey: SESSION_A,
          agentId: "worker1",
          createdAt: Date.now(),
          attempts: MAX_DURABLE_WAKE_ATTEMPTS,
          state: "pending",
          payload: {
            entryId: crashAfterHeal.id,
            taskId: "T-legacy-heal-then-crash",
            project: PROJECT,
            dueAtMs: laterDueAt,
            dueAtIso: laterDueIso,
          },
        },
      ]),
    );

    const crashKey = waitEndedIdempotencyKey(crashAfterHeal.id);
    for (let i = 0; i < MAX_DURABLE_WAKE_ATTEMPTS; i += 1) {
      const s = await reloadDurableWakes({ now: () => Date.now(), send: ctx.send, gapMs: 0 });
      expect(s.failed).toBe(1);
    }
    const parkBoot = await reloadDurableWakes({ now: () => Date.now(), send: ctx.send, gapMs: 0 });
    expect(parkBoot.parked).toBe(1);
    expect(getDurableWake(crashKey)).toMatchObject({
      state: "parked",
      parkedReason: "attempts",
      attempts: MAX_DURABLE_WAKE_ATTEMPTS,
      attemptsHealed: true,
    });
  });
});
