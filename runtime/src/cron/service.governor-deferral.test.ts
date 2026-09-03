import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCronStoreHarness, createNoopLogger } from "./service.test-harness.js";
import { createCronServiceState } from "./service/state.js";
import type { CronEvent, CronServiceDeps } from "./service/state.js";
import { onTimer } from "./service/timer.js";
import type { CronJob } from "./types.js";

// Load-governor cron deferral (#138 Phase 3): due jobs partitioned into
// run/defer at the due->executing transition. Deferred jobs must land with a
// FUTURE nextRunAtMs (a past-due job hot-loops the timer at 2s) plus an
// explicit governorDeferred* marker (deliberate deferral, not the
// silently-skipped-slot bug class #13992).

const noopLogger = createNoopLogger();
const { makeStorePath } = createCronStoreHarness();

function dueRecurringJob(params: { id: string; nowMs: number }): CronJob {
  return {
    id: params.id,
    name: params.id,
    enabled: true,
    deleteAfterRun: false,
    createdAtMs: params.nowMs,
    updatedAtMs: params.nowMs,
    schedule: { kind: "every", everyMs: 5 * 60_000 },
    sessionTarget: "isolated",
    wakeMode: "next-sentry",
    payload: { kind: "agentTurn", message: "test" },
    delivery: { mode: "none" },
    state: { nextRunAtMs: params.nowMs - 1_000 },
  };
}

async function writeStore(storePath: string, jobs: CronJob[]): Promise<void> {
  await fs.mkdir(path.dirname(storePath), { recursive: true });
  await fs.writeFile(storePath, JSON.stringify({ version: 1, jobs }, null, 2), "utf-8");
}

