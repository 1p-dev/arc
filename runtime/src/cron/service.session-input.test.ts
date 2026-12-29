import { describe, expect, it, vi } from "vitest";
import { createCronServiceState, type CronServiceDeps } from "./service/state.js";
import { applyJobResult, executeJobCore } from "./service/timer.js";
import type { CronJob } from "./types.js";

type DeliverSessionInput = NonNullable<CronServiceDeps["deliverSessionInput"]>;

function createJob(maxRuns: number): CronJob {
  const now = Date.parse("2026-07-23T12:00:00.000Z");
  const sessionKey = "agent:main:aa:project-chat";
  return {
    id: "timer-1",
    name: "Timer",
    agentId: "main",
    sessionKey,
    enabled: true,
    createdAtMs: now,
    updatedAtMs: now,
    schedule: { kind: "every", everyMs: 60_000, anchorMs: now },
    sessionTarget: `session:${sessionKey}`,
    wakeMode: "now",
    payload: {
      kind: "sessionInput",
      systemMessage: "Check the server.",
      uiMessage: "Checking the server",
      maxRuns,
    },
    delivery: { mode: "none" },
    failureAlert: false,
    state: { nextRunAtMs: now + 60_000 },
  };
}

function createState(deliverSessionInput: DeliverSessionInput) {
  return createCronServiceState({
    cronEnabled: true,
    storePath: "jobs.json",
    nowMs: () => Date.parse("2026-07-23T12:01:00.000Z"),
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    enqueueSystemEvent: vi.fn(),
    requestSentryNow: vi.fn(),
    deliverSessionInput,
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
  });
}

