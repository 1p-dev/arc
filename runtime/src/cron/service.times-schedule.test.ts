import { describe, expect, it, vi } from "vitest";
import { CronService } from "./service.js";
import { setupCronServiceSuite, writeCronStoreSnapshot } from "./service.test-harness.js";
import { CronJobParamError } from "./service/jobs.js";
import type { CronJob, CronJobCreate } from "./types.js";

/**
 * A `times` job through the real service: stored in canonical form whoever
 * sends it, refused by name before anything is written, scheduled for the next
 * time on its list after each run, and replayed once after a restart that
 * missed a slot, the same as a cron job.
 */

// Monday 28 September 2026, midday UTC.
const { logger, makeStorePath } = setupCronServiceSuite({
  prefix: "player-one-cron-times-",
  baseTimeIso: "2026-09-28T12:00:00.000Z",
});

function startedCronService(storePath: string) {
  const runIsolatedAgentJob = vi.fn(async () => ({ status: "ok" as const, summary: "done" }));
  const enqueueSystemEvent = vi.fn();
  const cron = new CronService({
    storePath,
    cronEnabled: true,
    log: logger,
    enqueueSystemEvent,
    requestSentryNow: vi.fn(),
    runIsolatedAgentJob: runIsolatedAgentJob as never,
  });
  return { cron, runIsolatedAgentJob, enqueueSystemEvent };
}

function timesJob(schedule: Record<string, unknown>): CronJobCreate {
  return {
    name: "twice a day",
    enabled: true,
    schedule: schedule as CronJobCreate["schedule"],
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "check in" },
    delivery: { mode: "none" },
  };
}

async function withService(
  run: (context: ReturnType<typeof startedCronService>) => Promise<void>,
  jobs: CronJob[] = [],
): Promise<void> {
  const store = await makeStorePath();
  if (jobs.length) {
    await writeCronStoreSnapshot({ storePath: store.storePath, jobs });
  }
  const context = startedCronService(store.storePath);
  await context.cron.start();
  try {
    await run(context);
  } finally {
    context.cron.stop();
    await store.cleanup();
  }
}

