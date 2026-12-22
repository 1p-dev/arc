import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import { waitEndedIdempotencyKey } from "../agents/wait-wakes.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { ARC, arcServiceDeps, memoryJournal } from "../journal/journal.test-helpers.js";
import { latestOwnJournalEntry } from "../journal/last-entry.js";
import { readOpenSessionWaits } from "../journal/open-waits.js";
import { appendJournalEntry } from "../journal/service.js";
import { findOpenWaitSubscribers } from "../journal/wait-subscribers.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import {
  recheckSessionWaitsAtBoot,
  runSessionWaitBootCheck,
  SESSION_WAIT_BOOT_CHECK_DELAY_MS,
  SESSION_WAIT_BOOT_CHECK_LIMIT,
  SESSION_WAIT_BOOT_CHECK_MAX_AGE_MS,
  type SessionWaitBootCheckDeps,
} from "./session-wait-boot-check.js";
import { wakeSessionEndWaiters, type WakeWaitersDeps } from "./wait-wakes.js";

/**
 * The one boot pass over open session waits whose session ended while nothing could wake them: what it
 * wakes and why, that it does nothing with no open waits, that it stays off the boot path, and that a wait wakes at
 * most once across a turn end, a restart and the pass, through the real session-input queue's keys.
 */

const T0 = Date.parse("2026-12-21T10:00:00Z");
const LEAD = ARC.manager.sessionKey;
const CODER = ARC.worker2.sessionKey;

type Row = NonNullable<ReturnType<SessionWaitBootCheckDeps["readSession"]>["row"]>;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  vi.useRealTimers();
});

function journal() {
  const { db, store } = memoryJournal();
  cleanups.push(() => db.close());
  let clock = T0;
  const serviceDeps = arcServiceDeps(store, () => clock);
  async function write(sessionKey: string, raw: Record<string, unknown>) {
    const result = await appendJournalEntry(
      {
        sessionKey,
        raw: { kind: "status", scale: "task", urgency: "routine", status: "active", note: "n", ...raw },
        idemKey: null,
      },
      serviceDeps,
    );
    if (!result.ok) {
      throw new Error(result.message);
    }
    return result;
  }
  return { db, write, now: () => clock, advance: (ms: number) => (clock += ms) };
}

function wakeDeps(db: DatabaseSync, now: () => number, deliver: WakeWaitersDeps["deliver"]): WakeWaitersDeps {
  return {
    now,
    canonicalSessionKey: (key) => key.trim(),
    findSubscribers: (params) => findOpenWaitSubscribers(db, params),
    isSessionLive: () => true,
    latestJournalEntry: (key) => latestOwnJournalEntry(key, db),
    deliver,
  };
}

function checkDeps(params: {
  db: DatabaseSync;
  now: () => number;
  rows: Record<string, Row | undefined>;
  deliver: WakeWaitersDeps["deliver"];
  trashed?: Set<string>;
}): SessionWaitBootCheckDeps & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    now: params.now,
    readOpenWaits: (opts) => readOpenSessionWaits(params.db, opts),
    readSession: (ref) => {
      reads.push(ref);
      return { canonicalKey: ref, row: params.rows[ref] };
    },
    isTrashed: (key) => params.trashed?.has(key) ?? false,
    isHarness: (_key, row) => Boolean(row.acp),
    wake: (wake) => wakeSessionEndWaiters(wake, wakeDeps(params.db, params.now, params.deliver)),
  };
}

const HARNESS_ACP = { agent: "claude" } as Row["acp"];

