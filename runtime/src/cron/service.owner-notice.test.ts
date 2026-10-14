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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-cron-owner-notice-"));
  return {
    storePath: path.join(dir, "cron", "jobs.json"),
    cleanup: async () => {
      // cron.stop() does not wait for a store write already in flight, so the
      // rm can race it and hit ENOTEMPTY; retrying lets that write finish.
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
    cronConfig?: CronServiceParams["cronConfig"];
    /** Answer the way the session-input queue does. Defaults to accepting. */
    deliveryReceipt?: () => Promise<"accepted" | "dropped">;
  },
  body: (ctx: { cron: CronService; notices: CronOwnerNotice[] }) => Promise<void>,
): Promise<void> {
  const store = await makeStorePath();
  const notices: CronOwnerNotice[] = [];
  const cron = new CronService({
    storePath: store.storePath,
    cronEnabled: true,
    log: noopLogger,
    ...(params.cronConfig ? { cronConfig: params.cronConfig } : {}),
    enqueueSystemEvent: vi.fn(),
    requestSentryNow: vi.fn(),
    runIsolatedAgentJob: params.runIsolatedAgentJob,
    ...(params.sendCronFailureAlert ? { sendCronFailureAlert: params.sendCronFailureAlert } : {}),
    notifyCronJobOwner: async ({ notice }) => {
      notices.push(notice);
      return params.deliveryReceipt ? await params.deliveryReceipt() : "accepted";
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

/**
 * Let the deferred acceptance write land before reading the job's state.
 *
 * The scheduler marks a notice as delivered only once the queue has answered,
 * and does it under the store lock. `list` takes the same lock, and the lock is
 * FIFO, so queueing behind it is exact rather than a sleep.
 */
async function settle(cron: CronService) {
  await cron.list({ includeDisabled: true });
  await cron.list({ includeDisabled: true });
}

describe("CronService owner notices", () => {
  it("tells the owner the first time a run fails, with no alert configured", async () => {
    await withCron(
      { runIsolatedAgentJob: vi.fn(async () => ({ status: "error" as const, error: "provider returned 500" })) },
      async ({ cron, notices }) => {
        const job = await cron.add(jobSpec());
        await cron.run(job.id, "force");
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatchObject({ outcome: "failed", failureCount: 1, jobId: job.id });
      },
    );
  });

  it("records a run stopped at its own ceiling as a timeout, with that ceiling", async () => {
    // The real ceiling, not a runner that claims one: the race in
    // executeJobCoreWithTimeout is what has to classify the abort and stamp
    // the number that fired.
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

  it("does not go silent when the ceiling is hit day after day (the two-day silence)", async () => {
    // The regression this feature exists for: a daily task hit its timeout
    // ceiling on every run for two days and said nothing at all. Every run
    // must not speak either -- failures 1, 2, 4 and 8 do.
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
          await settle(cron);
        }
        expect(notices.map((notice) => notice.failureCount)).toEqual([1, 2, 4, 8]);
        expect(notices.every((notice) => notice.outcome === "timed-out")).toBe(true);
        expect(cron.getJob(job.id)?.state.ownerIncidentFailures).toBe(8);
        expect(cron.getJob(job.id)?.state.ownerIncidentNotifiedAt).toBe(8);
      },
    );
  });

  it("reports a flapping schedule at most four times in twelve runs", async () => {
    // F1: a single success used to reset the cadence, so fail/ok alternation
    // produced two model turns per cycle for ever.
    let fail = true;
    await withCron(
      {
        runIsolatedAgentJob: vi.fn(async () => {
          fail = !fail;
          return fail
            ? { status: "error" as const, error: "provider returned 500" }
            : { status: "ok" as const, summary: "12 messages triaged" };
        }),
      },
      async ({ cron, notices }) => {
        const job = await cron.add(jobSpec());
        for (let run = 0; run < 12; run++) {
          await cron.run(job.id, "force");
          await settle(cron);
        }
        expect(notices.length).toBeLessThanOrEqual(4);
        expect(notices.some((notice) => notice.outcome === "recovered")).toBe(false);
      },
    );
  });

  it("keeps reaching the owner when runs are cancelled between failures", async () => {
    // F3: a cancel is recorded "skipped", which used to reset the failure
    // count while leaving the threshold alone, silencing the owner for good.
    let cancelNext = false;
    await withCron(
      {
        runIsolatedAgentJob: vi.fn(async () => {
          cancelNext = !cancelNext;
          return cancelNext
            ? { status: "error" as const, error: "provider returned 500" }
            : { status: "skipped" as const, error: "cron: run cancelled (operator)" };
        }),
      },
      async ({ cron, notices }) => {
        const job = await cron.add(jobSpec());
        for (let run = 0; run < 5; run++) {
          await cron.run(job.id, "force");
          await settle(cron);
        }
        expect(notices.map((notice) => notice.failureCount)).toEqual([1, 2]);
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

  it("reports a run that produced its report and could not send it", async () => {
    // The run itself stays `ok`: only the delivery failed. The signal is the
    // delivery step's own verdict, never the `delivered`/`deliveryAttempted`
    // pair -- a deliberate stale drop carries exactly that pair. The real
    // producers are driven in `owner-notice.producers.test.ts`.
    await withCron(
      {
        runIsolatedAgentJob: vi.fn(async () => ({
          status: "ok" as const,
          summary: "12 messages triaged",
          delivered: false,
          deliveryAttempted: true,
          deliveryOutcome: "missed" as const,
        })),
      },
      async ({ cron, notices }) => {
        const job = await cron.add(jobSpec({ delivery: { mode: "announce", channel: "telegram", to: "19098680" } }));
        await cron.run(job.id, "force");
        expect(notices).toHaveLength(1);
        expect(notices[0]?.outcome).toBe("delivery-failed");
        expect(cron.getJob(job.id)?.state.lastRunStatus).toBe("ok");
      },
    );
  });

  it("says nothing while a one-shot is still retrying a transient error", async () => {
    // F4: the notice used to fire before the retry decision, so a reminder
    // that hit a rate limit reported at attempts 1 and 2 and then again at 4.
    await withCron(
      {
        cronConfig: { retry: { maxAttempts: 3 } },
        runIsolatedAgentJob: vi.fn(async () => ({ status: "error" as const, error: "429 rate limit" })),
      },
      async ({ cron, notices }) => {
        const job = await cron.add(
          jobSpec({
            schedule: { kind: "at", at: new Date(Date.now() + 60_000).toISOString() },
            deleteAfterRun: true,
          }),
        );
        for (let attempt = 0; attempt < 3; attempt++) {
          await cron.run(job.id, "force");
          await settle(cron);
          expect(notices, `attempt ${attempt + 1} must stay quiet while a retry is pending`).toHaveLength(0);
        }
        // Retries exhausted: the failure has settled, and it is reported once.
        await cron.run(job.id, "force");
        await settle(cron);
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatchObject({ outcome: "failed", failureCount: 1 });
      },
    );
  });

  it("keeps the cadence slot when the queue drops the notice", async () => {
    // F6: every schedule on a tenant fails at once when the provider is dead,
    // which is exactly when the notice turn fails too. Spending the slot then
    // doubles the wait before the owner hears anything.
    let accept = false;
    await withCron(
      {
        deliveryReceipt: async () => (accept ? "accepted" : "dropped"),
        runIsolatedAgentJob: vi.fn(async () => ({ status: "error" as const, error: "provider returned 500" })),
      },
      async ({ cron, notices }) => {
        const job = await cron.add(jobSpec());
        await cron.run(job.id, "force");
        await settle(cron);
        expect(cron.getJob(job.id)?.state.ownerIncidentNotifiedAt).toBeUndefined();

        accept = true;
        await cron.run(job.id, "force");
        await settle(cron);
        expect(notices.map((notice) => notice.failureCount)).toEqual([1, 2]);
        expect(cron.getJob(job.id)?.state.ownerIncidentNotifiedAt).toBe(2);
      },
    );
  });

  it("survives a notifier that throws synchronously", async () => {
    const store = await makeStorePath();
    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "error" as const, error: "provider returned 500" })),
      notifyCronJobOwner: (() => {
        throw new Error("no session store");
      }) as unknown as NonNullable<CronServiceParams["notifyCronJobOwner"]>,
    });
    await cron.start();
    const job = await cron.add(jobSpec());
    await cron.run(job.id, "force");
    // The run's own bookkeeping is the record everything else reads, so it has
    // to survive a broken notifier intact.
    expect(cron.getJob(job.id)?.state.consecutiveErrors).toBe(1);
    expect(cron.getJob(job.id)?.state.nextRunAtMs).toBeGreaterThan(0);
    cron.stop();
    await store.cleanup();
  });

  it("says when a broken schedule is working again, once and only after three clean runs", async () => {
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
        await settle(cron);
        fail = false;
        await cron.run(job.id, "force");
        await cron.run(job.id, "force");
        await settle(cron);
        expect(notices.map((notice) => notice.outcome)).toEqual(["failed", "failed"]);
        await cron.run(job.id, "force");
        await settle(cron);
        expect(notices.map((notice) => notice.outcome)).toEqual(["failed", "failed", "recovered"]);
        expect(notices.at(-1)).toMatchObject({ failureCount: 2 });
        await cron.run(job.id, "force");
        await settle(cron);
        expect(notices).toHaveLength(3);
        expect(cron.getJob(job.id)?.state.ownerIncidentFailures).toBeUndefined();
      },
    );
  });

  it("starts afresh when a disabled schedule is re-enabled", async () => {
    // The operator turning it back on is saying "try again", so the first
    // failure after the fix is reported rather than sitting under the old
    // doubled threshold.
    await withCron(
      { runIsolatedAgentJob: vi.fn(async () => ({ status: "error" as const, error: "provider returned 500" })) },
      async ({ cron, notices }) => {
        const job = await cron.add(jobSpec());
        await cron.run(job.id, "force");
        await cron.run(job.id, "force");
        await settle(cron);
        expect(notices).toHaveLength(2);

        await cron.update(job.id, { enabled: false });
        await cron.update(job.id, { enabled: true });
        expect(cron.getJob(job.id)?.state.ownerIncidentNotifiedAt).toBeUndefined();

        await cron.run(job.id, "force");
        await settle(cron);
        expect(notices.map((notice) => notice.failureCount)).toEqual([1, 2, 1]);
      },
    );
  });

  it("does not let a late acceptance re-arm a closed incident", async () => {
    // Three successes can close the incident while the notice is still in the
    // queue. Marking it then would silence the NEXT incident's first failures.
    let release: (value: "accepted") => void = () => {};
    const held = new Promise<"accepted">((resolve) => {
      release = resolve;
    });
    let fail = true;
    let firstNotice = true;
    await withCron(
      {
        deliveryReceipt: async () => {
          if (!firstNotice) {
            return "accepted";
          }
          firstNotice = false;
          return await held;
        },
        runIsolatedAgentJob: vi.fn(async () =>
          fail
            ? { status: "error" as const, error: "provider returned 500" }
            : { status: "ok" as const, summary: "12 messages triaged" },
        ),
      },
      async ({ cron, notices }) => {
        const job = await cron.add(jobSpec());
        await cron.run(job.id, "force");
        fail = false;
        for (let run = 0; run < 3; run++) {
          await cron.run(job.id, "force");
        }
        await settle(cron);
        expect(cron.getJob(job.id)?.state.ownerIncidentFailures).toBeUndefined();

        release("accepted");
        await settle(cron);
        expect(cron.getJob(job.id)?.state.ownerIncidentNotifiedAt).toBeUndefined();

        fail = true;
        await cron.run(job.id, "force");
        await settle(cron);
        expect(notices.map((notice) => notice.failureCount)).toEqual([1, 1]);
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
