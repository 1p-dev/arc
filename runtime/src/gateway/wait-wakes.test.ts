import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { REPORT_WAIT_MS } from "../agents/open-wait-check.js";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import { shouldWakeTaskWaiters, WAIT_ENDED_SYSTEM_ENTRY_TYPE, waitEndedIdempotencyKey } from "../agents/wait-wakes.js";
import { ARC, arcServiceDeps, memoryJournal } from "../journal/journal.test-helpers.js";
import { latestOwnJournalEntry } from "../journal/last-entry.js";
import { appendJournalEntry, type JournalServiceDeps } from "../journal/service.js";
import {
  DEFAULT_WAIT_SUBSCRIBER_SCAN,
  findOpenWaitSubscribers,
  previousTaskStatusBefore,
} from "../journal/wait-subscribers.js";
import {
  notifyJournalWriteWaiters,
  wakeSessionEndWaiters,
  wakeWaiters,
  type JournalWriteWakeDeps,
  type WakeWaitersDeps,
} from "./wait-wakes.js";

/**
 * Named journal wait wakes for `session`, `task`, and `report` (the plan repo
 * open-work-surfaces plan, S3): partial-indexed
 * lookup, status-change filtering, self-write/closed-wait/ping-pong guards,
 * session death/close wakes, and mai-shape cost proof.
 */

const T0 = Date.parse("2026-12-01T10:00:00Z");
const HOUR = 60 * 60_000;
const SESSION_A = ARC.worker1.sessionKey;
const SESSION_B = ARC.worker2.sessionKey;
const MANAGER = ARC.manager.sessionKey;
const ROOT_KEY = ARC.worker1.rootKey;

function textOf(delivery: DeliverSessionInputParams | undefined): string {
  if (!delivery || delivery.input.kind !== "system") {
    throw new Error("expected system delivery");
  }
  return delivery.input.text;
}

let activeDb: DatabaseSync | null = null;

afterEach(() => {
  activeDb?.close();
  activeDb = null;
});