describe("recheckSessionWaitsAtBoot", () => {
  it("does nothing at all when there are no open session waits", async () => {
    const j = journal();
    // Other entries, and a wait on a task, are not session waits.
    await j.write(LEAD, { taskId: "T-a", status: "active" });
    await j.write(LEAD, { taskId: "T-b", status: "waiting", waitsOn: { kind: "task", ref: "T-x" } });
    const deliver = vi.fn(async () => {});
    const wake = vi.fn();
    const deps = { ...checkDeps({ db: j.db, now: j.now, rows: {}, deliver }), wake };

    const summary = await recheckSessionWaitsAtBoot(deps);

    expect(summary).toEqual({ waits: 0, ended: 0, woken: 0 });
    expect(deps.reads).toEqual([]);
    expect(wake).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("reads one bounded window: at most 200 waits from the last 7 days", async () => {
    const readOpenWaits = vi.fn(() => []);
    await recheckSessionWaitsAtBoot({
      now: () => T0,
      readOpenWaits,
      readSession: () => ({ canonicalKey: "", row: undefined }),
      isTrashed: () => false,
      isHarness: () => false,
      wake: vi.fn(),
    });
    expect(readOpenWaits).toHaveBeenCalledTimes(1);
    expect(readOpenWaits).toHaveBeenCalledWith({ nowMs: T0, maxAgeMs: 7 * 24 * 60 * 60_000, limit: 200 });
    expect(SESSION_WAIT_BOOT_CHECK_LIMIT).toBe(200);
    expect(SESSION_WAIT_BOOT_CHECK_MAX_AGE_MS).toBe(7 * 24 * 60 * 60_000);
  });

  it("wakes a wait on a harness whose turn ended after the wait, and not one written after that end", async () => {
    const j = journal();
    const before = await j.write(LEAD, {
      taskId: "T-lead",
      status: "waiting",
      waitsOn: { kind: "session", ref: CODER },
    });
    j.advance(1_000);
    const endedAt = j.now();
    j.advance(1_000);
    await j.write(ARC.worker1.sessionKey, {
      taskId: "T-later",
      status: "waiting",
      waitsOn: { kind: "session", ref: CODER },
    });
    const delivered: DeliverSessionInputParams[] = [];
    const deps = checkDeps({
      db: j.db,
      now: j.now,
      rows: { [CODER]: { acp: HARNESS_ACP, status: "done", endedAt, label: "coder" } },
      deliver: async (params) => {
        delivered.push(params);
      },
    });

    const summary = await recheckSessionWaitsAtBoot(deps);

    expect(summary).toEqual({ waits: 2, ended: 1, woken: 1 });
    // One row read for two waits on the same session.
    expect(deps.reads).toEqual([CODER]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      sessionKey: LEAD,
      idempotencyKey: waitEndedIdempotencyKey(before.id),
      input: { data: { outcome: "ended", waitRef: CODER } },
    });
    expect(delivered[0]?.input.kind === "system" ? delivered[0].input.text : "").toContain("finished its turn.");
  });

  it("wakes as a death a harness whose run failed or timed out, and as a close a trashed session", async () => {
    const j = journal();
    const failed = "agent:claude:acp:failed";
    const timedOut = "agent:claude:acp:timed-out";
    const gone = "agent:main:subagent:trashed";
    for (const [task, ref] of [
      ["T-f", failed],
      ["T-t", timedOut],
      ["T-g", gone],
    ] as const) {
      await j.write(LEAD, { taskId: task, status: "blocked", waitsOn: { kind: "session", ref } });
    }
    j.advance(1_000);
    const wake = vi.fn(async () => ({ matched: 1, woken: 1 }));
    const deps = {
      ...checkDeps({
        db: j.db,
        now: j.now,
        rows: {
          [failed]: { acp: HARNESS_ACP, status: "failed", endedAt: j.now() },
          [timedOut]: { acp: HARNESS_ACP, status: "timeout", endedAt: j.now() },
          [gone]: { sessionId: "s-gone" },
        },
        deliver: async () => {},
        trashed: new Set([gone]),
      }),
      wake,
    };

    const summary = await recheckSessionWaitsAtBoot(deps);

    expect(summary).toEqual({ waits: 3, ended: 3, woken: 3 });
    expect(wake).toHaveBeenCalledWith({
      sessionKey: failed,
      outcome: "died",
      died: "run-failed",
      writtenBefore: j.now(),
    });
    expect(wake).toHaveBeenCalledWith({
      sessionKey: timedOut,
      outcome: "died",
      died: "timed-out",
      writtenBefore: j.now(),
    });
    expect(wake).toHaveBeenCalledWith({ sessionKey: gone, outcome: "closed" });
  });

  it("leaves alone a running, stopped or cooling harness, a non-harness session, and a session with no row", async () => {
    const j = journal();
    const refs = {
      running: "agent:claude:acp:running",
      killed: "agent:claude:acp:killed",
      waiting: "agent:claude:acp:cooling",
      noEnd: "agent:claude:acp:no-end",
      plain: "agent:main:subagent:plain",
      missing: "agent:main:subagent:missing",
    };
    for (const [name, ref] of Object.entries(refs)) {
      await j.write(LEAD, { taskId: `T-${name}`, status: "waiting", waitsOn: { kind: "session", ref } });
    }
    j.advance(1_000);
    const wake = vi.fn();
    const deps = {
      ...checkDeps({
        db: j.db,
        now: j.now,
        rows: {
          [refs.running]: { acp: HARNESS_ACP, status: "running" },
          [refs.killed]: { acp: HARNESS_ACP, status: "killed", endedAt: j.now() },
          [refs.waiting]: { acp: HARNESS_ACP, status: "waiting", endedAt: j.now() },
          [refs.noEnd]: { acp: HARNESS_ACP, status: "done" },
          [refs.plain]: { status: "done", endedAt: j.now() },
        },
        deliver: async () => {},
      }),
      wake,
    };

    const summary = await recheckSessionWaitsAtBoot(deps);

    expect(summary).toEqual({ waits: 6, ended: 0, woken: 0 });
    expect(wake).not.toHaveBeenCalled();
  });

  it("never throws: a failed read or wake is logged and the pass goes on", async () => {
    await expect(
      recheckSessionWaitsAtBoot({
        now: () => T0,
        readOpenWaits: () => {
          throw new Error("db locked");
        },
        readSession: () => ({ canonicalKey: "", row: undefined }),
        isTrashed: () => false,
        isHarness: () => true,
        wake: vi.fn(),
      }),
    ).resolves.toEqual({ waits: 0, ended: 0, woken: 0 });

    const wake = vi
      .fn<SessionWaitBootCheckDeps["wake"]>()
      .mockRejectedValueOnce(new Error("queue down"))
      .mockResolvedValueOnce({ matched: 1, woken: 1 });
    const summary = await recheckSessionWaitsAtBoot({
      now: () => T0,
      readOpenWaits: () => [
        { entryId: 2, at: T0 - 10, sessionKey: LEAD, ref: "agent:claude:acp:a" },
        { entryId: 1, at: T0 - 20, sessionKey: LEAD, ref: "agent:claude:acp:b" },
      ],
      readSession: (ref) => ({ canonicalKey: ref, row: { acp: HARNESS_ACP, status: "done", endedAt: T0 } }),
      isTrashed: () => false,
      isHarness: () => true,
      wake,
    });
    expect(wake).toHaveBeenCalledTimes(2);
    expect(summary).toEqual({ waits: 2, ended: 2, woken: 1 });
  });
});

describe("at most once across a turn end, a restart and the boot pass (real session-input queue)", () => {
  function playerOneDbFile() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-session-wait-boot-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "1p.db");
    const open = () => {
      const db = new (requireNodeSqlite().DatabaseSync)(file);
      migratePlayerOneDb(db);
      return { db, queue: createSessionInputQueueStore(db) };
    };
    return open;
  }

  async function harnessWaitScenario() {
    const j = journal();
    const wait = await j.write(LEAD, { taskId: "T-lead", status: "waiting", waitsOn: { kind: "session", ref: CODER } });
    j.advance(1_000);
    const row: Row = { acp: HARNESS_ACP, status: "done", endedAt: j.now(), label: "coder" };
    j.advance(1_000);
    return { j, wait, row };
  }

  function enqueueInto(queue: ReturnType<typeof createSessionInputQueueStore>, now: () => number) {
    const results: string[] = [];
    const deliver: WakeWaitersDeps["deliver"] = async (params) => {
      results.push(queue.enqueue(params, { now: now() }).status);
    };
    return { deliver, results };
  }

  it("a turn-end wake queued before the restart is not queued again by the boot pass", async () => {
    const open = playerOneDbFile();
    const { j, wait, row } = await harnessWaitScenario();

    // Before the restart: the turn's end wakes the lead; the wake is queued, not yet run.
    const first = open();
    const live = enqueueInto(first.queue, j.now);
    await wakeSessionEndWaiters(
      { sessionKey: CODER, outcome: "ended", label: "coder" },
      wakeDeps(j.db, j.now, live.deliver),
    );
    expect(live.results).toEqual(["queued"]);
    first.db.close();

    // After the restart: a new process, the same 1p.db, then the boot pass.
    const second = open();
    cleanups.push(() => second.db.close());
    const boot = enqueueInto(second.queue, j.now);
    await recheckSessionWaitsAtBoot(checkDeps({ db: j.db, now: j.now, rows: { [CODER]: row }, deliver: boot.deliver }));

    expect(boot.results).toEqual(["duplicate"]);
    expect(second.queue.countQueued(LEAD)).toBe(1);
    const queued = second.db
      .prepare("SELECT idempotency_key FROM session_input_queue WHERE session_key = ?")
      .all(LEAD) as Array<{ idempotency_key: string }>;
    expect(queued.map((r) => r.idempotency_key)).toEqual([waitEndedIdempotencyKey(wait.id)]);
  });

  it("a turn-end wake already delivered before the restart is refused by its receipt", async () => {
    const open = playerOneDbFile();
    const { j, row } = await harnessWaitScenario();

    const first = open();
    const live = enqueueInto(first.queue, j.now);
    await wakeSessionEndWaiters({ sessionKey: CODER, outcome: "ended" }, wakeDeps(j.db, j.now, live.deliver));
    // The lead's queue ran it: claimed and finished, leaving a receipt.
    const [claimed] = first.queue.claimReadyHeads({ owner: "o1", now: j.now(), leaseMs: 60_000, limit: 10 });
    expect(claimed).toBeDefined();
    first.queue.finish({
      deliveryId: claimed.deliveryId,
      owner: "o1",
      sessionKey: LEAD,
      idempotencyKey: claimed.idempotencyKey,
      outcome: "processed",
      now: j.now(),
    });
    expect(first.queue.countQueued(LEAD)).toBe(0);
    first.db.close();

    const second = open();
    cleanups.push(() => second.db.close());
    const boot = enqueueInto(second.queue, j.now);
    await recheckSessionWaitsAtBoot(checkDeps({ db: j.db, now: j.now, rows: { [CODER]: row }, deliver: boot.deliver }));

    expect(boot.results).toEqual(["processed"]);
    expect(second.queue.countQueued(LEAD)).toBe(0);
  });

  it("a turn end the restart cut off before its wake is woken once by the boot pass, and once only", async () => {
    const open = playerOneDbFile();
    const { j, wait, row } = await harnessWaitScenario();
    // The turn ended, then the gateway went down before the wake was queued: nothing in 1p.db.
    const db = open();
    cleanups.push(() => db.db.close());
    const boot = enqueueInto(db.queue, j.now);
    const deps = checkDeps({ db: j.db, now: j.now, rows: { [CODER]: row }, deliver: boot.deliver });

    await recheckSessionWaitsAtBoot(deps);
    await recheckSessionWaitsAtBoot(deps);

    expect(boot.results).toEqual(["queued", "duplicate"]);
    const queued = db.db
      .prepare("SELECT idempotency_key FROM session_input_queue WHERE session_key = ?")
      .all(LEAD) as Array<{ idempotency_key: string }>;
    expect(queued.map((r) => r.idempotency_key)).toEqual([waitEndedIdempotencyKey(wait.id)]);
  });
});

