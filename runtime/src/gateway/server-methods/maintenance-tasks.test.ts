import { describe, expect, it, vi } from "vitest";
import {
  maintenanceTaskStatus,
  type MaintenanceTaskControlResult,
  type MaintenanceTaskRefusal,
  type MaintenanceTasksControl,
  type MaintenanceTasksList,
  type MaintenanceTaskView,
} from "../maintenance-tasks.js";
import { maintenanceTasksHandlers } from "./maintenance-tasks.js";

/**
 * The `maintenance.tasks.*` methods against a fake scheduler. The fake keeps
 * the contract's rules for the controls (`../maintenance-tasks.ts`), so these
 * tests also say what the scheduler is expected to answer.
 */

type Method = keyof typeof maintenanceTasksHandlers;
type Result = { ok: boolean; payload?: unknown; error?: { code: string; message: string; details?: unknown } };

const NOW = Date.UTC(2026, 9, 17, 12, 0, 0);

function view(name: string, overrides: Partial<MaintenanceTaskView> = {}): MaintenanceTaskView {
  const empty = { runs: 0, failures: 0, totalMs: 0, averageMs: null, longestMs: null, syncMs: 0, longestSyncMs: null };
  return {
    name,
    label: name,
    description: `What ${name} does.`,
    intervalMs: 60_000,
    pausable: true,
    status: "waiting",
    pausedAt: null,
    runningSince: null,
    runningLong: false,
    runNowRequestedAt: null,
    nextDueAt: NOW + 60_000,
    lastRun: null,
    lastFailure: null,
    thisHour: empty,
    sinceStart: empty,
    ...overrides,
  };
}

/** A scheduler that keeps the contract's rules over a handful of tasks. */
function fakeControl(initial: MaintenanceTaskView[], opts: { stopped?: boolean } = {}) {
  const tasks = new Map(initial.map((task) => [task.name, { ...task }]));
  const restate = (task: MaintenanceTaskView): MaintenanceTaskView => {
    task.status = maintenanceTaskStatus({
      paused: task.pausedAt !== null,
      running: task.runningSince !== null,
      runningLong: task.runningLong,
    });
    return { ...task };
  };
  const control = (
    name: string,
    act: (task: MaintenanceTaskView) => MaintenanceTaskRefusal | null,
  ): MaintenanceTaskControlResult => {
    const task = tasks.get(name);
    if (!task) {
      return { ok: false, refusal: "unknown_task", task: null };
    }
    const refusal = opts.stopped ? "scheduler_stopped" : act(task);
    return refusal ? { ok: false, refusal, task: restate(task) } : { ok: true, task: restate(task) };
  };
  const fake: MaintenanceTasksControl = {
    listTasks: () => ({
      startedAt: NOW - 60 * 60_000,
      hourStartedAt: NOW - 10 * 60_000,
      stopped: opts.stopped ?? false,
      tasks: [...tasks.values()].map(restate),
    }),
    pause: vi.fn((name: string) =>
      control(name, (task) => {
        if (!task.pausable) {
          return "not_pausable";
        }
        if (task.pausedAt !== null) {
          return "already_paused";
        }
        task.pausedAt = NOW;
        task.runNowRequestedAt = null;
        task.nextDueAt = null;
        return null;
      }),
    ),
    resume: vi.fn((name: string) =>
      control(name, (task) => {
        if (task.pausedAt === null) {
          return "not_paused";
        }
        task.pausedAt = null;
        task.nextDueAt = NOW + task.intervalMs;
        return null;
      }),
    ),
    runNow: vi.fn((name: string) =>
      control(name, (task) => {
        if (task.runningSince !== null) {
          return "already_running";
        }
        if (task.runNowRequestedAt !== null) {
          return "already_queued";
        }
        task.runNowRequestedAt = NOW;
        return null;
      }),
    ),
  };
  return fake;
}

