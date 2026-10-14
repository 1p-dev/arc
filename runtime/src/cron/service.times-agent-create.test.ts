/**
 * An agent sets a job with two rules unaided, and it runs when the rules say.
 *
 * The whole path a model's call takes, with only the edges faked: the cron
 * tool builds the call, the gateway handler normalizes and validates it, the
 * real cron service stores it, and the real timer fires it. "Mondays at 14:00
 * and 16:00, Thursdays at 13:00 and 20:00" is one job, and each rule fires on
 * its own days only.
 */
import { describe, expect, it, vi } from "vitest";
import { createCronTool } from "../agents/tools/cron-tool.js";
import { cronHandlers } from "../gateway/server-methods/cron.js";
import { CronService } from "./service.js";
import { createFinishedBarrier, setupCronServiceSuite } from "./service.test-harness.js";
import type { CronJob } from "./types.js";

vi.mock("./delivery-preflight.js", () => ({
  checkCronDeliveryResolvable: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: vi.fn(() => ({ channels: {} })),
}));

vi.mock("../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/agent-scope.js")>()),
  resolveDefaultAgentId: vi.fn(() => "main"),
}));

// Sunday 18 October 2026, midday UTC; London is on summer time until the 25th.
const { logger, makeStorePath } = setupCronServiceSuite({
  prefix: "player-one-cron-times-agent-",
  baseTimeIso: "2026-10-18T12:00:00.000Z",
});

/** The tool's gateway, answered by the real cron handlers over the real service. */
function toolOverRealGateway(cron: CronService) {
  return createCronTool(
    {},
    {
      callGatewayTool: (async (method: string, _opts: unknown, params: unknown) => {
        if (method === "project.entity.created") {
          return { ok: true };
        }
        const respond = vi.fn();
        await cronHandlers[method]?.({
          params: params as never,
          respond: respond as never,
          context: { cron, logGateway: { info: vi.fn() } } as never,
          client: null as never,
          req: { type: "req", id: "req-1", method },
          isWebchatConnect: () => false,
        });
        const [ok, payload, error] = (respond.mock.calls[0] ?? []) as [boolean, unknown, { message?: string }];
        if (!ok) {
          throw new Error(error?.message ?? `${method} failed`);
        }
        return payload;
      }) as never,
    },
  );
}

async function fireNext(cron: CronService, finished: ReturnType<typeof createFinishedBarrier>, job: CronJob) {
  const dueAt = job.state.nextRunAtMs as number;
  const done = finished.waitForOk(job.id);
  let settled = false;
  void done.then(() => {
    settled = true;
  });
  vi.setSystemTime(new Date(dueAt + 5));
  // The next timer may be the session reaper's rather than the job's, so step
  // until the run has finished (a handful of ticks at most).
  for (let tick = 0; tick < 5 && !settled; tick += 1) {
    await vi.advanceTimersToNextTimerAsync();
  }
  await done;
  const [after] = await cron.list({ includeDisabled: true });
  return after;
}

describe("an agent creating a job with two rules", () => {
  it("stores one job, and each rule fires on its own days and times", async () => {
    const store = await makeStorePath();
    const finished = createFinishedBarrier();
    const enqueueSystemEvent = vi.fn();
    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      log: logger,
      enqueueSystemEvent,
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })) as never,
      onEvent: finished.onEvent,
    });
    await cron.start();
    try {
      const tool = toolOverRealGateway(cron);
      // What a model writes from the tool description alone: numbers for
      // weekdays, times out of order and unpadded.
      await tool.execute("call-1", {
        action: "add",
        job: {
          name: "Clinic check-in",
          schedule: {
            kind: "times",
            rules: [
              { days: ["mon"], times: ["16:00", "14:00"] },
              { days: [4], times: ["20:00", "13:00"] },
            ],
            tz: "Europe/London",
          },
          sessionTarget: "main",
          wakeMode: "next-sentry",
          payload: { kind: "systemEvent", text: "check in" },
        },
      });

      const jobs = await cron.list({ includeDisabled: true });
      expect(jobs).toHaveLength(1);
      const [job] = jobs as [CronJob];
      expect(job.schedule).toEqual({
        kind: "times",
        rules: [
          { days: ["mon"], times: ["14:00", "16:00"] },
          { days: ["thu"], times: ["13:00", "20:00"] },
        ],
        tz: "Europe/London",
      });
      expect(new Date(job.state.nextRunAtMs as number).toISOString()).toBe("2026-10-19T13:00:00.000Z");

      // Fire through the real timer, four times: Monday's two, then Thursday's.
      const fired: string[] = [];
      let current = job;
      for (let index = 0; index < 4; index += 1) {
        fired.push(new Date(current.state.nextRunAtMs as number).toISOString());
        current = await fireNext(cron, finished, current);
      }
      expect(fired).toEqual([
        "2026-10-19T13:00:00.000Z", // Mon 14:00 BST
        "2026-10-19T15:00:00.000Z", // Mon 16:00 BST
        "2026-10-22T12:00:00.000Z", // Thu 13:00 BST
        "2026-10-22T19:00:00.000Z", // Thu 20:00 BST
      ]);
      expect(enqueueSystemEvent).toHaveBeenCalledTimes(4);
      // After the clocks go back, Monday 14:00 is 14:00 UTC.
      expect(new Date(current.state.nextRunAtMs as number).toISOString()).toBe("2026-10-26T14:00:00.000Z");
    } finally {
      cron.stop();
      await store.cleanup();
    }
  });

  it("can move its own job to new rules with reschedule-self", async () => {
    const store = await makeStorePath();
    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      log: logger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })) as never,
    });
    await cron.start();
    try {
      const created = await cron.add({
        name: "hourly",
        enabled: true,
        schedule: { kind: "every", everyMs: 3_600_000 },
        sessionTarget: "main",
        wakeMode: "next-sentry",
        payload: { kind: "systemEvent", text: "tick" },
      });
      const tool = createCronTool(
        { agentSessionKey: `agent:main:cron:${created.id}` },
        {
          callGatewayTool: (async (method: string, _opts: unknown, params: unknown) => {
            const respond = vi.fn();
            await cronHandlers[method]?.({
              params: params as never,
              respond: respond as never,
              context: { cron, logGateway: { info: vi.fn() } } as never,
              client: null as never,
              req: { type: "req", id: "req-2", method },
              isWebchatConnect: () => false,
            });
            return (respond.mock.calls[0] as unknown[] | undefined)?.[1];
          }) as never,
        },
      );

      await tool.execute("call-2", {
        action: "reschedule-self",
        rules: [{ days: ["sat", "sun"], times: ["10:00"] }, { times: ["07:30"] }],
        tz: "UTC",
      });

      const [after] = await cron.list({ includeDisabled: true });
      expect(after?.schedule).toEqual({
        kind: "times",
        rules: [{ days: ["sat", "sun"], times: ["10:00"] }, { times: ["07:30"] }],
        tz: "UTC",
      });
      // Sunday 18 October, 12:00 UTC: the next is Monday's 07:30.
      expect(new Date(after?.state.nextRunAtMs as number).toISOString()).toBe("2026-10-19T07:30:00.000Z");
    } finally {
      cron.stop();
      await store.cleanup();
    }
  });
});