function setup(options: { now?: () => number; liveSessions?: Set<string>; aliases?: Record<string, string> } = {}) {
  const { db, store } = memoryJournal();
  activeDb = db;
  let clock = T0;
  const now = options.now ?? (() => clock);
  const live = options.liveSessions ?? new Set([SESSION_A, SESSION_B, MANAGER]);
  const aliases = options.aliases ?? {};
  const delivered: DeliverSessionInputParams[] = [];
  const deliveredKeys = new Set<string>();
  const liveChecks: string[] = [];
  const scheduledTimes: Array<{ entryId: number; dueAtIso: string; taskId: string }> = [];
  const cancelledTasks: Array<{ taskId: string; newerEntryId: number }> = [];

  const wakeDeps: JournalWriteWakeDeps = {
    now,
    canonicalSessionKey: (key) => aliases[key] ?? key.trim(),
    findSubscribers: (params) => findOpenWaitSubscribers(db, params),
    isSessionLive: (key) => {
      liveChecks.push(key);
      return live.has(key);
    },
    // Deduplicate by (sessionKey, idempotencyKey) just like the real session-input queue.
    deliver: async (params) => {
      const dedupeKey = `${params.sessionKey}\0${params.idempotencyKey}`;
      if (deliveredKeys.has(dedupeKey)) {
        return;
      }
      deliveredKeys.add(dedupeKey);
      delivered.push(params);
    },
    previousTaskStatus: (params) => previousTaskStatusBefore(db, params),
    cancelSupersededTimeWaits: (params) => {
      cancelledTasks.push({ taskId: params.taskId, newerEntryId: params.newerEntryId });
    },
    scheduleTimeWait: (params) => {
      scheduledTimes.push({ entryId: params.entryId, dueAtIso: params.dueAtIso, taskId: params.taskId });
    },
  };

  const baseServiceDeps = arcServiceDeps(store, now);
  const serviceDeps: JournalServiceDeps = {
    ...baseServiceDeps,
    afterAppend: async (entry, written) => {
      await notifyJournalWriteWaiters(entry, written, wakeDeps);
    },
  };

  async function write(sessionKey: string, raw: Record<string, unknown>, idemKey: string | null = null) {
    const result = await appendJournalEntry(
      {
        sessionKey,
        raw: {
          kind: "status",
          scale: "task",
          urgency: "routine",
          status: "active",
          note: "working on it",
          ...raw,
        },
        idemKey,
      },
      serviceDeps,
    );
    if (!result.ok) {
      throw new Error(result.message);
    }
    return result;
  }

  return {
    db,
    store,
    serviceDeps,
    wakeDeps,
    delivered,
    liveChecks,
    scheduledTimes,
    cancelledTasks,
    live,
    write,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("shouldWakeTaskWaiters", () => {
  it("skips runtime rows, taskless entries, same-status repeats, step scale, and non-terminal transitions", () => {
    expect(
      shouldWakeTaskWaiters({
        kind: "event",
        scale: "task",
        status: "completed",
        taskId: "T-1",
        runtime: true,
        previousStatus: "active",
      }),
    ).toBe(false);
    expect(
      shouldWakeTaskWaiters({
        kind: "status",
        scale: "task",
        status: "completed",
        taskId: null,
        runtime: false,
        previousStatus: null,
      }),
    ).toBe(false);
    expect(
      shouldWakeTaskWaiters({
        kind: "status",
        scale: "step",
        status: "completed",
        taskId: "T-1",
        runtime: false,
        previousStatus: "active",
      }),
    ).toBe(false);
    expect(
      shouldWakeTaskWaiters({
        kind: "status",
        scale: "task",
        status: "active",
        taskId: "T-1",
        runtime: false,
        previousStatus: "active",
      }),
    ).toBe(false);
    expect(
      shouldWakeTaskWaiters({
        kind: "status",
        scale: "task",
        status: "blocked",
        taskId: "T-1",
        runtime: false,
        previousStatus: "blocked",
      }),
    ).toBe(false);
    expect(
      shouldWakeTaskWaiters({
        kind: "status",
        scale: "task",
        status: "completed",
        taskId: "T-1",
        runtime: false,
        previousStatus: "completed",
      }),
    ).toBe(false);
    // Non-terminal statuses (active, waiting, blocked) never wake task waiters.
    expect(
      shouldWakeTaskWaiters({
        kind: "status",
        scale: "task",
        status: "active",
        taskId: "T-1",
        runtime: false,
        previousStatus: null,
      }),
    ).toBe(false);
    expect(
      shouldWakeTaskWaiters({
        kind: "status",
        scale: "task",
        status: "active",
        taskId: "T-1",
        runtime: false,
        previousStatus: "blocked",
      }),
    ).toBe(false);
    expect(
      shouldWakeTaskWaiters({
        kind: "status",
        scale: "task",
        status: "waiting",
        taskId: "T-1",
        runtime: false,
        previousStatus: "active",
      }),
    ).toBe(false);
    expect(
      shouldWakeTaskWaiters({
        kind: "status",
        scale: "task",
        status: "waiting",
        taskId: "T-1",
        runtime: false,
        previousStatus: null,
      }),
    ).toBe(false);
    expect(
      shouldWakeTaskWaiters({
        kind: "status",
        scale: "task",
        status: "blocked",
        taskId: "T-1",
        runtime: false,
        previousStatus: "active",
      }),
    ).toBe(false);
    expect(
      shouldWakeTaskWaiters({
        kind: "status",
        scale: "task",
        status: "blocked",
        taskId: "T-1",
        runtime: false,
        previousStatus: null,
      }),
    ).toBe(false);
  });

  it("wakes only when a task, milestone, or goal enters a terminal status (completed, stopped, or failed)", () => {
    expect(
      shouldWakeTaskWaiters({
        kind: "status",
        scale: "task",
        status: "completed",
        taskId: "T-1",
        runtime: false,
        previousStatus: "active",
      }),
    ).toBe(true);
    expect(
      shouldWakeTaskWaiters({
        kind: "status",
        scale: "milestone",
        status: "stopped",
        taskId: "T-1",
        runtime: false,
        previousStatus: "waiting",
      }),
    ).toBe(true);
    expect(
      shouldWakeTaskWaiters({
        kind: "status",
        scale: "goal",
        status: "completed",
        taskId: "T-1",
        runtime: false,
        previousStatus: null,
      }),
    ).toBe(true);
    expect(
      shouldWakeTaskWaiters({
        kind: "status",
        scale: "task",
        status: "failed",
        taskId: "T-1",
        runtime: false,
        previousStatus: null,
      }),
    ).toBe(true);
    expect(
      shouldWakeTaskWaiters({
        kind: "status",
        scale: "task",
        status: "completed",
        taskId: "T-1",
        runtime: false,
        previousStatus: "blocked",
      }),
    ).toBe(true);
  });
});

describe("task wakes", () => {
  it("wakes a peer waiting on a task once with wait-ended and runtime words only", async () => {
    const ctx = setup();
    await ctx.write(SESSION_B, { taskId: "T-gate", status: "active", note: "running gate" });
    const waitEntry = await ctx.write(SESSION_A, {
      taskId: "T-deploy",
      status: "waiting",
      headline: "Waiting for gate",
      note: "waiting on T-gate",
      waitsOn: { kind: "task", ref: "T-gate" },
    });

    await ctx.write(SESSION_B, {
      taskId: "T-gate",
      status: "completed",
      note: "SECRET_PEER_PROSE_SHOULD_NOT_BE_ECHOED",
    });

    expect(ctx.delivered).toHaveLength(1);
    const delivery = ctx.delivered[0];
    expect(delivery).toMatchObject({
      sessionKey: SESSION_A,
      idempotencyKey: waitEndedIdempotencyKey(waitEntry.id),
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: WAIT_ENDED_SYSTEM_ENTRY_TYPE,
        rollupKey: "wait-ended:T-deploy",
        modelContextLimit: 1,
        data: {
          source: "journal-wait",
          waitKind: "task",
          waitRef: "T-gate",
          entryId: waitEntry.id,
          taskId: "T-deploy",
          status: "completed",
          previousStatus: "active",
        },
      },
    });
    const text = textOf(delivery);
    expect(text).toContain("T-gate");
    expect(text).toContain("T-deploy");
    expect(text).toContain("Waiting for gate");
    expect(text).toContain("Carry on with the work that waited for it");
    expect(text).not.toContain("SECRET_PEER_PROSE_SHOULD_NOT_BE_ECHOED");
  });

  it("is idempotent on journal replay and does not wake on same-status repeat writes", async () => {
    const ctx = setup();
    await ctx.write(SESSION_B, { taskId: "T-gate", status: "active", note: "started" });
    await ctx.write(SESSION_A, {
      taskId: "T-deploy",
      status: "waiting",
      waitsOn: { kind: "task", ref: "T-gate" },
    });

    // Repeating active does not wake.
    await ctx.write(SESSION_B, { taskId: "T-gate", status: "active", note: "still running" });
    expect(ctx.delivered).toHaveLength(0);

    // Status change wakes once.
    await ctx.write(SESSION_B, { taskId: "T-gate", status: "completed", note: "green" }, "call-1");
    expect(ctx.delivered).toHaveLength(1);

    // Exact replay within the replay window is a duplicate and does not wake again.
    await ctx.write(SESSION_B, { taskId: "T-gate", status: "completed", note: "green" }, "call-1");
    expect(ctx.delivered).toHaveLength(1);

    // Repeating completed again (new write) does not wake.
    await ctx.write(SESSION_B, { taskId: "T-gate", status: "completed", note: "still green" });
    expect(ctx.delivered).toHaveLength(1);
  });

  it("does not spend wait-ended on active, waiting, or blocked flips, then delivers the real completion (P2-1 / P2-2)", async () => {
    const ctx = setup();
    // Manager waits on T-worker BEFORE worker has written its first entry.
    const waitEntry = await ctx.write(MANAGER, {
      taskId: "T-lead",
      status: "waiting",
      waitsOn: { kind: "task", ref: "T-worker" },
    });

    // Worker's non-terminal transitions (active, waiting, blocked, resuming active) must not
    // wake the waiter or spend the single wait-ended:<entryId> idempotency key (PROBE_MISSED_END).
    await ctx.write(SESSION_B, { taskId: "T-worker", status: "active", note: "starting" });
    await ctx.write(SESSION_B, {
      taskId: "T-worker",
      status: "waiting",
      note: "waiting on runner",
      waitsOn: { kind: "run", ref: "whk_000000000000000000000001" },
    });
    await ctx.write(SESSION_B, { taskId: "T-worker", status: "active", note: "runner passed" });
    await ctx.write(SESSION_B, {
      taskId: "T-worker",
      status: "blocked",
      note: "waiting on second runner",
      waitsOn: { kind: "run", ref: "whk_000000000000000000000002" },
    });
    await ctx.write(SESSION_B, { taskId: "T-worker", status: "active", note: "unblocked" });
    expect(ctx.delivered).toHaveLength(0);

    // Worker completes T-worker -> manager receives the real completion wake (not dropped as duplicate).
    await ctx.write(SESSION_B, { taskId: "T-worker", status: "completed", note: "done" });
    expect(ctx.delivered).toHaveLength(1);
    expect(ctx.delivered[0]).toMatchObject({
      sessionKey: MANAGER,
      idempotencyKey: waitEndedIdempotencyKey(waitEntry.id),
      input: {
        data: {
          waitKind: "task",
          waitRef: "T-worker",
          status: "completed",
        },
      },
    });
  });

  it("does not treat a step-scale completion as the task ending, then wakes on the real task completion (P2-3)", async () => {
    const ctx = setup();
    // Case A (PROBE_STEP_END): step completed -> active -> task completed.
    const waitA = await ctx.write(MANAGER, {
      taskId: "T-lead-a",
      status: "waiting",
      waitsOn: { kind: "task", ref: "T-step-a" },
    });
    await ctx.write(SESSION_B, { taskId: "T-step-a", scale: "step", status: "completed", note: "part 1 drafted" });
    expect(ctx.delivered).toHaveLength(0);
    await ctx.write(SESSION_B, { taskId: "T-step-a", scale: "task", status: "active", note: "part 2 started" });
    expect(ctx.delivered).toHaveLength(0);
    await ctx.write(SESSION_B, { taskId: "T-step-a", scale: "task", status: "completed", note: "all done" });
    expect(ctx.delivered).toHaveLength(1);
    expect(ctx.delivered[0]).toMatchObject({
      sessionKey: MANAGER,
      idempotencyKey: waitEndedIdempotencyKey(waitA.id),
      input: { data: { waitKind: "task", waitRef: "T-step-a", status: "completed" } },
    });

    // Case B: step completed immediately followed by task completed (no intervening active row)
    // must still wake — previousTaskStatusBefore ignores step rows.
    const waitB = await ctx.write(MANAGER, {
      taskId: "T-lead-b",
      status: "waiting",
      waitsOn: { kind: "task", ref: "T-step-b" },
    });
    await ctx.write(SESSION_B, { taskId: "T-step-b", scale: "step", status: "completed", note: "final step" });
    expect(ctx.delivered).toHaveLength(1);
    await ctx.write(SESSION_B, { taskId: "T-step-b", scale: "task", status: "completed", note: "task done" });
    expect(ctx.delivered).toHaveLength(2);
    expect(ctx.delivered[1]).toMatchObject({
      sessionKey: MANAGER,
      idempotencyKey: waitEndedIdempotencyKey(waitB.id),
      input: { data: { waitKind: "task", waitRef: "T-step-b", status: "completed" } },
    });
  });

  it("does not wake the waiter on its own write to the watched task", async () => {
    const ctx = setup();
    await ctx.write(SESSION_A, { taskId: "T-self", status: "active" });
    await ctx.write(SESSION_A, {
      taskId: "T-wait",
      status: "waiting",
      waitsOn: { kind: "task", ref: "T-self" },
    });

    await ctx.write(SESSION_A, { taskId: "T-self", status: "completed" });
    expect(ctx.delivered).toHaveLength(0);
  });

  it("does not wake a wait that has already been closed or superseded", async () => {
    const ctx = setup();
    await ctx.write(SESSION_B, { taskId: "T-gate", status: "active" });
    await ctx.write(SESSION_A, {
      taskId: "T-deploy",
      status: "waiting",
      waitsOn: { kind: "task", ref: "T-gate" },
    });
    // Waiter (or its manager) closes T-deploy before T-gate completes.
    await ctx.write(MANAGER, { taskId: "T-deploy", status: "stopped", note: "called off" });

    await ctx.write(SESSION_B, { taskId: "T-gate", status: "completed" });
    expect(ctx.delivered).toHaveLength(0);
  });

  it("scopes task waits to the writer's project", async () => {
    const ctx = setup();
    // Insert a wait in a different project naming the same taskId.
    const otherDeps: JournalServiceDeps = {
      ...ctx.serviceDeps,
      identify: (sessionKey) => {
        const base = ctx.serviceDeps.identify(sessionKey);
        return base ? { ...base, project: "proj-other" } : null;
      },
    };
    const otherWait = await appendJournalEntry(
      {
        sessionKey: SESSION_A,
        raw: {
          kind: "status",
          scale: "task",
          urgency: "routine",
          status: "waiting",
          taskId: "T-other-wait",
          note: "waiting",
          waitsOn: { kind: "task", ref: "T-shared-id" },
        },
        idemKey: null,
      },
      otherDeps,
    );
    expect(otherWait.ok).toBe(true);

    // Peer completes T-shared-id in proj-build (ARC default project).
    await ctx.write(SESSION_B, { taskId: "T-shared-id", status: "active" });
    await ctx.write(SESSION_B, { taskId: "T-shared-id", status: "completed" });
    expect(ctx.delivered).toHaveLength(0);
  });

  it("never starts a ping-pong loop between two sessions, even across repeated mutual waiting or blocked re-arms (P1-1)", async () => {
    const ctx = setup();
    await ctx.write(SESSION_B, { taskId: "T-B", status: "active" });
    await ctx.write(SESSION_A, {
      taskId: "T-A",
      status: "waiting",
      waitsOn: { kind: "task", ref: "T-B" },
    });

    // B ends T-B -> wakes A.
    await ctx.write(SESSION_B, { taskId: "T-B", status: "completed" });
    expect(ctx.delivered.map((item) => item.sessionKey)).toEqual([SESSION_A]);

    // A wakes and writes T-A -> must NOT wake B because B never named T-A.
    await ctx.write(SESSION_A, { taskId: "T-A", status: "active", note: "resuming" });
    await ctx.write(SESSION_A, { taskId: "T-A", status: "completed", note: "done" });
    expect(ctx.delivered).toHaveLength(1);

    // Mutual task waits (review-754.md P1-1): A waits on T-B2, B waits on T-A2.
    // Run 10 rounds of active -> waiting AND 10 rounds of active -> blocked
    // (PROBE_LOOP_BLOCKED) on both sides: non-terminal transitions produce ZERO wakes.
    await ctx.write(SESSION_A, {
      taskId: "T-A2",
      status: "waiting",
      waitsOn: { kind: "task", ref: "T-B2" },
    });
    await ctx.write(SESSION_B, {
      taskId: "T-B2",
      status: "waiting",
      waitsOn: { kind: "task", ref: "T-A2" },
    });
    expect(ctx.delivered).toHaveLength(1);

    for (let cycle = 0; cycle < 10; cycle += 1) {
      await ctx.write(SESSION_A, { taskId: "T-A2", status: "active", note: `a-active-w-${cycle}` });
      await ctx.write(SESSION_A, {
        taskId: "T-A2",
        status: "waiting",
        note: `a-rearm-w-${cycle}`,
        waitsOn: { kind: "task", ref: "T-B2" },
      });
      await ctx.write(SESSION_B, { taskId: "T-B2", status: "active", note: `b-active-w-${cycle}` });
      await ctx.write(SESSION_B, {
        taskId: "T-B2",
        status: "waiting",
        note: `b-rearm-w-${cycle}`,
        waitsOn: { kind: "task", ref: "T-A2" },
      });
    }
    expect(ctx.delivered).toHaveLength(1);

    // PROBE_LOOP_BLOCKED: same mutual loop with status: "blocked" on both sides.
    for (let cycle = 0; cycle < 10; cycle += 1) {
      await ctx.write(SESSION_A, { taskId: "T-A2", status: "active", note: `a-active-b-${cycle}` });
      await ctx.write(SESSION_A, {
        taskId: "T-A2",
        status: "blocked",
        note: `a-rearm-b-${cycle}`,
        waitsOn: { kind: "task", ref: "T-B2" },
      });
      await ctx.write(SESSION_B, { taskId: "T-B2", status: "active", note: `b-active-b-${cycle}` });
      await ctx.write(SESSION_B, {
        taskId: "T-B2",
        status: "blocked",
        note: `b-rearm-b-${cycle}`,
        waitsOn: { kind: "task", ref: "T-A2" },
      });
    }
    expect(ctx.delivered).toHaveLength(1);
  });

  it("does not let repeated wait rewrites by one task crowd out an older open wait (P3-1)", async () => {
    const ctx = setup();
    const olderWait = await ctx.write(SESSION_A, {
      taskId: "T-older-waiter",
      status: "waiting",
      waitsOn: { kind: "task", ref: "T-crowded" },
    });

    // Another waiter re-writes its wait on T-crowded more than DEFAULT_WAIT_SUBSCRIBER_SCAN times.
    let newestBId = 0;
    for (let i = 0; i < DEFAULT_WAIT_SUBSCRIBER_SCAN + 5; i += 1) {
      const res = await ctx.write(SESSION_B, {
        taskId: "T-noisy-waiter",
        status: "waiting",
        note: `rewrite-${i}`,
        waitsOn: { kind: "task", ref: "T-crowded" },
      });
      newestBId = res.id;
    }

    await ctx.write(MANAGER, { taskId: "T-crowded", status: "completed", note: "done" });

    expect(ctx.delivered).toHaveLength(2);
    expect(ctx.delivered.map((d) => d.sessionKey).toSorted()).toEqual([SESSION_A, SESSION_B].toSorted());
    expect(ctx.delivered.map((d) => d.idempotencyKey).toSorted()).toEqual(
      [waitEndedIdempotencyKey(olderWait.id), waitEndedIdempotencyKey(newestBId)].toSorted(),
    );
  });
});

describe("session wakes", () => {
  it("wakes waiters when a watched session dies or is closed, canonicalising aliases", async () => {
    const alias = "agent:worker:alias";
    const ctx = setup({ aliases: { [alias]: SESSION_B } });
    const waitEntry = await ctx.write(SESSION_A, {
      taskId: "T-watch",
      status: "waiting",
      headline: "Waiting on peer session",
      waitsOn: { kind: "session", ref: SESSION_B },
    });

    const died = await wakeSessionEndWaiters(
      { sessionKey: alias, outcome: "died", label: "worker-two", died: "run-failed" },
      ctx.wakeDeps,
    );
    expect(died).toEqual({ matched: 1, woken: 1 });
    expect(ctx.delivered[0]).toMatchObject({
      sessionKey: SESSION_A,
      idempotencyKey: waitEndedIdempotencyKey(waitEntry.id),
      input: {
        type: WAIT_ENDED_SYSTEM_ENTRY_TYPE,
        data: { waitKind: "session", waitRef: SESSION_B, outcome: "died", died: "run-failed" },
      },
    });
    expect(textOf(ctx.delivered[0])).toContain("died");

    // Closed session wakes a second open wait too.
    const wait2 = await ctx.write(MANAGER, {
      taskId: "T-watch-close",
      status: "waiting",
      waitsOn: { kind: "session", ref: SESSION_B },
    });
    const closed = await wakeSessionEndWaiters(
      { sessionKey: SESSION_B, outcome: "closed", label: "worker-two" },
      ctx.wakeDeps,
    );
    expect(closed).toEqual({ matched: 2, woken: 2 });
    expect(ctx.delivered.some((item) => item.idempotencyKey === waitEndedIdempotencyKey(wait2.id))).toBe(true);
    expect(textOf(ctx.delivered.at(-1))).toContain("closed (moved to the Trash)");
  });

  it("skips dead, trashed, halted or self-waiting sessions and closed waits", async () => {
    const ctx = setup({ liveSessions: new Set([MANAGER]) });
    // SESSION_A is not live (missing/trashed/halted).
    await ctx.write(SESSION_A, {
      taskId: "T-dead-waiter",
      status: "waiting",
      waitsOn: { kind: "session", ref: SESSION_B },
    });
    // SESSION_B waits on itself.
    await ctx.write(SESSION_B, {
      taskId: "T-self-session",
      status: "waiting",
      waitsOn: { kind: "session", ref: SESSION_B },
    });
    // MANAGER waits on SESSION_B, then closes its wait.
    await ctx.write(MANAGER, {
      taskId: "T-closed-wait",
      status: "waiting",
      waitsOn: { kind: "session", ref: SESSION_B },
    });
    await ctx.write(MANAGER, { taskId: "T-closed-wait", status: "completed" });

    const result = await wakeSessionEndWaiters({ sessionKey: SESSION_B, outcome: "died" }, ctx.wakeDeps);
    expect(result).toEqual({ matched: 0, woken: 0 });
    expect(ctx.delivered).toHaveLength(0);
  });

  it("on a harness's turn end says it finished its turn and where its own journal last put it, never done", async () => {
    const ctx = setup();
    const deps = {
      ...ctx.wakeDeps,
      latestJournalEntry: (key: string, taskId?: string) => latestOwnJournalEntry(key, ctx.db, taskId),
    };
    const waitEntry = await ctx.write(MANAGER, {
      taskId: "T-lead-waits",
      status: "waiting",
      headline: "Waiting on the coder",
      waitsOn: { kind: "session", ref: SESSION_B },
    });
    ctx.advance(1_000);
    await ctx.write(SESSION_B, {
      taskId: "T-coder-own",
      status: "waiting",
      headline: "Head sent to the check desk",
      note: "secret-ish raw note text that must not travel",
    });

    const result = await wakeSessionEndWaiters({ sessionKey: SESSION_B, outcome: "ended", label: "coder" }, deps);

    expect(result).toEqual({ matched: 1, woken: 1 });
    expect(ctx.delivered[0]).toMatchObject({
      sessionKey: MANAGER,
      idempotencyKey: waitEndedIdempotencyKey(waitEntry.id),
      input: { data: { waitKind: "session", waitRef: SESSION_B, outcome: "ended" } },
    });
    const text = textOf(ctx.delivered[0]);
    expect(text).toContain("finished its turn.");
    expect(text).toContain('Its latest journal entry is waiting on task "T-coder-own": "Head sent to the check desk".');
    expect(text).not.toMatch(/finished(?! its turn)/);
    expect(text).not.toContain("raw note text");

    // A second turn end spends nothing new: the wait woke once.
    await wakeSessionEndWaiters({ sessionKey: SESSION_B, outcome: "ended", label: "coder" }, deps);
    expect(ctx.delivered).toHaveLength(1);
  });

  it("on a turn end gives each waiter the session's entry on that waiter's own task, else its newest", async () => {
    const ctx = setup();
    const deps = {
      ...ctx.wakeDeps,
      latestJournalEntry: (key: string, taskId?: string) => latestOwnJournalEntry(key, ctx.db, taskId),
    };
    // The coder holds two tasks. It journalled the shared one before the lead waited on it (a later entry there would
    // supersede the wait), then moved on to its second; another session waits on neither.
    await ctx.write(SESSION_B, { taskId: "T-shared", status: "active", headline: "Shared task under way" });
    ctx.advance(1_000);
    await ctx.write(MANAGER, { taskId: "T-shared", status: "waiting", waitsOn: { kind: "session", ref: SESSION_B } });
    await ctx.write(SESSION_A, {
      taskId: "T-other-waiter",
      status: "waiting",
      waitsOn: { kind: "session", ref: SESSION_B },
    });
    ctx.advance(1_000);
    await ctx.write(SESSION_B, { taskId: "T-coder-second", status: "completed", headline: "Second task done" });

    await wakeSessionEndWaiters({ sessionKey: SESSION_B, outcome: "ended" }, deps);

    const toManager = textOf(ctx.delivered.find((item) => item.sessionKey === MANAGER));
    const toOther = textOf(ctx.delivered.find((item) => item.sessionKey === SESSION_A));
    expect(toManager).toContain('Its latest journal entry is active on task "T-shared": "Shared task under way".');
    expect(toManager).not.toContain("T-coder-second");
    expect(toOther).toContain('Its latest journal entry is completed on task "T-coder-second": "Second task done".');
  });

  it("on a turn end with no journal entry of the session's own says so", async () => {
    const ctx = setup();
    const deps = {
      ...ctx.wakeDeps,
      latestJournalEntry: (key: string, taskId?: string) => latestOwnJournalEntry(key, ctx.db, taskId),
    };
    await ctx.write(MANAGER, {
      taskId: "T-lead-waits-silent",
      status: "waiting",
      waitsOn: { kind: "session", ref: SESSION_B },
    });

    await wakeSessionEndWaiters({ sessionKey: SESSION_B, outcome: "ended" }, deps);

    expect(textOf(ctx.delivered[0])).toContain(
      "finished its turn. It has no journal entry of its own, so this does not say its work is done.",
    );
  });

  it("marks a harness's turn end as without owner authority, and no other end of a wait", async () => {
    for (const outcome of ["ended", "died", "closed"] as const) {
      const ctx = setup();
      await ctx.write(MANAGER, {
        taskId: `T-wait-${outcome}`,
        status: "waiting",
        waitsOn: { kind: "session", ref: SESSION_B },
      });
      await wakeSessionEndWaiters({ sessionKey: SESSION_B, outcome }, ctx.wakeDeps);
      const input = ctx.delivered[0]?.input;
      const data = input?.kind === "system" ? input.data : undefined;
      expect(data?.outcome).toBe(outcome);
      expect(data?.ownerAuthorityWithheld).toBe(outcome === "ended" ? true : undefined);
      ctx.db.close();
      activeDb = null;
    }
  });

  it("wakes only waits written before writtenBefore", async () => {
    const ctx = setup();
    await ctx.write(MANAGER, { taskId: "T-old-wait", status: "waiting", waitsOn: { kind: "session", ref: SESSION_B } });
    const endedAt = T0 + 500;
    ctx.advance(1_000);
    await ctx.write(SESSION_A, {
      taskId: "T-new-wait",
      status: "waiting",
      waitsOn: { kind: "session", ref: SESSION_B },
    });

    const result = await wakeSessionEndWaiters(
      { sessionKey: SESSION_B, outcome: "ended", writtenBefore: endedAt },
      ctx.wakeDeps,
    );

    expect(result).toEqual({ matched: 1, woken: 1 });
    expect(ctx.delivered.map((item) => item.sessionKey)).toEqual([MANAGER]);
  });
});

describe("report wakes and error isolation (S4 contract)", () => {
  it("wakes live report subscribers within 24 h and skips stale ones past REPORT_WAIT_MS", async () => {
    const ctx = setup();
    const waitEntry = await ctx.write(SESSION_A, {
      taskId: "T-report",
      status: "waiting",
      headline: "Waiting for steady-block report",
      waitsOn: { kind: "report", ref: "steady-block" },
    });

    const fresh = await wakeWaiters(
      {
        kind: "report",
        ref: "steady-block",
        text: "Steady-block report steady-blocks-1.txt landed (2048 bytes, 3 blocks).",
        data: { fileName: "steady-blocks-1.txt", bytes: 2048, blockCount: 3 },
      },
      ctx.wakeDeps,
    );
    expect(fresh).toEqual({ matched: 1, woken: 1 });
    expect(ctx.delivered[0]).toMatchObject({
      sessionKey: SESSION_A,
      idempotencyKey: waitEndedIdempotencyKey(waitEntry.id),
      input: {
        type: WAIT_ENDED_SYSTEM_ENTRY_TYPE,
        data: {
          source: "journal-wait",
          waitKind: "report",
          waitRef: "steady-block",
          fileName: "steady-blocks-1.txt",
          bytes: 2048,
          blockCount: 3,
        },
      },
    });

    // Past 24 h (REPORT_WAIT_MS), the subscriber is stale so matched is 0 (S4 falls back to reportOwner).
    ctx.advance(REPORT_WAIT_MS);
    const stale = await wakeWaiters(
      {
        kind: "report",
        ref: "steady-block",
        text: "Steady-block report steady-blocks-2.txt landed (1024 bytes, 1 block).",
      },
      ctx.wakeDeps,
    );
    expect(stale).toEqual({ matched: 0, woken: 0 });
  });

  it("isolates a delivery failure on one subscriber so other subscribers still wake", async () => {
    const ctx = setup();
    await ctx.write(SESSION_A, {
      taskId: "T-sub-1",
      status: "waiting",
      waitsOn: { kind: "report", ref: "steady-block" },
    });
    await ctx.write(SESSION_B, {
      taskId: "T-sub-2",
      status: "waiting",
      waitsOn: { kind: "report", ref: "steady-block" },
    });

    let calls = 0;
    const flakyDeps: WakeWaitersDeps = {
      ...ctx.wakeDeps,
      deliver: async (params) => {
        calls += 1;
        if (calls === 1) {
          throw new Error("queue temporarily unavailable");
        }
        ctx.delivered.push(params);
      },
    };
    const result = await wakeWaiters({ kind: "report", ref: "steady-block", text: "Report landed." }, flakyDeps);
    expect(result).toEqual({ matched: 2, woken: 1 });
    expect(ctx.delivered).toHaveLength(1);
  });
});

describe("index usage and cost on mai's shape", () => {
  it("uses idx_journal_entries_wait (never scans journal_entries) and touches zero non-matching sessions at 10k rows / 115 open waits", async () => {
    const ctx = setup();
    const { db } = ctx;

    // Seed mai's shape: 10,000 journal entries across 10,000 sessions, 115 open waits (100 unnamed + 15 named).
    db.exec("BEGIN IMMEDIATE");
    const insert = db.prepare(
      `INSERT INTO journal_entries
         (at, who, session_key, manager_key, root_key, status, task_id, note, idem_key, role, teams,
          kind, scale, urgency, arc, project, runtime, headline, wait_kind, wait_ref)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'worker', NULL, 'status', 'task', 'routine', NULL, 'proj-build', 0, ?, ?, ?)`,
    );
    for (let i = 0; i < 9_885; i += 1) {
      insert.run(
        T0 - (10_000 - i) * 1_000,
        `worker-${i}`,
        `agent:w:subagent:s-${i}`,
        MANAGER,
        ROOT_KEY,
        "completed",
        `T-done-${i}`,
        "done",
        null,
        null,
        null,
      );
    }
    for (let i = 0; i < 100; i += 1) {
      insert.run(
        T0 - (115 - i) * 1_000,
        `waiter-unnamed-${i}`,
        `agent:w:subagent:u-${i}`,
        MANAGER,
        ROOT_KEY,
        "waiting",
        `T-unnamed-${i}`,
        "waiting",
        "Unnamed wait",
        null,
        null,
      );
    }
    for (let i = 0; i < 15; i += 1) {
      const sessionKey = i === 0 ? SESSION_A : `agent:w:subagent:n-${i}`;
      ctx.live.add(sessionKey);
      insert.run(
        T0 - (15 - i) * 1_000,
        `waiter-named-${i}`,
        sessionKey,
        MANAGER,
        ROOT_KEY,
        "waiting",
        `T-named-${i}`,
        "waiting on gate",
        `Named wait ${i}`,
        "task",
        i === 0 ? "T-hot-target" : `T-other-${i}`,
      );
    }
    db.exec("COMMIT");

    // 1. Prove the SQLite query plan uses idx_journal_entries_wait and never scans journal_entries.
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT e.id, e.at, e.session_key, e.task_id, e.project, e.status, e.note, e.headline, e.wait_kind, e.wait_ref
           FROM (
             SELECT task_id, project, MAX(id) AS latest_wait_id
               FROM journal_entries INDEXED BY idx_journal_entries_wait
              WHERE wait_kind = ? AND wait_ref = ? AND runtime = 0 AND task_id IS NOT NULL AND project IS ?
              GROUP BY task_id, project
              ORDER BY latest_wait_id DESC
              LIMIT 200
           ) grouped
           JOIN journal_entries e ON e.id = grouped.latest_wait_id
          ORDER BY e.id DESC`,
      )
      .all("task", "T-hot-target", "proj-build") as Array<{ detail: string }>;
    const details = plan.map((row) => row.detail).join(" | ");
    expect(details).toContain("idx_journal_entries_wait");
    expect(details).not.toMatch(/\bSCAN journal_entries\b/);

    // 2. Non-matching ref does zero session lookups.
    ctx.liveChecks.length = 0;
    const tMiss = performance.now();
    const miss = await wakeWaiters(
      { kind: "task", ref: "T-nobody-waits-on", project: "proj-build", text: "Task completed." },
      ctx.wakeDeps,
    );
    const missMs = performance.now() - tMiss;
    expect(miss).toEqual({ matched: 0, woken: 0 });
    expect(ctx.liveChecks).toHaveLength(0);
    expect(missMs).toBeLessThan(200);

    // 3. Matching ref checks ONLY the one matching session, never the 10k others.
    const tHit = performance.now();
    const hit = await wakeWaiters(
      { kind: "task", ref: "T-hot-target", project: "proj-build", text: "Task T-hot-target ended." },
      ctx.wakeDeps,
    );
    const hitMs = performance.now() - tHit;
    expect(hit).toEqual({ matched: 1, woken: 1 });
    expect(ctx.liveChecks).toEqual([SESSION_A]);
    expect(hitMs).toBeLessThan(200);
  });
});

describe("time wait scheduling hook in notifyJournalWriteWaiters", () => {
  it("schedules a time wait on write and cancels superseded timers on a newer task write", async () => {
    const ctx = setup();
    const dueIso = new Date(T0 + HOUR).toISOString();
    const waitEntry = await ctx.write(SESSION_A, {
      taskId: "T-timer",
      status: "waiting",
      waitsOn: { kind: "time", ref: dueIso },
    });
    expect(ctx.scheduledTimes).toEqual([{ entryId: waitEntry.id, dueAtIso: dueIso, taskId: "T-timer" }]);

    const closeEntry = await ctx.write(SESSION_A, {
      taskId: "T-timer",
      status: "completed",
      note: "finished early",
    });
    expect(ctx.cancelledTasks).toContainEqual({ taskId: "T-timer", newerEntryId: closeEntry.id });
  });
});
