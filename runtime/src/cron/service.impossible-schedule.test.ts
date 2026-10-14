import fs from "node:fs/promises";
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
const { makeStorePath } = createCronStoreHarness({ prefix: "player-one-cron-impossible-" });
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

/**
 * The refusal is bad input, it applies whether the task is on or off, and it
 * changes nothing when it refuses.
 *
 * The 0.3.206 integration-4 probe had to defeat the guard to reach the state
 * item 1 was written for, and the way it got there is three defects (its
 * abnormalities 1, 2 and 3): `cron.add` accepts an impossible expression as
 * long as `enabled: false`, the later `cron.update {enabled:true}` is refused
 * only AFTER `applyJobPatch` has already flipped the flag in memory, and the
 * refusal itself arrives as `UNAVAILABLE` with `Error: ` on the front. The
 * store on disk read `enabled: false` while `cron.list` read `enabled: true`
 * for 39 seconds, until a timer tick reloaded the file.
 */
describe("refusing an impossible schedule", () => {
  function impossibleCreate(overrides: Record<string, unknown> = {}) {
    return {
      name: "impossible",
      enabled: true,
      schedule: { kind: "cron" as const, expr: IMPOSSIBLE_EXPR },
      sessionTarget: "isolated" as const,
      wakeMode: "next-sentry" as const,
      payload: { kind: "agentTurn" as const, message: "say hello" },
      ...overrides,
    };
  }

  async function readStoredJob(storePath: string, id: string) {
    const raw = JSON.parse(await fs.readFile(storePath, "utf-8")) as { jobs: CronJob[] };
    return raw.jobs.find((entry) => entry.id === id);
  }

  it("refuses an expression that can never fire even when the task is created off", async () => {
    const store = await makeStorePath();
    const { cron } = startedCronService(store.storePath);
    await cron.start();
    try {
      await expect(cron.add(impossibleCreate({ enabled: false }))).rejects.toThrow(
        new RegExp(`0 0 31 2 \\*.*can never fire`),
      );
      // A task nobody can ever turn on is not stored at all.
      expect(await cron.list({ includeDisabled: true })).toHaveLength(0);

      // The control: a valid expression is still accepted while off, and holds
      // no next run precisely because it is off.
      const accepted = await cron.add(
        impossibleCreate({ name: "possible", enabled: false, schedule: { kind: "cron", expr: POSSIBLE_EXPR } }),
      );
      expect(accepted.enabled).toBe(false);
      expect(accepted.state.nextRunAtMs).toBeUndefined();
    } finally {
      cron.stop();
    }
  });

  it("refuses setting an impossible expression on a task that is off", async () => {
    const store = await makeStorePath();
    const { cron } = startedCronService(store.storePath);
    await cron.start();
    try {
      const job = await cron.add(
        impossibleCreate({ name: "editable", enabled: false, schedule: { kind: "cron", expr: POSSIBLE_EXPR } }),
      );

      await expect(cron.update(job.id, { schedule: { kind: "cron", expr: IMPOSSIBLE_EXPR } })).rejects.toThrow(
        new RegExp(`0 0 31 2 \\*.*can never fire`),
      );

      const stored = (await cron.list({ includeDisabled: true })).find((entry) => entry.id === job.id);
      expect(stored?.schedule).toMatchObject({ kind: "cron", expr: POSSIBLE_EXPR });
    } finally {
      cron.stop();
    }
  });

  it("leaves the job byte-identical in memory and on disk when it refuses an update", async () => {
    const store = await makeStorePath();
    await writeCronStoreSnapshot({
      storePath: store.storePath,
      jobs: [{ ...impossibleJob(), enabled: false }],
    });
    const { cron } = startedCronService(store.storePath);
    await cron.start();
    try {
      const before = (await cron.list({ includeDisabled: true })).find((entry) => entry.id === "impossible-1");
      const beforeOnDisk = await readStoredJob(store.storePath, "impossible-1");

      await expect(cron.update("impossible-1", { enabled: true })).rejects.toThrow(/can never fire/);

      const after = (await cron.list({ includeDisabled: true })).find((entry) => entry.id === "impossible-1");
      // The probe's exact reading, inverted: memory said enabled, disk said
      // disabled, and only a timer tick's forced reload reconciled them.
      expect(after?.enabled).toBe(false);
      expect(after).toEqual(before);
      expect(await readStoredJob(store.storePath, "impossible-1")).toEqual(beforeOnDisk);
    } finally {
      cron.stop();
    }
  });

  it("still lets a stored impossible job be turned off", async () => {
    const store = await makeStorePath();
    await writeCronStoreSnapshot({ storePath: store.storePath, jobs: [impossibleJob()] });
    const { cron } = startedCronService(store.storePath);
    await cron.start();
    try {
      // The way out of a job the guard would refuse today: switching it off is
      // never refused, whatever its expression says.
      const updated = await cron.update("impossible-1", { enabled: false });
      expect(updated.enabled).toBe(false);
      expect(updated.state.nextRunAtMs).toBeUndefined();
    } finally {
      cron.stop();
    }
  });
});

