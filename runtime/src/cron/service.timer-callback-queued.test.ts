import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listQueuedTimerCallbacks } from "../agents/session-input/queued-timer-callbacks.js";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { createCronStoreHarness, createNoopLogger } from "./service.test-harness.js";
import { listPage } from "./service/ops.js";
import { createCronServiceState } from "./service/state.js";
import { onTimer } from "./service/timer.js";
import type { CronJob } from "./types.js";

// T-aadc9215833d, the 20 Nov 2026 timer: due at 11:18, missing from
// `timer list` at 11:30, in its chat at 11:36. The scheduler fires a one-shot
// on time and deletes its job once the chat's queue has accepted the callback;
// a chat in a long turn takes it only when that turn ends. Between the two the
// job is gone from `cron.list`, and the queue is the one place the timer is.

const { makeStorePath } = createCronStoreHarness();
const SESSION_KEY = "agent:main:aa:gh-pr-webhook";
const DUE = Date.parse("2026-11-20T10:18:00.000Z");

const openDatabases: Array<{ close(): void }> = [];
afterEach(() => {
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
});

function oneShotTimer(): CronJob {
  return {
    id: "867bd982-d18d-47c8-846a-3f648f3f17bf",
    name: "Timer: Checking the PR webhook again",
    enabled: true,
    deleteAfterRun: true,
    createdAtMs: DUE - 15 * 60_000,
    updatedAtMs: DUE - 15 * 60_000,
    schedule: { kind: "at", at: new Date(DUE).toISOString() },
    sessionKey: SESSION_KEY,
    sessionTarget: `session:${SESSION_KEY}`,
    wakeMode: "now",
    payload: {
      kind: "sessionInput",
      systemMessage: "Check the webhook.",
      uiMessage: "Checking the PR webhook again",
      maxRuns: 1,
    },
    delivery: { mode: "none" },
    state: { nextRunAtMs: DUE },
  };
}

describe("a one-shot timer whose chat is busy when it fires", () => {
  it("leaves cron.list at once, and stays readable in the chat's queue until a turn takes it", async () => {
    const store = await makeStorePath();
    await fs.mkdir(path.dirname(store.storePath), { recursive: true });
    await fs.writeFile(store.storePath, JSON.stringify({ version: 1, jobs: [oneShotTimer()] }), "utf-8");
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    openDatabases.push(db);
    migratePlayerOneDb(db);
    const queue = createSessionInputQueueStore(db);
    let now = DUE + 2_000;
    const state = createCronServiceState({
      storePath: store.storePath,
      cronEnabled: true,
      log: createNoopLogger(),
      nowMs: () => now,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
      // What `gateway/server-cron.ts` does: queue the callback for the chat and
      // report it accepted. The chat is mid-turn, so nothing drains it.
      deliverSessionInput: async ({ sessionKey, idempotencyKey, systemMessage, uiMessage, data }) => {
        queue.enqueue(
          {
            sessionKey,
            idempotencyKey,
            input: { kind: "system", type: "timer-callback", text: systemMessage, data: { ...data, uiMessage } },
          },
          { now },
        );
        return "accepted";
      },
    });

    await onTimer(state);
    if (state.timer) {
      clearTimeout(state.timer);
    }
    now = DUE + 12 * 60_000;

    const page = await listPage(state, { includeDisabled: true });
    expect(page.jobs.map((job) => job.id)).toEqual([]);
    expect(listQueuedTimerCallbacks(db, [SESSION_KEY], { now })).toEqual([
      {
        timerId: "867bd982-d18d-47c8-846a-3f648f3f17bf",
        occurrence: 1,
        repeatCount: 1,
        uiMessage: "Checking the PR webhook again",
        scheduledAtMs: DUE,
        firedAtMs: DUE + 2_000,
        queuedAtMs: DUE + 2_000,
        taken: false,
      },
    ]);
    // Another chat's queue does not show it.
    expect(listQueuedTimerCallbacks(db, ["agent:main:aa:other"], { now })).toEqual([]);
  });

  it("reports a deferred one-shot's own due time, and the deferral, when it fires", async () => {
    const store = await makeStorePath();
    const deferredUntil = DUE + 15 * 60_000;
    const job = oneShotTimer();
    job.state = { nextRunAtMs: deferredUntil, governorDeferredAtMs: DUE, governorDeferredReason: "memory-high" };
    await fs.mkdir(path.dirname(store.storePath), { recursive: true });
    await fs.writeFile(store.storePath, JSON.stringify({ version: 1, jobs: [job] }), "utf-8");
    const delivered: Array<Record<string, unknown>> = [];
    const state = createCronServiceState({
      storePath: store.storePath,
      cronEnabled: true,
      log: createNoopLogger(),
      nowMs: () => deferredUntil + 1_000,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
      deliverSessionInput: async ({ data }) => {
        delivered.push(data);
        return "accepted";
      },
    });

    await onTimer(state);
    if (state.timer) {
      clearTimeout(state.timer);
    }

    expect(delivered).toEqual([
      expect.objectContaining({
        scheduledAtMs: DUE,
        firedAtMs: deferredUntil + 1_000,
        deferredByLoadGovernor: "memory-high",
      }),
    ]);
  });

  it("reads nothing from a row that is not a timer callback", () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    openDatabases.push(db);
    migratePlayerOneDb(db);
    const queue = createSessionInputQueueStore(db);
    queue.enqueue({
      sessionKey: SESSION_KEY,
      idempotencyKey: "other",
      input: { kind: "system", type: "tool-call-recovery", text: "Recover.", data: { timerId: "x" } },
    });
    queue.enqueue({ sessionKey: SESSION_KEY, idempotencyKey: "user", input: { kind: "user", text: "hi" } });

    expect(listQueuedTimerCallbacks(db, [SESSION_KEY, "", SESSION_KEY])).toEqual([]);
    expect(listQueuedTimerCallbacks(db, [])).toEqual([]);
  });
});