describe("runSessionWaitBootCheck", () => {
  it("runs only after the boot window clears and a further minute, once", async () => {
    vi.useFakeTimers();
    let windowCleared!: () => void;
    const windowWait = new Promise<void>((resolve) => {
      windowCleared = resolve;
    });
    const readOpenWaits = vi.fn(() => []);
    const deps: SessionWaitBootCheckDeps = {
      now: () => T0,
      readOpenWaits,
      readSession: () => ({ canonicalKey: "", row: undefined }),
      isTrashed: () => false,
      isHarness: () => false,
      wake: vi.fn(),
    };
    const done = runSessionWaitBootCheck(new AbortController().signal, { waitForBootWindow: () => windowWait, deps });

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(readOpenWaits).not.toHaveBeenCalled();

    windowCleared();
    await vi.advanceTimersByTimeAsync(SESSION_WAIT_BOOT_CHECK_DELAY_MS - 1);
    expect(readOpenWaits).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(done).resolves.toEqual({ waits: 0, ended: 0, woken: 0 });
    expect(readOpenWaits).toHaveBeenCalledTimes(1);
    expect(SESSION_WAIT_BOOT_CHECK_DELAY_MS).toBe(60_000);
  });

  it("does not run when the gateway closes first", async () => {
    vi.useFakeTimers();
    const readOpenWaits = vi.fn(() => []);
    const controller = new AbortController();
    const done = runSessionWaitBootCheck(controller.signal, {
      waitForBootWindow: async () => {},
      deps: {
        now: () => T0,
        readOpenWaits,
        readSession: () => ({ canonicalKey: "", row: undefined }),
        isTrashed: () => false,
        isHarness: () => false,
        wake: vi.fn(),
      },
    });
    await vi.advanceTimersByTimeAsync(10_000);
    controller.abort();
    await expect(done).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(SESSION_WAIT_BOOT_CHECK_DELAY_MS);
    expect(readOpenWaits).not.toHaveBeenCalled();
  });
});