/**
 * A refused update leaves the stored job alone, whatever else the patch carried.
 *
 * The 0.3.206 integration-5 probe sent one `cron.update` carrying a rename AND
 * an impossible expression against a job that was on and had a next run. The
 * call was refused by name -- and `cron.list` then read back the refused name,
 * the refused expression and a cleared `state`, because the pre-check ran on a
 * draft still carrying the OLD schedule's `nextRunAtMs` and took the early
 * return, so the refusal came from the SECOND assert, after the stored job had
 * been rewritten in place. 35 ms later an unrelated `cron.update {enabled:false}`
 * persisted the store and the refused patch reached `jobs.json` permanently
 * (FAIL 1). int-4's version of this healed on the next timer tick; this one did
 * not, because the very next write committed it.
 */
describe("a refused update that changes the schedule of a running job", () => {
  async function readStoredJobs(storePath: string) {
    return (JSON.parse(await fs.readFile(storePath, "utf-8")) as { jobs: CronJob[] }).jobs;
  }

  async function serviceWithLiveJob() {
    const store = await makeStorePath();
    const { cron } = startedCronService(store.storePath);
    await cron.start();
    const job = await cron.add({
      name: "probe-int5-original",
      enabled: true,
      schedule: { kind: "cron", expr: POSSIBLE_EXPR },
      sessionTarget: "isolated",
      wakeMode: "next-sentry",
      payload: { kind: "agentTurn", message: "say hello" },
    });
    return { cron, store, job };
  }

  it("keeps the stored job byte-identical after a rename-plus-impossible-schedule patch", async () => {
    const { cron, store, job } = await serviceWithLiveJob();
    try {
      const before = (await cron.list({ includeDisabled: true })).find((entry) => entry.id === job.id);
      const beforeOnDisk = await readStoredJobs(store.storePath);
      expect(before?.state.nextRunAtMs).toBeGreaterThan(Date.now());

      await expect(
        cron.update(job.id, {
          name: "probe-int5-RENAMED",
          schedule: { kind: "cron", expr: IMPOSSIBLE_EXPR },
        }),
      ).rejects.toThrow(new RegExp(`0 0 31 2 \\*.*can never fire`));

      const after = (await cron.list({ includeDisabled: true })).find((entry) => entry.id === job.id);
      // The probe's exact reading, inverted: the name, the expression and the
      // run state all survive the refusal untouched.
      expect(after?.name).toBe("probe-int5-original");
      expect(after?.schedule).toMatchObject({ kind: "cron", expr: POSSIBLE_EXPR });
      expect(after?.state.nextRunAtMs).toBe(before?.state.nextRunAtMs);
      expect(after).toEqual(before);
      expect(await readStoredJobs(store.storePath)).toEqual(beforeOnDisk);
    } finally {
      cron.stop();
    }
  });

  it("does not let the next unrelated update carry the refused patch to disk", async () => {
    const { cron, store, job } = await serviceWithLiveJob();
    try {
      await expect(
        cron.update(job.id, {
          name: "probe-int5-RENAMED",
          schedule: { kind: "cron", expr: IMPOSSIBLE_EXPR },
        }),
      ).rejects.toThrow(/can never fire/);

      // The write that committed the refused patch on mai: a legitimate,
      // unrelated update landing milliseconds later.
      const disabled = await cron.update(job.id, { enabled: false });
      expect(disabled.name).toBe("probe-int5-original");
      expect(disabled.schedule).toMatchObject({ kind: "cron", expr: POSSIBLE_EXPR });

      const onDisk = (await readStoredJobs(store.storePath)).find((entry) => entry.id === job.id);
      expect(onDisk?.name).toBe("probe-int5-original");
      expect(onDisk?.schedule).toMatchObject({ kind: "cron", expr: POSSIBLE_EXPR });
      // The store never carries the refused expression, so the defect is no
      // longer a route to a stored job nobody can turn on.
      expect(JSON.stringify(await readStoredJobs(store.storePath))).not.toContain(IMPOSSIBLE_EXPR);
      expect(JSON.stringify(await readStoredJobs(store.storePath))).not.toContain("RENAMED");
    } finally {
      cron.stop();
    }
  });

  it("still accepts an update that changes the schedule to one that can fire", async () => {
    const { cron, job } = await serviceWithLiveJob();
    try {
      const updated = await cron.update(job.id, {
        name: "probe-int5-hourly",
        schedule: { kind: "cron", expr: "0 * * * *" },
      });
      expect(updated.name).toBe("probe-int5-hourly");
      expect(updated.schedule).toMatchObject({ kind: "cron", expr: "0 * * * *" });
      expect(updated.state.nextRunAtMs).toBeGreaterThan(Date.now());
    } finally {
      cron.stop();
    }
  });
});
