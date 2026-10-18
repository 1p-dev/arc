import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetPeriodicTasksForTest, takePeriodicTasksSinceLastRead } from "../infra/periodic-tasks.js";
import { createCronStoreHarness, createNoopLogger, disposeCronServiceState } from "./service.test-harness.js";
import { createCronServiceState } from "./service/state.js";
import { armTimer, CRON_TIMER_TASK } from "./service/timer.js";
import type { CronJob } from "./types.js";

/**
 * The cron timer stays off the maintenance scheduler by design (it re-arms for
 * the next job's own time), but each pass reloads the store, scans for due jobs
 * and persists, all on the gateway's loop. Every pass, the normal one and the
 * watchdog re-check armed while a pass is still running, goes through the
 * periodic-task seam, so the event-loop monitor names it when one blocks.
 */

const log = createNoopLogger();
const { makeStorePath } = createCronStoreHarness({ prefix: "player-one-cron-periodic-" });
const NOW = Date.parse("2026-10-18T10:00:00.000Z");

function jobDueIn(ms: number): CronJob {
  return {
    id: "named-pass",
    name: "named-pass",
    enabled: true,
    deleteAfterRun: false,
    createdAtMs: NOW,
    updatedAtMs: NOW,
    schedule: { kind: "every", everyMs: 5 * 60_000 },
    sessionTarget: "isolated",
    wakeMode: "next-sentry",
    payload: { kind: "agentTurn", message: "test" },
    delivery: { mode: "none" },
    state: { nextRunAtMs: NOW + ms },
  };
}

async function createState(nowMs: () => number) {
  const store = await makeStorePath();
  const state = createCronServiceState({
    storePath: store.storePath,
    cronEnabled: true,
    log,
    nowMs,
    enqueueSystemEvent: vi.fn(),
    requestSentryNow: vi.fn(),
    runIsolatedAgentJob: vi.fn().mockResolvedValue({ status: "ok", summary: "ok" }),
  });
  state.store = { version: 1, jobs: [jobDueIn(1_000)] };
  return state;
}

let disposeState: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  __resetPeriodicTasksForTest();
  log.error.mockClear();
});

afterEach(() => {
  disposeState?.();
  disposeState = undefined;
  vi.useRealTimers();
});

describe("cron timer passes", () => {
  it("run as the named periodic task cron-timer", async () => {
    const state = await createState(() => NOW);
    disposeState = () => disposeCronServiceState(state);
    // A pass already running, so the one the timer fires takes the early
    // re-check branch and settles at once.
    state.running = true;
    armTimer(state);

    vi.advanceTimersByTime(1_000);

    expect(takePeriodicTasksSinceLastRead()).toContain(CRON_TIMER_TASK);
  });

  it("name the watchdog re-check armed while a pass is still running", async () => {
    const state = await createState(() => NOW);
    disposeState = () => disposeCronServiceState(state);
    state.running = true;
    armTimer(state);
    vi.advanceTimersByTime(1_000);
    takePeriodicTasksSinceLastRead();

    // The re-check is armed for a minute; its pass must be named too.
    vi.advanceTimersByTime(60_000);

    expect(takePeriodicTasksSinceLastRead()).toContain(CRON_TIMER_TASK);
  });

  it("log a pass that fails once, as before, and leave no unhandled rejection", async () => {
    let clockBroken = false;
    const state = await createState(() => {
      if (clockBroken) {
        throw new Error("clock broke");
      }
      return NOW;
    });
    disposeState = () => disposeCronServiceState(state);
    armTimer(state);
    clockBroken = true;

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(log.error).toHaveBeenCalled());

    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith({ err: "Error: clock broke" }, "cron: timer tick failed");
  });
});