/** The control-plane actor fields the client above logs as. */
const ACTOR = "actor=webchat-ui device=device-test-1 ip=203.0.113.7 conn=conn-1";

async function call(
  method: Method,
  params: Record<string, unknown>,
  maintenanceTasks: MaintenanceTasksControl | undefined,
): Promise<Result & { logged: string[] }> {
  let result: Result | null = null;
  const logged: string[] = [];
  const handler = maintenanceTasksHandlers[method];
  await handler({
    params,
    respond: (ok: boolean, payload?: unknown, error?: Result["error"]) => {
      result = { ok, payload, error };
    },
    // A web UI client as the gateway sees it after connect. A documentation address, not a real one.
    client: {
      connId: "conn-1",
      clientIp: "203.0.113.7",
      connect: { client: { id: "webchat-ui" }, device: { id: "device-test-1" } },
    },
    context: { maintenanceTasks, logGateway: { info: (line: string) => logged.push(line) } },
  } as unknown as Parameters<typeof handler>[0]);
  if (!result) {
    throw new Error(`${method} did not respond`);
  }
  return { ...(result as Result), logged };
}

const TASKS = () => [
  view("media-cleanup", { label: "Media cleanup" }),
  view("gateway-health-refresh", { label: "Channel and provider health check", pausable: false }),
  view("chat-index-orphan-sweep", { runningSince: NOW - 2_000 }),
];

describe("maintenance.tasks.* without a scheduler", () => {
  it.each([
    "maintenance.tasks.list",
    "maintenance.tasks.pause",
    "maintenance.tasks.resume",
    "maintenance.tasks.runNow",
  ])("%s says background tasks are not available, as a reason the page can read", async (method) => {
    const result = await call(method, { name: "media-cleanup" }, undefined);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("UNAVAILABLE");
    expect(result.error?.details).toEqual({ reason: "maintenance_tasks_unavailable" });
    expect(result.error?.message).toMatch(/not available/);
  });
});

describe("maintenance.tasks.list", () => {
  it("answers with every task and the summary added up from them", async () => {
    const result = await call("maintenance.tasks.list", {}, fakeControl(TASKS()));
    expect(result.ok).toBe(true);
    const list = result.payload as MaintenanceTasksList;
    expect(list.tasks.map((task) => [task.name, task.status, task.pausable])).toEqual([
      ["media-cleanup", "waiting", true],
      ["gateway-health-refresh", "waiting", false],
      ["chat-index-orphan-sweep", "running", true],
    ]);
    expect(list.summary).toMatchObject({ tasks: 3, running: 1, runningLong: 0, paused: 0 });
    expect(list.summary.thisHour.windowMs).toBeGreaterThanOrEqual(10 * 60_000);
    expect(typeof list.generatedAt).toBe("number");
  });
});