describe("a times schedule in the cron service", () => {
  it("is stored in canonical form and armed for the next time on its list", async () => {
    await withService(async ({ cron }) => {
      const job = await cron.add(
        timesJob({
          kind: "times",
          rules: [
            { days: ["mon"], times: ["16:00", "14:00"] },
            { days: [4], times: ["20:00", "13:00"] },
          ],
          tz: "UTC",
        }),
      );
      expect(job.schedule).toEqual({
        kind: "times",
        rules: [
          { days: ["mon"], times: ["14:00", "16:00"] },
          { days: ["thu"], times: ["13:00", "20:00"] },
        ],
        tz: "UTC",
      });
      expect(job.state.nextRunAtMs).toBe(Date.parse("2026-09-28T14:00:00.000Z"));
    });
  });

  it("stores a flat times and days, from before rules, as one rule", async () => {
    await withService(async ({ cron }) => {
      const job = await cron.add(timesJob({ kind: "times", times: ["17:30", "08:00"], days: ["fri"], tz: "UTC" }));
      expect(job.schedule).toEqual({ kind: "times", rules: [{ days: ["fri"], times: ["08:00", "17:30"] }], tz: "UTC" });
    });
  });

  it("refuses a schedule it cannot run, by name, and stores nothing", async () => {
    await withService(async ({ cron }) => {
      const refusal = cron.add(timesJob({ kind: "times", rules: [{ times: ["08:00"] }, { times: ["25:00"] }] }));
      await expect(refusal).rejects.toBeInstanceOf(CronJobParamError);
      await expect(refusal).rejects.toThrow(/schedule.rules\[1\].times: "25:00" is not a time of day/);
      expect(await cron.list({ includeDisabled: true })).toHaveLength(0);
    });
  });

  it("switches a cron job to times on update, recomputing the next run and dropping the stagger", async () => {
    await withService(async ({ cron }) => {
      const created = await cron.add({
        ...timesJob({}),
        schedule: { kind: "cron", expr: "0 * * * *", tz: "UTC" },
      });
      expect(created.schedule).toMatchObject({ kind: "cron", staggerMs: expect.any(Number) });

      const updated = await cron.update(created.id, {
        schedule: { kind: "times", rules: [{ times: ["13:15", "09:00"] }], tz: "UTC" },
      });
      expect(updated.schedule).toEqual({ kind: "times", rules: [{ times: ["09:00", "13:15"] }], tz: "UTC" });
      expect(updated.state.nextRunAtMs).toBe(Date.parse("2026-09-28T13:15:00.000Z"));
    });
  });

  it("leaves the stored job untouched when an update is refused", async () => {
    await withService(async ({ cron }) => {
      const created = await cron.add(timesJob({ kind: "times", rules: [{ times: ["08:00"] }], tz: "UTC" }));
      await expect(
        cron.update(created.id, {
          name: "renamed",
          schedule: { kind: "times", rules: [{ times: ["08:00"], days: ["someday"] }] } as never,
        }),
      ).rejects.toThrow(/"someday" is not a weekday/);
      const [stored] = await cron.list({ includeDisabled: true });
      expect(stored?.name).toBe("twice a day");
      expect(stored?.schedule).toEqual({ kind: "times", rules: [{ times: ["08:00"] }], tz: "UTC" });
    });
  });

  it("is armed for the following time on its list after it runs", async () => {
    await withService(async ({ cron, runIsolatedAgentJob }) => {
      const created = await cron.add(timesJob({ kind: "times", rules: [{ times: ["08:00", "17:30"] }], tz: "UTC" }));
      vi.setSystemTime(new Date("2026-09-28T17:30:00.000Z"));
      await cron.run(created.id, "due");
      expect(runIsolatedAgentJob).toHaveBeenCalledTimes(1);
      const [after] = await cron.list({ includeDisabled: true });
      expect(after?.state.lastRunAtMs).toBe(Date.parse("2026-09-28T17:30:00.000Z"));
      expect(after?.state.nextRunAtMs).toBe(Date.parse("2026-09-29T08:00:00.000Z"));
    });
  });

  it("replays one slot missed while the runtime was down, like a cron job", async () => {
    // Last ran on Monday 08:00; the runtime was down over 17:30 and restarts at
    // 18:00 with the next run already recomputed to Tuesday morning.
    vi.setSystemTime(new Date("2026-09-28T18:00:00.000Z"));
    const createdAtMs = Date.parse("2026-09-20T12:00:00.000Z");
    const stored: CronJob = {
      id: "times-missed",
      name: "twice a day",
      enabled: true,
      createdAtMs,
      updatedAtMs: createdAtMs,
      schedule: { kind: "times", rules: [{ times: ["08:00", "17:30"] }], tz: "UTC" },
      sessionTarget: "main",
      wakeMode: "next-sentry",
      payload: { kind: "systemEvent", text: "catch the missed slot" },
      state: {
        nextRunAtMs: Date.parse("2026-09-29T08:00:00.000Z"),
        lastRunAtMs: Date.parse("2026-09-28T08:00:00.000Z"),
        lastStatus: "ok",
      },
    };
    await withService(
      async ({ cron, enqueueSystemEvent }) => {
        expect(enqueueSystemEvent).toHaveBeenCalledWith("catch the missed slot", expect.anything());
        const [after] = await cron.list({ includeDisabled: true });
        expect(after?.state.lastRunAtMs).toBe(Date.parse("2026-09-28T18:00:00.000Z"));
        expect(after?.state.nextRunAtMs).toBe(Date.parse("2026-09-29T08:00:00.000Z"));
      },
      [stored],
    );
  });
});
