import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionStore } from "../config/sessions.js";
import type { GatewayRequestHandlerOptions } from "../gateway/server-methods/types.js";
import {
  boardStageOf,
  clearJournalBoardDayCache,
  defaultFilterLiveSessions,
  type JournalBoardDayWindow,
  parseJournalBoardParams,
  readJournalBoard,
} from "./board-read.js";
import { entry, memoryJournal, PROJECTS, seedRows } from "./journal.test-helpers.js";
import { createJournalHandlers, JOURNAL_RPC_METHODS } from "./rpc.js";

const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;

/** Seven contiguous UTC days ending at 2026-12-29T00:00:00Z (today = 2026-12-28). */
function makeSevenDays(): { days: JournalBoardDayWindow[]; todayStart: number; now: number } {
  const todayStart = Date.UTC(2026, 11, 28, 0, 0, 0);
  const days: JournalBoardDayWindow[] = [];
  for (let offset = -6; offset <= 0; offset += 1) {
    const startMs = todayStart + offset * DAY_MS;
    const d = new Date(startMs);
    days.push({
      key: d.toISOString().slice(0, 10),
      startMs,
      endMs: startMs + DAY_MS,
    });
  }
  return { days, todayStart, now: todayStart + 14 * HOUR_MS };
}

describe("boardStageOf", () => {
  it("classifies Checking strictly as waiting on run, report, or review (not question/session/time/lock)", () => {
    expect(boardStageOf("active", null)).toBe("working");
    expect(boardStageOf("waiting", "run")).toBe("checking");
    expect(boardStageOf("waiting", "report")).toBe("checking");
    expect(boardStageOf("waiting", "review")).toBe("checking");
    expect(boardStageOf("waiting", "question")).toBe("waiting");
    expect(boardStageOf("waiting", "session")).toBe("waiting");
    expect(boardStageOf("waiting", "time")).toBe("waiting");
    expect(boardStageOf("waiting", "lock")).toBe("waiting");
    expect(boardStageOf("blocked", "run")).toBe("waiting");
    expect(boardStageOf("completed", null)).toBe("terminal");
    expect(boardStageOf("failed", null)).toBe("terminal");
    expect(boardStageOf("stopped", null)).toBe("terminal");
  });
});

describe("parseJournalBoardParams", () => {
  it("validates days bounds, span, monotonicity, and limits", () => {
    const { days } = makeSevenDays();
    expect(parseJournalBoardParams({ days }).ok).toBe(true);
    expect(parseJournalBoardParams({ days: [] }).ok).toBe(false);
    expect(parseJournalBoardParams({ days: [...days, days[0]] }).ok).toBe(false);
    expect(parseJournalBoardParams({ days: [{ key: "bad", startMs: 0, endMs: 1_000 }] }).ok).toBe(false);
    expect(parseJournalBoardParams({ days, openLimit: 201 }).ok).toBe(false);
    expect(parseJournalBoardParams({ days, doneLimit: 51 }).ok).toBe(false);
    expect(parseJournalBoardParams({ days, openMaxAgeHours: 200 }).ok).toBe(false);
  });
});