function makeState(params: {
  storePath: string;
  nowMs: number;
  planGovernorDeferral?: CronServiceDeps["planGovernorDeferral"];
  onEvent?: (evt: CronEvent) => void;
  runIsolatedAgentJob?: CronServiceDeps["runIsolatedAgentJob"];
}) {
  return createCronServiceState({
    storePath: params.storePath,
    cronEnabled: true,
    log: noopLogger,
    nowMs: () => params.nowMs,
    enqueueSystemEvent: vi.fn(),
    requestSentryNow: vi.fn(),
    runIsolatedAgentJob: params.runIsolatedAgentJob ?? vi.fn(async () => ({ status: "ok" as const, summary: "ran" })),
    planGovernorDeferral: params.planGovernorDeferral,
    onEvent: params.onEvent,
  });
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("cron governor deferral", () => {
  it("defers a due job: no execution, future nextRunAtMs, marker, deferred event", async () => {
    const store = await makeStorePath();
    const now = Date.parse("2026-07-09T10:00:00.000Z");
    await writeStore(store.storePath, [dueRecurringJob({ id: "job-a", nowMs: now })]);

    const events: CronEvent[] = [];
    const run = vi.fn(async () => ({ status: "ok" as const, summary: "ran" }));
    const state = makeState({
      storePath: store.storePath,
      nowMs: now,
      runIsolatedAgentJob: run,
      onEvent: (evt) => events.push(evt),
      planGovernorDeferral: ({ jobs, nowMs }) => ({
        run: [],
        defer: jobs.map((job, index) => ({
          job,
          reason: "memory high: deferred by the load governor",
          resumeAtMs: nowMs + 60_000 + index * 5_000,
        })),
      }),
    });

    await onTimer(state);

    expect(run).not.toHaveBeenCalled();
    const job = state.store?.jobs.find((candidate) => candidate.id === "job-a");
    expect(job?.state.runningAtMs).toBeUndefined();
    expect(job?.state.nextRunAtMs).toBe(now + 60_000);
    expect(job?.state.governorDeferredAtMs).toBe(now);
    expect(job?.state.governorDeferredReason).toContain("load governor");
    expect(job?.state.governorDeferredCount).toBe(1);

    const deferredEvents = events.filter((evt) => evt.action === "deferred");
    expect(deferredEvents).toHaveLength(1);
    expect(deferredEvents[0]?.jobId).toBe("job-a");
    expect(deferredEvents[0]?.deferredUntilMs).toBe(now + 60_000);
    expect(deferredEvents[0]?.deferredReason).toContain("load governor");

    // The deferral must be durable (multi-writer store contract).
    const persisted = JSON.parse(await fs.readFile(store.storePath, "utf-8")) as {
      jobs: CronJob[];
    };
    expect(persisted.jobs[0]?.state.nextRunAtMs).toBe(now + 60_000);

    await store.cleanup();
  });

  it("runs exempted jobs and clears the deferral marker when a job runs", async () => {
    const store = await makeStorePath();
    const now = Date.parse("2026-07-09T10:00:00.000Z");
    const job = dueRecurringJob({ id: "job-b", nowMs: now });
    job.state.governorDeferredAtMs = now - 60_000;
    job.state.governorDeferredReason = "earlier deferral";
    job.state.governorDeferredCount = 2;
    await writeStore(store.storePath, [job]);

    const run = vi.fn(async () => ({ status: "ok" as const, summary: "ran" }));
    const state = makeState({
      storePath: store.storePath,
      nowMs: now,
      runIsolatedAgentJob: run,
      // Governor says "run everything" (recovered / exempt / dark mode).
      planGovernorDeferral: ({ jobs }) => ({ run: jobs, defer: [] }),
    });

    await onTimer(state);

    expect(run).toHaveBeenCalledTimes(1);
    const stored = state.store?.jobs.find((candidate) => candidate.id === "job-b");
    expect(stored?.state.governorDeferredAtMs).toBeUndefined();
    expect(stored?.state.governorDeferredReason).toBeUndefined();
    expect(stored?.state.governorDeferredCount).toBeUndefined();

    await store.cleanup();
  });

  it("skips the startup missed-job catch-up when safe mode holds it", async () => {
    const store = await makeStorePath();
    const now = Date.parse("2026-07-09T10:00:00.000Z");
    // Past-due recurring job that startup catch-up would normally replay.
    await writeStore(store.storePath, [dueRecurringJob({ id: "job-catchup", nowMs: now })]);

    const run = vi.fn(async () => ({ status: "ok" as const, summary: "ran" }));
    const state = makeState({
      storePath: store.storePath,
      nowMs: now,
      runIsolatedAgentJob: run,
    });
    state.deps.skipStartupCatchup = () => true;

    const { start } = await import("./service/ops.js");
    await start(state);
    expect(run).not.toHaveBeenCalled();

    // The missed slot must SURVIVE the skip: the full recompute would
    // advance the past-due nextRunAtMs to the next future occurrence and
    // silently drop the run (#13992 bug class). Maintenance-only recompute
    // keeps it past-due so the first regular tick sees it.
    const job = state.store?.jobs.find((candidate) => candidate.id === "job-catchup");
    expect(job?.state.nextRunAtMs).toBe(now - 1_000);

    const { stop } = await import("./service/ops.js");
    // oxlint-disable-next-line typescript/await-thenable -- the declared type says sync, the value at run time is a promise (proven: removing it reddened the suite).
    await stop(state);
    await store.cleanup();
  });

  it("fails open when the planner throws or drops jobs", async () => {
    const store = await makeStorePath();
    const now = Date.parse("2026-07-09T10:00:00.000Z");
    await writeStore(store.storePath, [dueRecurringJob({ id: "job-c", nowMs: now })]);

    const run = vi.fn(async () => ({ status: "ok" as const, summary: "ran" }));
    const state = makeState({
      storePath: store.storePath,
      nowMs: now,
      runIsolatedAgentJob: run,
      planGovernorDeferral: () => {
        throw new Error("governor bug");
      },
    });
    await onTimer(state);
    expect(run).toHaveBeenCalledTimes(1);

    // A plan that loses jobs (run+defer != due) is ignored entirely.
    await writeStore(store.storePath, [dueRecurringJob({ id: "job-d", nowMs: now })]);
    const run2 = vi.fn(async () => ({ status: "ok" as const, summary: "ran" }));
    const state2 = makeState({
      storePath: store.storePath,
      nowMs: now,
      runIsolatedAgentJob: run2,
      planGovernorDeferral: () => ({ run: [], defer: [] }),
    });
    await onTimer(state2);
    expect(run2).toHaveBeenCalledTimes(1);

    await store.cleanup();
  });
});