describe("cron session callbacks", () => {
  it("hands the recorded channel route to the callback delivery", async () => {
    const deliver = vi.fn<DeliverSessionInput>().mockResolvedValue("accepted");
    const state = createState(deliver);
    const job = createJob(1);
    job.payload = {
      ...job.payload,
      kind: "sessionInput",
      route: { channel: "telegram", to: "telegram:123456", accountId: "default" },
    } as CronJob["payload"];

    await executeJobCore(state, job);
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        route: { channel: "telegram", to: "telegram:123456", accountId: "default" },
      }),
    );
  });

  // The callback's turn may drive a coding harness only on its maker's standing, and a last callback's job is gone
  // from the store by the time its turn starts, so the stamp rides the callback (`agents/harness-permissions/scheduled.ts`).
  it("carries the session that made the timer on the callback, and nothing for a timer with no stamp", async () => {
    const deliver = vi.fn<DeliverSessionInput>().mockResolvedValue("accepted");
    const state = createState(deliver);
    const stamped = { ...createJob(1), makerSessionKey: "agent:main:aa:project-chat" };

    await executeJobCore(state, stamped);
    await executeJobCore(state, createJob(1));
    const data = deliver.mock.calls.map(([request]) => request.data);
    expect(data[0]).toMatchObject({ timerId: "timer-1", makerSessionKey: "agent:main:aa:project-chat" });
    expect(data[1]).not.toHaveProperty("makerSessionKey");
  });

  // The review of lane G, G2: a timer a scheduled turn set carries that turn's jobs on each callback.
  it("carries the jobs the timer descends from on the callback, and nothing for a timer with none", async () => {
    const deliver = vi.fn<DeliverSessionInput>().mockResolvedValue("accepted");
    const state = createState(deliver);

    await executeJobCore(state, { ...createJob(1), parentJobs: ["job-w"] });
    await executeJobCore(state, createJob(1));
    const data = deliver.mock.calls.map(([request]) => request.data);
    expect(data[0]).toMatchObject({ timerId: "timer-1", parentJobs: ["job-w"] });
    expect(data[1]).not.toHaveProperty("parentJobs");
  });

  // Frank, 23 Nov 2026: "the timer ofc should carry the owner mark right?". A one-shot timer is deleted once it fires,
  // so who made it, and who made each job it descends from, is stamped on the callback here, from the job.
  it("stamps who made the timer, and each job it descends from, on the callback as it fires", async () => {
    const deliver = vi.fn<DeliverSessionInput>().mockResolvedValue("accepted");
    const state = createState(deliver);
    await executeJobCore(state, {
      ...createJob(1),
      makerSessionKey: "agent:main:aa:project-chat",
      parentJobs: ["job-w"],
      parentJobMakers: { "job-w": { writtenBy: "operator" } },
    });
    await executeJobCore(state, { ...createJob(1), writtenBy: "operator" });
    await executeJobCore(state, createJob(1));
    const data = deliver.mock.calls.map(([request]) => request.data);
    expect(data[0]?.scheduledJobMakers).toEqual({
      "timer-1": { makerSessionKey: "agent:main:aa:project-chat", timer: true },
      "job-w": { writtenBy: "operator" },
    });
    expect(data[1]?.scheduledJobMakers).toEqual({ "timer-1": { writtenBy: "operator", timer: true } });
    // A timer that records no maker is stamped as one, so the rule refuses it without looking it up.
    expect(data[2]?.scheduledJobMakers).toEqual({ "timer-1": { timer: true } });
  });

  it("collapses only clean homogeneous same-maker timer chains and keeps mixed, unstamped, or overflowed parentJobs intact", async () => {
    const deliver = vi.fn<DeliverSessionInput>().mockResolvedValue("accepted");
    const state = createState(deliver);
    const MAKER = "agent:main:aa:project-chat";
    const SAME_STAMP = { makerSessionKey: MAKER, timer: true as const };

    // 1. Clean homogeneous same-maker timer chain collapses parentJobs.
    await executeJobCore(state, {
      ...createJob(1),
      id: "timer-only-same",
      makerSessionKey: MAKER,
      parentJobs: ["timer-prev-2", "timer-prev-1"],
      parentJobMakers: { "timer-prev-2": SAME_STAMP, "timer-prev-1": SAME_STAMP },
    });

    // 2. Mixed-maker chain stays completely uncollapsed.
    await executeJobCore(state, {
      ...createJob(1),
      id: "timer-mixed",
      makerSessionKey: MAKER,
      parentJobs: ["timer-2", "timer-1", "job-op"],
      parentJobMakers: {
        "timer-2": SAME_STAMP,
        "timer-1": SAME_STAMP,
        "job-op": { writtenBy: "operator" },
      },
    });

    // 3. Overflowed 17-parent same-maker timer keeps all 17 parentJobs intact.
    const overflow17 = Array.from({ length: 17 }, (_, i) => `over-${i + 1}`);
    await executeJobCore(state, {
      ...createJob(1),
      id: "timer-overflow-same",
      makerSessionKey: MAKER,
      parentJobs: overflow17,
      parentJobMakers: Object.fromEntries(overflow17.map((id) => [id, SAME_STAMP])),
    });

    // 4. Overflowed 17-parent timer with an unstamped 17th parent keeps all 17 parentJobs intact.
    const overflow16PlusUnstamped = [...Array.from({ length: 16 }, (_, i) => `in-${i + 1}`), "unstamped-17"];
    await executeJobCore(state, {
      ...createJob(1),
      id: "timer-overflow-unstamped",
      makerSessionKey: MAKER,
      parentJobs: overflow16PlusUnstamped,
      parentJobMakers: Object.fromEntries(overflow16PlusUnstamped.slice(0, 16).map((id) => [id, SAME_STAMP])),
    });

    const data = deliver.mock.calls.map(([request]) => request.data);
    expect(data[0]).not.toHaveProperty("parentJobs");
    expect(data[0]?.scheduledJobMakers).toEqual({ "timer-only-same": SAME_STAMP });

    expect(data[1]).toMatchObject({
      timerId: "timer-mixed",
      parentJobs: ["timer-2", "timer-1", "job-op"],
      scheduledJobMakers: {
        "timer-mixed": SAME_STAMP,
        "timer-2": SAME_STAMP,
        "timer-1": SAME_STAMP,
        "job-op": { writtenBy: "operator" },
      },
    });

    expect(data[2]?.parentJobs).toEqual(overflow17);
    expect(data[3]?.parentJobs).toEqual(overflow16PlusUnstamped);
  });

  it("uses a stable occurrence key until the durable run count advances", async () => {
    const deliver = vi.fn<DeliverSessionInput>().mockResolvedValue("accepted");
    const state = createState(deliver);
    const job = createJob(3);

    const first = await executeJobCore(state, job);
    const replay = await executeJobCore(state, job);
    expect(deliver.mock.calls.map(([request]) => request.idempotencyKey)).toEqual([
      "timer:timer-1:1",
      "timer:timer-1:1",
    ]);

    const firstDelete = applyJobResult(state, job, {
      status: first.status,
      deliveryOutcome: "not-requested",
      startedAt: Date.parse("2026-07-23T12:01:00.000Z"),
      endedAt: Date.parse("2026-07-23T12:01:01.000Z"),
    });
    expect(firstDelete).toBe(false);
    expect(job.state.completedRuns).toBe(1);

    await executeJobCore(state, job);
    expect(deliver.mock.calls.at(-1)?.[0].idempotencyKey).toBe("timer:timer-1:2");
    expect(replay.status).toBe("ok");
  });

  it("deletes a repeating timer after its bounded callback count", () => {
    const state = createState(vi.fn<DeliverSessionInput>().mockResolvedValue("accepted"));
    const job = createJob(2);
    const first = applyJobResult(state, job, {
      status: "ok",
      deliveryOutcome: "not-requested",
      startedAt: Date.parse("2026-07-23T12:01:00.000Z"),
      endedAt: Date.parse("2026-07-23T12:01:01.000Z"),
    });
    const second = applyJobResult(state, job, {
      status: "ok",
      deliveryOutcome: "not-requested",
      startedAt: Date.parse("2026-07-23T12:02:00.000Z"),
      endedAt: Date.parse("2026-07-23T12:02:01.000Z"),
    });

    expect(first).toBe(false);
    expect(second).toBe(true);
    expect(job.state.completedRuns).toBe(2);
  });

  it("consumes and removes a callback whose originating chat was deleted", async () => {
    const state = createState(vi.fn<DeliverSessionInput>().mockResolvedValue("dropped"));
    const job = createJob(1);

    const result = await executeJobCore(state, job);
    const shouldDelete = applyJobResult(state, job, {
      status: result.status,
      error: result.error,
      deliveryOutcome: "not-requested",
      startedAt: Date.parse("2026-07-23T12:01:00.000Z"),
      endedAt: Date.parse("2026-07-23T12:01:01.000Z"),
    });

    expect(result.status).toBe("skipped");
    expect(shouldDelete).toBe(true);
  });

  it("carries setBy on timer-callback data and defaults older jobs without it to agent", async () => {
    const deliver = vi.fn<DeliverSessionInput>().mockResolvedValue("accepted");
    const state = createState(deliver);

    const personJob = createJob(1);
    if (personJob.payload.kind === "sessionInput") {
      personJob.payload = { ...personJob.payload, setBy: "person" };
    }

    const agentJob = createJob(1);
    if (agentJob.payload.kind === "sessionInput") {
      agentJob.payload = { ...agentJob.payload, setBy: "agent" };
    }

    const legacyJob = createJob(1);

    await executeJobCore(state, personJob);
    await executeJobCore(state, agentJob);
    await executeJobCore(state, legacyJob);

    const setByValues = deliver.mock.calls.map(([request]) => request.data.setBy);
    expect(setByValues).toEqual(["person", "agent", "agent"]);
  });
});
