import { describe, expect, it, vi } from "vitest";
import { CronService } from "./service.js";
import { setupCronServiceSuite, writeCronStoreSnapshot } from "./service.test-harness.js";
import { FIRST_SWEEP_DELAY_MS, SWEEP_CADENCE_MS, sweepCronRunSessions } from "./session-reaper.js";

/**
 * The reaper's cadence (task #119).
 *
 * The sweep used to be piggybacked on the cron timer's tick, and that timer is
 * armed only while an enabled job holds a finite `nextRunAtMs`. On two tenants
 * the reaper produced nothing at all -- not a late sweep, no sweep -- and the
 * dry-run reading the flip to live deletion waits for could not be taken. Every
 * case below runs with NO job armed, which is precisely the state the old
 * piggyback could not sweep in.
 */

vi.mock("./session-reaper.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-reaper.js")>();
  return {
    ...actual,
    // The sweep's own behaviour is covered by session-reaper.test.ts; what is
    // under test here is whether anything calls it, and when.
    sweepCronRunSessions: vi.fn(async () => ({ swept: true, pruned: 0 })),
  };
});

const sweep = vi.mocked(sweepCronRunSessions);
const { logger, makeStorePath } = setupCronServiceSuite({ prefix: "cron-reaper-cadence" });

const SESSION_STORE = "/tmp/player-one-cadence/agents/main/sessions/sessions.json";

async function startServiceWithNoJobs() {
  const { storePath, cleanup } = await makeStorePath();
  await writeCronStoreSnapshot({ storePath, jobs: [] });
  const cron = new CronService({
    storePath,
    cronEnabled: true,
    cronConfig: { sessionRetention: "24h" },
    defaultAgentId: "main",
    resolveSessionStorePath: () => SESSION_STORE,
    sessionStorePath: SESSION_STORE,
    log: logger,
    enqueueSystemEvent: () => {},
    requestSentryNow: () => {},
    runIsolatedAgentJob: async () => ({ status: "ok" as const }),
  });
  await cron.start();
  return { cron, cleanup };
}

describe("cron session reaper cadence", () => {
  it("sweeps a minute after boot and every five minutes after that, with no job due", async () => {
    sweep.mockClear();
    const { cron, cleanup } = await startServiceWithNoJobs();
    try {
      // No job, so no job timer: the old piggyback had nothing to ride on.
      expect((await cron.status()).nextWakeAtMs).toBeNull();
      expect(sweep).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(FIRST_SWEEP_DELAY_MS - 1_000);
      expect(sweep).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(sweep).toHaveBeenCalledTimes(1);
      expect(sweep.mock.calls[0]?.[0]).toMatchObject({ sessionStorePath: SESSION_STORE });

      await vi.advanceTimersByTimeAsync(SWEEP_CADENCE_MS);
      expect(sweep).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(SWEEP_CADENCE_MS * 3);
      expect(sweep).toHaveBeenCalledTimes(5);
    } finally {
      cron.stop();
      await cleanup();
    }
  });

  it("stops with the service", async () => {
    sweep.mockClear();
    const { cron, cleanup } = await startServiceWithNoJobs();
    try {
      await vi.advanceTimersByTimeAsync(FIRST_SWEEP_DELAY_MS);
      expect(sweep).toHaveBeenCalledTimes(1);
      cron.stop();
      await vi.advanceTimersByTimeAsync(SWEEP_CADENCE_MS * 4);
      expect(sweep).toHaveBeenCalledTimes(1);
    } finally {
      cron.stop();
      await cleanup();
    }
  });

  it("re-arming on a config reload leaves one cadence, not two", async () => {
    // server-reload-handlers calls start() again on a live service. Two timers
    // sweeping the same store would double every pass for the life of the
    // process.
    sweep.mockClear();
    const { cron, cleanup } = await startServiceWithNoJobs();
    try {
      await cron.start();
      await vi.advanceTimersByTimeAsync(FIRST_SWEEP_DELAY_MS + SWEEP_CADENCE_MS);
      expect(sweep).toHaveBeenCalledTimes(2);
    } finally {
      cron.stop();
      await cleanup();
    }
  });
});
