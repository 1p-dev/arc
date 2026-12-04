import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getDurableWake,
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
});
