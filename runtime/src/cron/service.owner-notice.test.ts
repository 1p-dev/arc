import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CronOwnerNotice } from "./owner-notice.js";
import { CronService } from "./service.js";
import { timeoutErrorMessage } from "./service/timeout-policy.js";
import type { CronJobCreate } from "./types.js";

type CronServiceParams = ConstructorParameters<typeof CronService>[0];

const noopLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

async function makeStorePath() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "easy-cron-owner-notice-"));
  return {
    storePath: path.join(dir, "cron", "jobs.json"),
    cleanup: async () => {
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

function jobSpec(overrides: Partial<CronJobCreate> = {}): CronJobCreate {
  return {
    name: "Morning triage",
    enabled: true,
    schedule: { kind: "every", everyMs: 24 * 60 * 60_000 },
    sessionTarget: "isolated",
    wakeMode: "next-sentry",
    payload: { kind: "agentTurn", message: "triage the inbox", timeoutSeconds: 600 },
    delivery: { mode: "none" },
    ...overrides,
  } as CronJobCreate;
}

/**
 * A service wired the way the gateway wires it, minus the channels: the owner
 * notice is captured instead of being delivered into a chat.
 */
async function withCron(
  params: {
    runIsolatedAgentJob: NonNullable<CronServiceParams["runIsolatedAgentJob"]>;
    sendCronFailureAlert?: NonNullable<CronServiceParams["sendCronFailureAlert"]>;
  },
  body: (ctx: { cron: CronService; notices: CronOwnerNotice[] }) => Promise<void>,
): Promise<void> {
  const store = await makeStorePath();
  const notices: CronOwnerNotice[] = [];
  const cron = new CronService({
    storePath: store.storePath,
    cronEnabled: true,
    log: noopLogger,
    enqueueSystemEvent: vi.fn(),
    requestSentryNow: vi.fn(),
    runIsolatedAgentJob: params.runIsolatedAgentJob,
    ...(params.sendCronFailureAlert ? { sendCronFailureAlert: params.sendCronFailureAlert } : {}),
    notifyCronJobOwner: async ({ notice }) => {
      notices.push(notice);
    },
  });
  await cron.start();
  try {
    await body({ cron, notices });
  } finally {
    cron.stop();
    await store.cleanup();
  }
}

describe("CronService owner notices", () => {
  it("tells the owner the first time a run fails, with no alert configured", async () => {
    await withCron(
      { runIsolatedAgentJob: vi.fn(async () => ({ status: "error" as const, error: "provider returned 500" })) },
      async ({ cron, notices }) => {
        const job = await cron.add(jobSpec());
        await cron.run(job.id, "force");
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatchObject({ outcome: "failed", consecutiveErrors: 1, jobId: job.id });
      },
    );
  });

  it("records a run stopped at its own ceiling as a timeout", async () => {
    // The real ceiling, not a runner that claims one: the race in
    // executeJobCoreWithTimeout is what has to classify the abort.
    await withCron(
      {
        runIsolatedAgentJob: async ({ abortSignal }) =>
          await new Promise((resolve) => {
            abortSignal?.addEventListener("abort", () => resolve({ status: "error", error: "aborted" }), {
              once: true,
            });
          }),
      },
      async ({ cron, notices }) => {
        const job = await cron.add(jobSpec({ payload: { kind: "agentTurn", message: "hang", timeoutSeconds: 1 } }));
        await cron.run(job.id, "force");
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatchObject({ outcome: "timed-out", timeoutSeconds: 1 });
        expect(cron.getJob(job.id)?.state.lastError).toBe(timeoutErrorMessage());
      },
    );
  });

  it("does not go silent when the ceiling is hit day after day (#the two-day silence)", async () => {
    // The regression this feature exists for: a daily task hit its timeout
    // ceiling on every run for two days and said nothing at all. Every run
    // must not speak either -- runs 1, 2, 4 and 8 do.
    await withCron(
      {
        runIsolatedAgentJob: vi.fn(async () => ({
          status: "error" as const,
          error: timeoutErrorMessage(),
          errorKind: "timeout" as const,
        })),
      },
      async ({ cron, notices }) => {
        const job = await cron.add(jobSpec());
        for (let run = 0; run < 8; run++) {
          await cron.run(job.id, "force");
        }
        expect(notices.map((notice) => notice.consecutiveErrors)).toEqual([1, 2, 4, 8]);
        expect(notices.every((notice) => notice.outcome === "timed-out")).toBe(true);
        expect(notices.every((notice) => notice.timeoutSeconds === 600)).toBe(true);
        expect(cron.getJob(job.id)?.state.lastOwnerNoticeStreak).toBe(8);
      },
    );
  });

  it("reaches the owner when the job's own delivery path is what failed", async () => {
    // The notice never touches the job's delivery target, so a task whose only
    // route out is broken still reports it.
    const sendCronFailureAlert = vi.fn(async () => undefined);
    await withCron(
      {
        sendCronFailureAlert,
        runIsolatedAgentJob: vi.fn(async () => ({
          status: "error" as const,
          error: "Channel is required when multiple channels are configured",
          errorKind: "delivery-target" as const,
        })),
      },
      async ({ cron, notices }) => {
        const job = await cron.add(jobSpec({ delivery: { mode: "announce", channel: "telegram", to: "19098680" } }));
        await cron.run(job.id, "force");
        expect(notices).toHaveLength(1);
        expect(notices[0]?.outcome).toBe("delivery-failed");
        // No failureAlert on the job and none enabled globally: the old route
        // stays silent, which is exactly why this one had to exist.
        expect(sendCronFailureAlert).not.toHaveBeenCalled();
      },
    );
  });

  it("says when a broken schedule is working again, once", async () => {
    let fail = true;
    await withCron(
      {
        runIsolatedAgentJob: vi.fn(async () =>
          fail
            ? { status: "error" as const, error: "provider returned 500" }
            : { status: "ok" as const, summary: "12 messages triaged" },
        ),
      },
      async ({ cron, notices }) => {
        const job = await cron.add(jobSpec());
        await cron.run(job.id, "force");
        await cron.run(job.id, "force");
        fail = false;
        await cron.run(job.id, "force");
        await cron.run(job.id, "force");
        expect(notices.map((notice) => notice.outcome)).toEqual(["failed", "failed", "recovered"]);
        expect(notices.at(-1)).toMatchObject({ consecutiveErrors: 2 });
        expect(cron.getJob(job.id)?.state.lastOwnerNoticeStreak).toBeUndefined();
      },
    );
  });

  it("stays quiet on a successful run and on failureAlert: false", async () => {
    await withCron(
      { runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const, summary: "nothing to do" })) },
      async ({ cron, notices }) => {
        const job = await cron.add(jobSpec());
        await cron.run(job.id, "force");
        expect(notices).toHaveLength(0);
      },
    );

    await withCron(
      { runIsolatedAgentJob: vi.fn(async () => ({ status: "error" as const, error: "provider returned 500" })) },
      async ({ cron, notices }) => {
        const job = await cron.add(jobSpec({ failureAlert: false }));
        await cron.run(job.id, "force");
        await cron.run(job.id, "force");
        expect(notices).toHaveLength(0);
      },
    );
  });
});