describe("readJournalBoard", () => {
  beforeEach(() => {
    clearJournalBoardDayCache();
  });

  it("excludes a task finished today and then reopened today from Done today and today's completed bar", async () => {
    const { db, store } = memoryJournal();
    const { days, todayStart, now } = makeSevenDays();

    // Task A: started, completed, then REOPENED today -> must be Open only, NOT Done today.
    await store.append(entry({ at: todayStart + HOUR_MS, taskId: "task-reopened", status: "active", note: "Started" }));
    await store.append(
      entry({ at: todayStart + 2 * HOUR_MS, taskId: "task-reopened", status: "completed", note: "Done" }),
    );
    await store.append(
      entry({ at: todayStart + 3 * HOUR_MS, taskId: "task-reopened", status: "active", note: "Reopened for fix" }),
    );

    // Task B: started and completed today -> counts in Done today.
    await store.append(entry({ at: todayStart + HOUR_MS, taskId: "task-done", status: "active", note: "Working" }));
    await store.append(
      entry({ at: todayStart + 4 * HOUR_MS, taskId: "task-done", status: "completed", note: "Finished" }),
    );

    const parsed = parseJournalBoardParams({ days, project: PROJECTS.build.id }, (id) => id);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }

    const res = await readJournalBoard(parsed.value, {
      db,
      now: () => now,
      filterLiveSessions: (keys) => new Set(keys),
    });

    expect(res.open.map((card) => card.taskId)).toEqual(["task-reopened"]);
    expect(res.doneTodayTotal).toBe(1);
    expect(res.doneToday.map((card) => card.taskId)).toEqual(["task-done"]);
    const todayBar = res.sevenDays[res.sevenDays.length - 1];
    expect(todayBar.completed).toBe(1);
    // Moves today: task-reopened appeared (+1), completed (0), reopened (+1); task-done appeared (+1), completed (0) => 3.
    expect(todayBar.moves).toBe(3);
  });

  it("counts moves strictly on visible transitions (not wait_ref changes, not completions) and past-day done by last entry of that day", async () => {
    const { db, store } = memoryJournal();
    const { days, todayStart, now } = makeSevenDays();
    const yesterday = todayStart - DAY_MS;

    // Seed an earlier row 10 days ago so retention covers all 7 days.
    await store.append(entry({ at: todayStart - 10 * DAY_MS, taskId: "older", status: "completed", note: "Old" }));

    // Yesterday task 1:
    //   active (+1 appear)
    //   -> waiting(time, ref1) (+1 begin wait)
    //   -> waiting(time, ref2) (0: wait_ref change alone is NO move)
    //   -> waiting(run, whk_1) (+1 to Checking)
    //   -> active (+1 back from Checking)
    //   -> completed (0 move; last entry of yesterday is completed -> +1 completed)
    await store.append(entry({ at: yesterday + HOUR_MS, taskId: "y-1", status: "active", note: "Start" }));
    await store.append(
      entry({
        at: yesterday + 2 * HOUR_MS,
        taskId: "y-1",
        status: "waiting",
        waitsOn: { kind: "time", ref: new Date(yesterday + 4 * HOUR_MS).toISOString() },
        note: "Wait 1",
      }),
    );
    await store.append(
      entry({
        at: yesterday + 3 * HOUR_MS,
        taskId: "y-1",
        status: "waiting",
        waitsOn: { kind: "time", ref: new Date(yesterday + 5 * HOUR_MS).toISOString() },
        note: "Wait 2 ref change only",
      }),
    );
    await store.append(
      entry({
        at: yesterday + 4 * HOUR_MS,
        taskId: "y-1",
        status: "waiting",
        waitsOn: { kind: "run", ref: "whk_abcdef01" },
        note: "Test run",
      }),
    );
    await store.append(entry({ at: yesterday + 5 * HOUR_MS, taskId: "y-1", status: "active", note: "Fixing" }));
    await store.append(entry({ at: yesterday + 6 * HOUR_MS, taskId: "y-1", status: "completed", note: "Shipped" }));

    // Yesterday task 2: completed then reopened the SAME day -> last entry of yesterday is active -> completed = 0.
    await store.append(entry({ at: yesterday + HOUR_MS, taskId: "y-2", status: "active", note: "Start 2" }));
    await store.append(entry({ at: yesterday + 2 * HOUR_MS, taskId: "y-2", status: "completed", note: "Done 2" }));
    await store.append(entry({ at: yesterday + 3 * HOUR_MS, taskId: "y-2", status: "active", note: "Reopened 2" }));

    const parsed = parseJournalBoardParams({ days, project: PROJECTS.build.id }, (id) => id);
    if (!parsed.ok) {
      throw new Error(parsed.message);
    }

    const yieldSpy = vi.fn(async () => {});
    const first = await readJournalBoard(parsed.value, {
      db,
      now: () => now,
      filterLiveSessions: (keys) => new Set(keys),
      yieldBetweenDays: yieldSpy,
    });
    expect(first.cacheHit).toBe(false);
    // 6 uncached finished days -> yields BEFORE each one (6 times).
    expect(yieldSpy).toHaveBeenCalledTimes(6);

    const yesterdayBar = first.sevenDays[5];
    // y-1 moves: appear(1) + wait(1) + ref-only(0) + checking(1) + back(1) + complete(0) = 4
    // y-2 moves: appear(1) + complete(0) + reopen(1) = 2
    expect(yesterdayBar).toEqual({
      key: days[5].key,
      moves: 6,
      completed: 1,
      partial: false,
    });

    // Second call uses the in-memory finished-day cache (0 yields, cacheHit: true).
    yieldSpy.mockClear();
    const second = await readJournalBoard(parsed.value, {
      db,
      now: () => now,
      filterLiveSessions: (keys) => new Set(keys),
      yieldBetweenDays: yieldSpy,
    });
    expect(second.cacheHit).toBe(true);
    expect(yieldSpy).not.toHaveBeenCalled();
    expect(second.sevenDays[5]).toEqual(yesterdayBar);
  });

  it("filters open cards by alive chat (holderEnded), 24 h age cap, future time-wait keep, and live-run keep", async () => {
    const { db, store } = memoryJournal();
    const { days, now } = makeSevenDays();

    // 1. Fresh active task on an ALIVE chat -> kept.
    await store.append(
      entry({ at: now - 2 * HOUR_MS, taskId: "alive-fresh", sessionKey: "agent:a:1", status: "active", note: "ok" }),
    );
    // 2. Fresh active task on a DEAD chat -> dropped by holderEnded.
    await store.append(
      entry({ at: now - HOUR_MS, taskId: "dead-chat", sessionKey: "agent:dead:1", status: "active", note: "gone" }),
    );
    // 3. Stale (>24 h) active task on an idle alive chat -> dropped by 24 h age cap.
    await store.append(
      entry({ at: now - 30 * HOUR_MS, taskId: "stale-idle", sessionKey: "agent:a:2", status: "active", note: "old" }),
    );
    // 4. Stale (>24 h) active task whose chat IS currently executing -> kept!
    await store.append(
      entry({
        at: now - 30 * HOUR_MS,
        taskId: "stale-running",
        sessionKey: "agent:running:1",
        status: "active",
        note: "long run",
      }),
    );
    // 5. Stale (>24 h) waiting task with a FUTURE time wait -> kept!
    await store.append(
      entry({
        at: now - 36 * HOUR_MS,
        taskId: "future-wait",
        sessionKey: "agent:a:3",
        status: "waiting",
        waitsOn: { kind: "time", ref: new Date(now + 4 * HOUR_MS).toISOString() },
        note: "Waiting until later",
      }),
    );
    // 6. Stale (>24 h) waiting task with a PAST time wait -> dropped.
    await store.append(
      entry({
        at: now - 36 * HOUR_MS,
        taskId: "past-wait",
        sessionKey: "agent:a:4",
        status: "waiting",
        waitsOn: { kind: "time", ref: new Date(now - 2 * HOUR_MS).toISOString() },
        note: "Expired",
      }),
    );

    const parsed = parseJournalBoardParams({ days, project: PROJECTS.build.id }, (id) => id);
    if (!parsed.ok) {
      throw new Error(parsed.message);
    }

    const res = await readJournalBoard(parsed.value, {
      db,
      now: () => now,
      filterLiveSessions: (keys) => new Set(keys.filter((k) => !k.startsWith("agent:dead:"))),
      activeSessionKeys: () => ["agent:running:1"],
    });

    expect(res.open.map((card) => card.taskId).toSorted()).toEqual(["alive-fresh", "future-wait", "stale-running"]);
    expect(res.openTotal).toBe(3);
    expect(res.openTruncated).toBe(false);
  });

  it("returns null bars before journal retention and partial: true on the oldest boundary day", async () => {
    const { db, store } = memoryJournal();
    const { days, todayStart, now } = makeSevenDays();

    // Oldest row is midday 2 days ago (index 4).
    const twoDaysAgoMidday = todayStart - 2 * DAY_MS + 12 * HOUR_MS;
    await store.append(entry({ at: twoDaysAgoMidday, taskId: "first", status: "active", note: "Started" }));
    await store.append(entry({ at: twoDaysAgoMidday + HOUR_MS, taskId: "first", status: "completed", note: "Done" }));

    const parsed = parseJournalBoardParams({ days, project: PROJECTS.build.id }, (id) => id);
    if (!parsed.ok) {
      throw new Error(parsed.message);
    }

    const res = await readJournalBoard(parsed.value, {
      db,
      now: () => now,
      filterLiveSessions: (keys) => new Set(keys),
    });

    // Days 0..3 ended before oldest row -> null bars.
    for (let i = 0; i <= 3; i += 1) {
      expect(res.sevenDays[i]).toEqual({ key: days[i].key, moves: null, completed: null, partial: false });
    }
    // Day 4 contains the oldest row -> partial: true with real counts.
    expect(res.sevenDays[4]).toEqual({ key: days[4].key, moves: 1, completed: 1, partial: true });
    // Day 5 is fully covered -> exact 0/0.
    expect(res.sevenDays[5]).toEqual({ key: days[5].key, moves: 0, completed: 0, partial: false });
  });

  it("handles realistic volume (10k rows across 7 days) cleanly via journal.board RPC", async () => {
    const { db } = memoryJournal();
    const { days, todayStart, now } = makeSevenDays();

    seedRows(db, 10_000, (index) => {
      const dayOffset = index % 7;
      const taskNum = Math.floor(index / 4);
      const step = index % 4;
      const status = step === 0 ? "active" : step === 1 ? "waiting" : step === 2 ? "active" : "completed";
      return {
        at: todayStart - (6 - dayOffset) * DAY_MS + (index % 40_000) * 1_000,
        taskId: `t-${taskNum}`,
        sessionKey: `agent:w:s-${taskNum % 40}`,
        status,
        note: `Step ${step}`,
        project: PROJECTS.build.id,
      };
    });

    const handlers = createJournalHandlers(undefined, () => ({
      db,
      now: () => now,
      resolveProject: (id) => id,
      filterLiveSessions: (keys) => new Set(keys),
      activeSessionKeys: () => [],
    }));

    let coldRes: { ok: boolean; payload?: unknown } = { ok: false };
    await handlers[JOURNAL_RPC_METHODS.board]({
      params: { days, project: PROJECTS.build.id, openLimit: 80, doneLimit: 20 },
      respond: (ok: boolean, payload?: unknown) => {
        coldRes = { ok, payload };
      },
      client: null,
      context: {},
    } as unknown as GatewayRequestHandlerOptions);
    expect(coldRes.ok).toBe(true);
    expect((coldRes.payload as { cacheHit: boolean; doneToday: unknown[] }).cacheHit).toBe(false);
    expect((coldRes.payload as { doneToday: unknown[] }).doneToday.length).toBeLessThanOrEqual(20);

    const warmStart = performance.now();
    let warmRes: { ok: boolean; payload?: unknown } = { ok: false };
    await handlers[JOURNAL_RPC_METHODS.board]({
      params: { days, project: PROJECTS.build.id, openLimit: 80, doneLimit: 20 },
      respond: (ok: boolean, payload?: unknown) => {
        warmRes = { ok, payload };
      },
      client: null,
      context: {},
    } as unknown as GatewayRequestHandlerOptions);
    const warmMs = performance.now() - warmStart;
    expect(warmRes.ok).toBe(true);
    expect((warmRes.payload as { cacheHit: boolean }).cacheHit).toBe(true);
    expect(warmMs).toBeLessThan(250);
  });

  it("excludes scheduled cron runs and cron sessions from open cards, Done today, and 7-day bars", async () => {
    const { db, store } = memoryJournal();
    const { days, todayStart, now } = makeSevenDays();
    const yesterday = todayStart - DAY_MS;

    // Cron run and cron job session write active then completed today and yesterday.
    await store.append(
      entry({
        at: yesterday + HOUR_MS,
        taskId: "cron-past",
        sessionKey: "agent:main:cron:nightly:run:r1",
        status: "active",
        note: "Nightly run started",
      }),
    );
    await store.append(
      entry({
        at: yesterday + 2 * HOUR_MS,
        taskId: "cron-past",
        sessionKey: "agent:main:cron:nightly:run:r1",
        status: "completed",
        note: "Nightly run finished",
      }),
    );
    await store.append(
      entry({
        at: todayStart + HOUR_MS,
        taskId: "cron-today-done",
        sessionKey: "agent:main:cron:nightly:run:r2",
        status: "active",
        note: "Scheduled run started",
      }),
    );
    await store.append(
      entry({
        at: todayStart + 2 * HOUR_MS,
        taskId: "cron-today-done",
        sessionKey: "agent:main:cron:nightly:run:r2",
        status: "completed",
        note: "Scheduled run done",
      }),
    );
    await store.append(
      entry({
        at: todayStart + 3 * HOUR_MS,
        taskId: "cron-open",
        sessionKey: "agent:main:cron:hourly",
        status: "active",
        note: "Hourly job running",
      }),
    );
    // One ordinary human-directed task to confirm non-cron rows still count.
    await store.append(
      entry({
        at: todayStart + 4 * HOUR_MS,
        taskId: "real-work",
        sessionKey: "agent:dev:web:c1",
        status: "active",
        note: "Building board",
      }),
    );

    const parsed = parseJournalBoardParams({ days, project: PROJECTS.build.id }, (id) => id);
    if (!parsed.ok) {
      throw new Error(parsed.message);
    }

    const res = await readJournalBoard(parsed.value, {
      db,
      now: () => now,
      filterLiveSessions: (keys) => new Set(keys),
      activeSessionKeys: () => ["agent:main:cron:hourly", "agent:dev:web:c1"],
    });

    expect(res.open.map((card) => card.taskId)).toEqual(["real-work"]);
    expect(res.openTotal).toBe(1);
    expect(res.doneTodayTotal).toBe(0);
    expect(res.doneToday).toEqual([]);
    expect(res.sevenDays[5]).toMatchObject({ moves: 0, completed: 0 });
    expect(res.sevenDays[6]).toMatchObject({ moves: 1, completed: 0 });
  });

  it("fails with UNAVAILABLE when the session liveness store read throws instead of returning an empty board", async () => {
    const { db, store } = memoryJournal();
    const { days, todayStart, now } = makeSevenDays();

    await store.append(
      entry({
        at: todayStart + HOUR_MS,
        taskId: "live-work",
        sessionKey: "agent:dev:web:c1",
        status: "active",
        note: "Active work",
      }),
    );

    const handlers = createJournalHandlers(undefined, () => ({
      db,
      now: () => now,
      resolveProject: (id) => id,
      filterLiveSessions: () => {
        throw new Error("sessions database is unavailable");
      },
      activeSessionKeys: () => [],
    }));

    let res: { ok: boolean; payload?: unknown; error?: { code?: string; message?: string } } = { ok: true };
    await handlers[JOURNAL_RPC_METHODS.board]({
      params: { days, project: PROJECTS.build.id },
      respond: (ok: boolean, payload?: unknown, error?: { code?: string; message?: string }) => {
        res = { ok, payload, error };
      },
      client: null,
      context: {},
    } as unknown as GatewayRequestHandlerOptions);

    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("UNAVAILABLE");
    expect(res.error?.message).toContain("unavailable");

    // And the real defaultFilterLiveSessions propagates store errors rather than returning an empty set.
    const spy = vi.spyOn(SessionStore, "getManyFields").mockImplementation(() => {
      throw new Error("sessions database is unavailable");
    });
    try {
      expect(() => defaultFilterLiveSessions(["agent:dev:web:c1"])).toThrow("unavailable");
    } finally {
      spy.mockRestore();
    }
  });

  it("uses the intended SQLite indexes for both project-scoped and global board queries", () => {
    const { db } = memoryJournal();
    const plans: Array<{
      label: string;
      sql: string;
      args: Array<string | number>;
      expectedIndex: string;
      forbidTempBTree?: boolean;
    }> = [
      {
        label: "project day scan",
        sql: "EXPLAIN QUERY PLAN SELECT id, at, session_key, task_id, project, status, wait_kind FROM journal_entries INDEXED BY idx_journal_entries_project WHERE project = ? AND at >= ? AND at < ? AND runtime = 0 AND task_id IS NOT NULL ORDER BY at ASC, id ASC",
        args: ["p1", 0, 1000],
        expectedIndex: "idx_journal_entries_project",
      },
      {
        label: "global day scan",
        sql: "EXPLAIN QUERY PLAN SELECT id, at, session_key, task_id, project, status, wait_kind FROM journal_entries INDEXED BY idx_journal_entries_at WHERE at >= ? AND at < ? AND runtime = 0 AND task_id IS NOT NULL ORDER BY at ASC, id ASC",
        args: [0, 1000],
        expectedIndex: "idx_journal_entries_at",
      },
      {
        label: "future time waits (project)",
        sql: "EXPLAIN QUERY PLAN SELECT id FROM journal_entries INDEXED BY idx_journal_entries_wait WHERE wait_kind = 'time' AND wait_ref > ? AND runtime = 0 AND task_id IS NOT NULL AND status IN ('waiting', 'blocked') AND project = ? LIMIT ?",
        args: ["2026-12-28T14:00:00.000Z", "p1", 100],
        expectedIndex: "idx_journal_entries_wait",
        forbidTempBTree: true,
      },
      {
        label: "active session probe (project)",
        sql: "EXPLAIN QUERY PLAN SELECT id FROM journal_entries INDEXED BY idx_journal_entries_session WHERE session_key = ? AND runtime = 0 AND task_id IS NOT NULL AND project = ? ORDER BY at DESC, id DESC LIMIT 10",
        args: ["agent:dev:web:c1", "p1"],
        expectedIndex: "idx_journal_entries_session",
      },
      {
        label: "prior task probe",
        sql: "EXPLAIN QUERY PLAN SELECT status, wait_kind FROM journal_entries INDEXED BY idx_journal_entries_task WHERE task_id = ? AND project IS ? AND runtime = 0 AND at < ? AND id < ? ORDER BY id DESC LIMIT 1",
        args: ["t1", "p1", 1000, 50],
        expectedIndex: "idx_journal_entries_task",
      },
    ];
    for (const check of plans) {
      const rows = db.prepare(check.sql).all(...check.args) as Array<{ detail: string }>;
      const detail = rows.map((r) => r.detail).join(" ");
      expect(detail, check.label).toContain(check.expectedIndex);
      if (check.forbidTempBTree) {
        expect(detail, check.label).not.toContain("USE TEMP B-TREE");
      }
    }
  });

  it("refuses an unknown or ambiguous project with INVALID_REQUEST instead of empty zeros", async () => {
    const { db } = memoryJournal();
    const { days, now } = makeSevenDays();

    expect(parseJournalBoardParams({ days, project: "missing-proj" }, () => null).ok).toBe(false);

    const handlers = createJournalHandlers(undefined, () => ({
      db,
      now: () => now,
      resolveProject: () => null,
      filterLiveSessions: (keys) => new Set(keys),
    }));

    let res: { ok: boolean; payload?: unknown; error?: { code?: string; message?: string } } = { ok: true };
    await handlers[JOURNAL_RPC_METHODS.board]({
      params: { days, project: "missing-proj" },
      respond: (ok: boolean, payload?: unknown, error?: { code?: string; message?: string }) => {
        res = { ok, payload, error };
      },
      client: null,
      context: {},
    } as unknown as GatewayRequestHandlerOptions);

    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("INVALID_REQUEST");
    expect(res.error?.message).toContain("project names no single project");
  });

  it("keeps a future time wait even past 2,000 older expired time waits", async () => {
    const { db, store } = memoryJournal();
    const { days, now } = makeSevenDays();

    // Seed an earlier future wait (written first) followed by 2,100 expired waits (higher ids).
    await store.append(
      entry({
        at: now - 36 * HOUR_MS,
        taskId: "still-waiting",
        sessionKey: "agent:a:future",
        status: "waiting",
        waitsOn: { kind: "time", ref: new Date(now + 4 * HOUR_MS).toISOString() },
        note: "Waiting for afternoon",
      }),
    );
    const insertExpired = db.prepare(
      `INSERT INTO journal_entries (at, who, session_key, manager_key, root_key, status, task_id, note, project, runtime, wait_kind, wait_ref)
       VALUES (?, 'w', 'agent:a:old', 'agent:a:old', 'agent:a:old', 'waiting', ?, 'expired', ?, 0, 'time', ?)`,
    );
    const expiredIso = new Date(now - 2 * HOUR_MS).toISOString();
    for (let i = 0; i < 2_100; i += 1) {
      insertExpired.run(now - 48 * HOUR_MS + i, `expired-${i}`, PROJECTS.build.id, expiredIso);
    }

    const parsed = parseJournalBoardParams({ days, project: PROJECTS.build.id }, (id) => id);
    if (!parsed.ok) {
      throw new Error(parsed.message);
    }

    const res = await readJournalBoard(parsed.value, {
      db,
      now: () => now,
      filterLiveSessions: (keys) => new Set(keys),
    });

    expect(res.open.map((c) => c.taskId)).toEqual(["still-waiting"]);
  });

  it("computes finished days before today's snapshot so concurrent writes during yields keep today consistent", async () => {
    const { db, store } = memoryJournal();
    const { days, todayStart, now } = makeSevenDays();

    await store.append(entry({ at: todayStart - 10 * DAY_MS, taskId: "old", status: "completed", note: "Old" }));

    let writesDone = false;
    const yieldSpy = vi.fn(async () => {
      if (!writesDone) {
        writesDone = true;
        // Write a task during the cold-start yield: open, doneToday, and today's bar must ALL see it!
        await store.append(entry({ at: todayStart + HOUR_MS, taskId: "mid-yield", status: "active", note: "Started" }));
        await store.append(
          entry({ at: todayStart + 2 * HOUR_MS, taskId: "mid-yield", status: "completed", note: "Done" }),
        );
      }
    });

    const parsed = parseJournalBoardParams({ days, project: PROJECTS.build.id }, (id) => id);
    if (!parsed.ok) {
      throw new Error(parsed.message);
    }

    const res = await readJournalBoard(parsed.value, {
      db,
      now: () => now,
      filterLiveSessions: (keys) => new Set(keys),
      yieldBetweenDays: yieldSpy,
    });

    expect(yieldSpy).toHaveBeenCalledTimes(6);
    expect(res.doneTodayTotal).toBe(1);
    expect(res.doneToday.map((c) => c.taskId)).toEqual(["mid-yield"]);
    expect(res.sevenDays[6]).toMatchObject({ moves: 1, completed: 1 });
  });

  it("waits 15 seconds past midnight before caching a finished day", async () => {
    const { db, store } = memoryJournal();
    const { days, todayStart } = makeSevenDays();
    const yesterday = todayStart - DAY_MS;

    await store.append(entry({ at: todayStart - 10 * DAY_MS, taskId: "old", status: "completed", note: "Old" }));
    await store.append(entry({ at: yesterday + HOUR_MS, taskId: "y-early", status: "completed", note: "Early" }));

    const parsed = parseJournalBoardParams({ days, project: PROJECTS.build.id }, (id) => id);
    if (!parsed.ok) {
      throw new Error(parsed.message);
    }

    // 5 s after midnight: yesterday must NOT be cached yet.
    const at5s = await readJournalBoard(parsed.value, {
      db,
      now: () => todayStart + 5_000,
      filterLiveSessions: (keys) => new Set(keys),
    });
    expect(at5s.sevenDays[5].completed).toBe(1);

    // Late in-flight pre-midnight write commits 2 s later.
    await store.append(entry({ at: todayStart - 500, taskId: "y-late", status: "completed", note: "Late commit" }));

    // 20 s after midnight: yesterday is recomputed (picking up y-late) and now cached.
    const at20s = await readJournalBoard(parsed.value, {
      db,
      now: () => todayStart + 20_000,
      filterLiveSessions: (keys) => new Set(keys),
    });
    expect(at20s.sevenDays[5].completed).toBe(2);
    expect(at20s.cacheHit).toBe(false);

    // Next call at 25 s hits the finished-day cache.
    const at25s = await readJournalBoard(parsed.value, {
      db,
      now: () => todayStart + 25_000,
      filterLiveSessions: (keys) => new Set(keys),
    });
    expect(at25s.sevenDays[5].completed).toBe(2);
    expect(at25s.cacheHit).toBe(true);
  });

  it("uses write order (id) rather than clock time across candidates, Done today, past-day last entry, and prior-day probe", async () => {
    const { db, store } = memoryJournal();
    const { days, todayStart, now } = makeSevenDays();
    const yesterday = todayStart - DAY_MS;

    await store.append(entry({ at: todayStart - 10 * DAY_MS, taskId: "old", status: "completed", note: "Old" }));

    // 1. Open candidates clock step-back: second write has earlier `at` by 1 s.
    await store.append(entry({ at: now - 5_000, taskId: "sb-open", status: "active", note: "First write" }));
    await store.append(
      entry({ at: now - 6_000, taskId: "sb-open", status: "active", note: "Second write (later id)" }),
    );

    // 2. Done today clock step-back: second completed write has earlier `at` by 1 s.
    await store.append(
      entry({ at: todayStart + HOUR_MS + 5_000, taskId: "sb-done", status: "completed", note: "First done" }),
    );
    await store.append(
      entry({ at: todayStart + HOUR_MS + 4_000, taskId: "sb-done", status: "completed", note: "Second done" }),
    );

    // 3. Past-day last entry clock step-back: completed then reopened with earlier `at` -> NOT completed yesterday.
    await store.append(
      entry({ at: yesterday + HOUR_MS + 5_000, taskId: "sb-past", status: "completed", note: "Done" }),
    );
    await store.append(
      entry({ at: yesterday + HOUR_MS + 4_000, taskId: "sb-past", status: "active", note: "Reopened" }),
    );

    // 4. Prior-day probe clock step-back: before today, wrote active (at+5s) then waiting (at+4s); today writes waiting -> 0 moves!
    await store.append(
      entry({ at: yesterday + 2 * HOUR_MS + 5_000, taskId: "sb-prev", status: "active", note: "Working" }),
    );
    await store.append(
      entry({
        at: yesterday + 2 * HOUR_MS + 4_000,
        taskId: "sb-prev",
        status: "waiting",
        waitsOn: { kind: "time", ref: new Date(todayStart + 4 * HOUR_MS).toISOString() },
        note: "Waiting before midnight",
      }),
    );
    await store.append(
      entry({
        at: todayStart + 2 * HOUR_MS,
        taskId: "sb-prev",
        status: "waiting",
        waitsOn: { kind: "time", ref: new Date(todayStart + 5 * HOUR_MS).toISOString() },
        note: "Still waiting today (ref changed only)",
      }),
    );

    const parsed = parseJournalBoardParams({ days, project: PROJECTS.build.id }, (id) => id);
    if (!parsed.ok) {
      throw new Error(parsed.message);
    }

    const res = await readJournalBoard(parsed.value, {
      db,
      now: () => now,
      filterLiveSessions: (keys) => new Set(keys),
    });

    const openMap = new Map(res.open.map((c) => [c.taskId, c]));
    expect(openMap.get("sb-open")?.note).toBe("Second write (later id)");
    expect(res.doneTodayTotal).toBe(1);
    expect(res.doneToday.map((c) => c.taskId)).toEqual(["sb-done"]);
    expect(res.doneToday[0]?.note).toBe("Second done");
    // Yesterday: sb-past reopened -> 0 completed; sb-prev ended waiting.
    expect(res.sevenDays[5].completed).toBe(0);
    // Today moves: sb-open appeared (+1), sb-done completed (0), sb-prev stayed waiting (0) => 1 move total!
    expect(res.sevenDays[6]).toMatchObject({ moves: 1, completed: 1 });
  });

  it("returns exact nextTotal and checkingTotal, caps open to openLimit, prioritises working+checking without crowding out newer Next tasks, and handles mixed-case active keys", async () => {
    const { db, store } = memoryJournal();
    const { days, now } = makeSevenDays();

    // 1. Running chat with 2 active tasks + 1 Checking task + 17 old time waits (20 tasks total).
    const heavyRunning = "agent:lead:web:heavy";
    await store.append(
      entry({
        at: now - 12 * HOUR_MS,
        taskId: "run-active-old",
        sessionKey: heavyRunning,
        status: "active",
        note: "Older active",
      }),
    );
    await store.append(
      entry({
        at: now - 11 * HOUR_MS,
        taskId: "run-active-new",
        sessionKey: heavyRunning,
        status: "active",
        note: "Newest active",
      }),
    );
    await store.append(
      entry({
        at: now - 11 * HOUR_MS + 1_000,
        taskId: "run-check",
        sessionKey: heavyRunning,
        status: "waiting",
        waitsOn: { kind: "review", ref: "agent:robin:acp:1" },
        note: "In review",
      }),
    );
    for (let i = 0; i < 17; i += 1) {
      await store.append(
        entry({
          at: now - 11 * HOUR_MS + (2 + i) * 1_000,
          taskId: `run-wait-${i}`,
          sessionKey: heavyRunning,
          status: "waiting",
          waitsOn: { kind: "time", ref: new Date(now + HOUR_MS).toISOString() },
          note: `Wait ${i}`,
        }),
      );
    }
    // 2. Running chat (>24 h old entry stored lowercased, activeSessionKeys passes mixed case) -> found via bySession & counted as working!
    await store.append(
      entry({
        at: now - 30 * HOUR_MS,
        taskId: "mixed-case-run",
        sessionKey: "agent:mixedlead:web:c1",
        status: "active",
        note: "Long-running mixed-case chat",
      }),
    );
    // 3. Two older non-running Checking tasks (run & report).
    await store.append(
      entry({
        at: now - 9 * HOUR_MS,
        taskId: "old-check-run",
        sessionKey: "agent:c1:web:1",
        status: "waiting",
        waitsOn: { kind: "run", ref: "whk_1" },
        note: "Check run",
      }),
    );
    await store.append(
      entry({
        at: now - 9 * HOUR_MS + 1_000,
        taskId: "old-check-report",
        sessionKey: "agent:c2:web:1",
        status: "waiting",
        waitsOn: { kind: "report", ref: "rep_1" },
        note: "Check report",
      }),
    );
    // 4. 20 newer idle open tasks (newest is an operator question) — must NOT be crowded out by heavyRunning's 17 old time waits!
    for (let i = 0; i < 19; i += 1) {
      await store.append(
        entry({
          at: now - (20 - i) * 60_000,
          taskId: `idle-${i}`,
          sessionKey: `agent:idle-${i}:web:1`,
          status: "waiting",
          waitsOn: { kind: "time", ref: new Date(now + 2 * HOUR_MS).toISOString() },
          note: `Idle ${i}`,
        }),
      );
    }
    await store.append(
      entry({
        at: now - 30_000,
        taskId: "newest-question",
        sessionKey: "agent:ask:web:1",
        status: "waiting",
        waitsOn: { kind: "question", ref: "op_1" },
        note: "Needs operator",
      }),
    );

    const parsed = parseJournalBoardParams({ days, project: PROJECTS.build.id, openLimit: 10 }, (id) => id);
    if (!parsed.ok) {
      throw new Error(parsed.message);
    }

    const res = await readJournalBoard(parsed.value, {
      db,
      now: () => now,
      filterLiveSessions: (keys) => new Set(keys),
      activeSessionKeys: () => [heavyRunning, "agent:MixedLead:web:C1"],
    });

    // Total open = 20 (heavy) + 1 (mixed-case) + 2 (old checks) + 20 (idle/question) = 43.
    expect(res.openTotal).toBe(43);
    expect(res.openTruncated).toBe(true);
    // Hard cap respected: open.length === openLimit (10), never blown past openLimit!
    expect(res.open).toHaveLength(10);
    // Checking = 3 (run-check, old-check-run, old-check-report).
    expect(res.checkingTotal).toBe(3);
    // Working = 2 (run-active-new + mixed-case-run) -> Next = 43 - 2 - 3 = 38.
    expect(res.nextTotal).toBe(38);

    const sentIds = new Set(res.open.map((c) => c.taskId));
    // Working (2) + Checking (3) + newest Next including newest-question (5) = 10.
    for (const mustHave of [
      "run-active-new",
      "mixed-case-run",
      "run-check",
      "old-check-run",
      "old-check-report",
      "newest-question",
    ]) {
      expect(sentIds.has(mustHave), `expected ${mustHave} in open`).toBe(true);
    }
    // heavyRunning's 17 old time waits did NOT crowd out newest-question.
    expect(sentIds.has("run-wait-0")).toBe(false);
  });
});