describe("maintenance.tasks.pause, resume and runNow", () => {
  it("pauses a task and answers with it as it now stands, then resumes it", async () => {
    const control = fakeControl(TASKS());
    const paused = await call("maintenance.tasks.pause", { name: "media-cleanup" }, control);
    expect(paused.ok).toBe(true);
    expect((paused.payload as { task: MaintenanceTaskView }).task).toMatchObject({
      name: "media-cleanup",
      status: "paused",
      pausedAt: NOW,
      nextDueAt: null,
    });
    expect(paused.logged).toEqual([
      // Who did it, for a tenant's log, which keeps no connect line to tie a connection to a device.
      `evt=maintenance_task_control action=pause name=media-cleanup outcome=ok ${ACTOR}`,
    ]);

    const resumed = await call("maintenance.tasks.resume", { name: "media-cleanup" }, control);
    expect(resumed.ok).toBe(true);
    expect((resumed.payload as { task: MaintenanceTaskView }).task).toMatchObject({
      status: "waiting",
      pausedAt: null,
    });
  });

  it("queues a Run now, on a paused task too", async () => {
    const control = fakeControl(TASKS());
    await call("maintenance.tasks.pause", { name: "media-cleanup" }, control);
    const queued = await call("maintenance.tasks.runNow", { name: "media-cleanup" }, control);
    expect(queued.ok).toBe(true);
    expect((queued.payload as { task: MaintenanceTaskView }).task).toMatchObject({
      status: "paused",
      runNowRequestedAt: NOW,
    });
  });

  it("runs the health check now, though it cannot be paused", async () => {
    const control = fakeControl(TASKS());
    expect((await call("maintenance.tasks.runNow", { name: "gateway-health-refresh" }, control)).ok).toBe(true);
  });

  it.each<[Method, string, MaintenanceTaskRefusal, string | null]>([
    ["maintenance.tasks.pause", "gateway-health-refresh", "not_pausable", "maintenance.tasks.runNow"],
    ["maintenance.tasks.resume", "media-cleanup", "not_paused", null],
    ["maintenance.tasks.runNow", "chat-index-orphan-sweep", "already_running", null],
    ["maintenance.tasks.pause", "no-such-task", "unknown_task", "maintenance.tasks.list"],
  ])("%s on %s is refused as %s, with the task and the way forward", async (method, name, reason, nextAction) => {
    const result = await call(method, { name }, fakeControl(TASKS()));
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("INVALID_REQUEST");
    const details = result.error?.details as { reason: string; name: string; nextAction: string | null; task: unknown };
    expect(details).toMatchObject({ reason, name, nextAction });
    expect(details.task === null).toBe(reason === "unknown_task");
    expect(result.logged).toEqual([
      `evt=maintenance_task_control action=${method.slice("maintenance.tasks.".length)} name=${name} outcome=refused reason=${reason} ${ACTOR}`,
    ]);
  });

  it("refuses a second pause and a second Run now rather than answering as if each took effect", async () => {
    const control = fakeControl(TASKS());
    await call("maintenance.tasks.pause", { name: "media-cleanup" }, control);
    const again = await call("maintenance.tasks.pause", { name: "media-cleanup" }, control);
    expect(again.error?.details).toMatchObject({ reason: "already_paused", nextAction: "maintenance.tasks.resume" });
    expect(again.error?.message).toContain('"Media cleanup" is already paused');

    await call("maintenance.tasks.runNow", { name: "media-cleanup" }, control);
    const queuedAgain = await call("maintenance.tasks.runNow", { name: "media-cleanup" }, control);
    expect(queuedAgain.error?.details).toMatchObject({ reason: "already_queued" });
  });

  it("answers a stopped scheduler as unavailable, not as a bad request", async () => {
    const result = await call(
      "maintenance.tasks.runNow",
      { name: "media-cleanup" },
      fakeControl(TASKS(), { stopped: true }),
    );
    expect(result.error?.code).toBe("UNAVAILABLE");
    expect(result.error?.details).toMatchObject({ reason: "scheduler_stopped" });
  });

  it.each([
    ["no name", {}],
    ["an empty name", { name: "  " }],
    ["a name that is not a string", { name: 42 }],
    ["a name with a line break", { name: "media-cleanup\nevt=forged" }],
    ["a name with spaces", { name: "media cleanup" }],
    ["a name past the length limit", { name: `a${"b".repeat(200)}` }],
  ])("refuses %s before it reaches the scheduler or a log line", async (_label, params) => {
    const control = fakeControl(TASKS());
    const result = await call("maintenance.tasks.pause", params, control);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("INVALID_REQUEST");
    expect(result.error?.details).toMatchObject({ reason: "invalid_name", nextAction: "maintenance.tasks.list" });
    expect(control.pause).not.toHaveBeenCalled();
    expect(result.logged).toEqual([]);
  });

  it("trims the name it is given", async () => {
    const control = fakeControl(TASKS());
    expect((await call("maintenance.tasks.pause", { name: " media-cleanup " }, control)).ok).toBe(true);
    expect(control.pause).toHaveBeenCalledWith("media-cleanup");
  });
});
