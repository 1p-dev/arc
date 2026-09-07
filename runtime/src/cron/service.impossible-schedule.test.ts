import { describe, expect, it, vi } from "vitest";
import { CronService } from "./service.js";
import {
  createCronStoreHarness,
  createNoopLogger,
  installCronTestHooks,
  writeCronStoreSnapshot,
} from "./service.test-harness.js";
import type { CronJob } from "./types.js";

/**
 * A cron expression that can never match is "never", not "in two seconds".
 *
 * The 0.3.206 integration-3 probe scheduled `0 0 31 2 *` -- the 31st of
 * February -- forced ONE run, and got four runs in 23 seconds, each a real
 * `gpt-5.6-terra` turn at about 27k tokens (abnormality 1). The run log named
 * the cause: every entry wrote a `nextRunAtMs` roughly seven seconds after the
 * run that wrote it. `computeNextRunAtMs` answered "no next run" correctly all
 * along; `applyJobResult` then read that undefined as "use the safety-net
 * floor" and scheduled the job MIN_REFIRE_GAP_MS later, for ever.
 */

const noopLogger = createNoopLogger();
const { makeStorePath } = createCronStoreHarness({ prefix: "easy-cron-impossible-" });
installCronTestHooks({ logger: noopLogger });

const IMPOSSIBLE_EXPR = "0 0 31 2 *";
/** The probe's own control: a valid yearly expression that ran exactly once. */
const POSSIBLE_EXPR = "0 3 1 1 *";

function startedCronService(storePath: string) {
  const runIsolatedAgentJob = vi.fn(async () => ({ status: "ok" as const, summary: "done" }));
  const cron = new CronService({
    storePath,
    cronEnabled: true,
    log: noopLogger,
    enqueueSystemEvent: vi.fn(),
    requestSentryNow: vi.fn(),
    runIsolatedAgentJob: runIsolatedAgentJob as never,
  });
  return { cron, runIsolatedAgentJob };
}

function impossibleJob(): CronJob {
  const createdAtMs = Date.now() - 60_000;
  return {
    id: "impossible-1",
    name: "probe-int3 impossible",
    enabled: true,
    deleteAfterRun: false,
    createdAtMs,
    updatedAtMs: createdAtMs,
    schedule: { kind: "cron", expr: IMPOSSIBLE_EXPR },
    sessionTarget: "isolated",
    wakeMode: "next-sentry",
    payload: { kind: "agentTurn", message: "say hello" },
    delivery: { mode: "none" },
    state: {},
  };
}

describe("a cron expression with no future occurrence", () => {
  it("is refused by name at creation, and a valid yearly expression is not", async () => {
    const store = await makeStorePath();
    const { cron } = startedCronService(store.storePath);
    await cron.start();
    try {
      await expect(
        cron.add({
          name: "impossible",
          enabled: true,
          schedule: { kind: "cron", expr: IMPOSSIBLE_EXPR },
          sessionTarget: "isolated",
          wakeMode: "next-sentry",
          payload: { kind: "agentTurn", message: "say hello" },
        }),
      ).rejects.toThrow(new RegExp(`0 0 31 2 \\*.*can never fire`));

      const accepted = await cron.add({
        name: "possible",
        enabled: true,
        schedule: { kind: "cron", expr: POSSIBLE_EXPR },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "say hello" },
      });
      expect(accepted.state.nextRunAtMs).toBeGreaterThan(Date.now());
    } finally {
      cron.stop();
    }
  });

  it("runs exactly once on a forced run and is left off with no next run", async () => {
    const store = await makeStorePath();
    await writeCronStoreSnapshot({ storePath: store.storePath, jobs: [impossibleJob()] });
    const { cron, runIsolatedAgentJob } = startedCronService(store.storePath);
    await cron.start();
    try {
      await cron.run("impossible-1", "force");

      expect(runIsolatedAgentJob).toHaveBeenCalledTimes(1);
      const job = (await cron.list({ includeDisabled: true })).find((entry) => entry.id === "impossible-1");
      // Before the fix this read `enabled: true` with a nextRunAtMs about two
      // seconds after the run ended, which is what the probe watched fire again
      // and again.
      expect(job?.enabled).toBe(false);
      expect(job?.state.nextRunAtMs).toBeUndefined();

      // Nothing is armed, so letting the clock run past the old refire gap adds
      // no second turn.
      vi.setSystemTime(new Date(Date.now() + 60_000));
      await vi.runOnlyPendingTimersAsync();
      expect(runIsolatedAgentJob).toHaveBeenCalledTimes(1);
    } finally {
      cron.stop();
    }
  });

  it("names the job and the expression in one line when it disables it", async () => {
    const store = await makeStorePath();
    await writeCronStoreSnapshot({ storePath: store.storePath, jobs: [impossibleJob()] });
    const { cron } = startedCronService(store.storePath);
    await cron.start();
    try {
      await cron.run("impossible-1", "force");

      const lines = noopLogger.warn.mock.calls.filter(
        (call) => String(call[1]) === "cron: disabling job whose schedule has no future run",
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]?.[0]).toMatchObject({
        jobId: "impossible-1",
        name: "probe-int3 impossible",
        expr: IMPOSSIBLE_EXPR,
      });
    } finally {
      cron.stop();
    }
  });
});
