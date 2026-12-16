/**
 * The operator channel's timeout sweep is a job on the gateway's maintenance
 * scheduler (#13): a minute after the channel is first set up and every minute
 * after, never in the same tick as another maintenance job, and once per
 * process however many times the channel is set up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  registerMaintenanceJob,
  startMaintenanceScheduler,
} from "../../gateway/maintenance-scheduler.js";
import { __resetPeriodicTasksForTest } from "../../infra/periodic-tasks.js";

const timeoutPastDeadline = vi.hoisted(() => vi.fn(async () => ({ timedOut: 0 })));
const releaseDueHeldRequests = vi.hoisted(() => vi.fn(async () => ({ released: 0 })));
const escalateDueReminders = vi.hoisted(() => vi.fn(async () => ({ escalated: 0 })));

vi.mock("../../plugins/interactive.js", () => ({
  registerCoreButtonPressHandler: vi.fn(),
  registerCoreInteractiveHandler: vi.fn(),
}));
vi.mock("./store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store.js")>()),
  readOperatorChannelConfig: () => ({}),
}));
vi.mock("./registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./registry.js")>();
  return {
    ...actual,
    timeoutPastDeadline,
    releaseDueHeldRequests,
    escalateDueReminders,
    registerOperatorChannelAdapter: vi.fn(),
    setOperatorConfigReader: vi.fn(),
    setOperatorOutboundSender: vi.fn(),
  };
});

const { OPERATOR_TIMEOUT_SWEEP_JOB, setupOperatorChannel, stopOperatorTimeoutSweep } = await import("./setup.js");

type Logger = { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };

function setUp(logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }): void {
  setupOperatorChannel({
    id: "operator-channel",
    name: "operator-channel",
    source: "test",
    logger: { ...logger, debug: vi.fn() },
    on: vi.fn(),
  } as never);
}

describe("the operator timeout sweep", () => {
  let gateway: MaintenanceScheduler;
  const schedulerErrors: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    timeoutPastDeadline.mockClear();
    releaseDueHeldRequests.mockClear();
    escalateDueReminders.mockClear();
    schedulerErrors.length = 0;
    __resetMaintenanceRegistrationsForTest();
    gateway = startMaintenanceScheduler({
      jobs: [],
      acceptRegistrations: true,
      log: { info: () => {}, warn: () => {}, error: (message) => schedulerErrors.push(message) },
    });
  });

  afterEach(() => {
    stopOperatorTimeoutSweep();
    void gateway.stop({ timeoutMs: 0 });
    __resetMaintenanceRegistrationsForTest();
    __resetPeriodicTasksForTest();
    vi.useRealTimers();
  });

  it("sweeps a minute after setup and every minute after, as one job however often the channel is set up", async () => {
    setUp();
    setUp();
    expect(gateway.snapshot().jobs.map((job) => [job.name, job.intervalMs])).toEqual([
      [OPERATOR_TIMEOUT_SWEEP_JOB, 60_000],
    ]);

    await vi.advanceTimersByTimeAsync(59_000);
    expect(timeoutPastDeadline).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(timeoutPastDeadline).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(timeoutPastDeadline).toHaveBeenCalledTimes(2);
  });

  it("pushes the quiet questions whose reminder is due on the same sweep, after timing the late ones out", async () => {
    setUp();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(releaseDueHeldRequests).toHaveBeenCalledTimes(1);
    expect(escalateDueReminders).toHaveBeenCalledTimes(1);
    expect(timeoutPastDeadline.mock.invocationCallOrder[0]).toBeLessThan(
      releaseDueHeldRequests.mock.invocationCallOrder[0],
    );
    expect(releaseDueHeldRequests.mock.invocationCallOrder[0]).toBeLessThan(
      escalateDueReminders.mock.invocationCallOrder[0],
    );
  });

  it("leaves the scheduler when stopped, and sweeps nothing more", async () => {
    setUp();
    stopOperatorTimeoutSweep();
    expect(gateway.snapshot().jobs).toEqual([]);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(timeoutPastDeadline).not.toHaveBeenCalled();
  });

  it("reports a failed sweep through the scheduler, and the next one still runs", async () => {
    timeoutPastDeadline.mockRejectedValueOnce(new Error("database is locked"));
    setUp();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(schedulerErrors).toEqual([
      expect.stringContaining(`evt=maintenance_job_failed name=${OPERATOR_TIMEOUT_SWEEP_JOB}`),
    ]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(timeoutPastDeadline).toHaveBeenCalledTimes(2);
  });

  it("still sets the channel up when the sweep cannot be scheduled, and says so", () => {
    const taken = registerMaintenanceJob({
      name: OPERATOR_TIMEOUT_SWEEP_JOB,
      label: "Name taken",
      description: "Holds the sweep's name so its own registration is refused.",
      intervalMs: 60_000,
      run: () => {},
    });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    expect(() => setUp(logger)).not.toThrow();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("timeout sweep not scheduled"));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("[operator-channel] wired"));
    taken();
  });
});
