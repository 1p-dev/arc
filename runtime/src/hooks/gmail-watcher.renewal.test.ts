/**
 * The Gmail watch renewal is a job on the gateway's maintenance scheduler (#13),
 * with the cadence its own setInterval had (`renewEveryMinutes`), so it never
 * shares a tick with another maintenance job and a block while it runs names it.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  startMaintenanceScheduler,
} from "../gateway/maintenance-scheduler.js";
import { __resetPeriodicTasksForTest } from "../infra/periodic-tasks.js";
import { GMAIL_WATCH_RENEWAL_JOB, startGmailWatcher, stopGmailWatcher } from "./gmail-watcher.js";

const exec = vi.hoisted(() => ({
  runCommandWithTimeout: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })),
}));

vi.mock("../agents/skills.js", () => ({ hasBinary: () => true }));
vi.mock("../process/exec.js", () => exec);
vi.mock("./gmail-setup-utils.js", () => ({ ensureTailscaleEndpoint: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  // `gog gmail watch serve`, as a process that stays up until it is killed.
  spawn: () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: () => {
        queueMicrotask(() => child.emit("exit", 0, "SIGTERM"));
        return true;
      },
    });
    return child;
  },
}));

const HOUR = 60 * 60_000;

const config = {
  hooks: {
    enabled: true,
    token: "hook-token-fixture", // secret-scan-ok: inert fixture
    gmail: {
      account: "reader@example.com",
      topic: "projects/demo/topics/mail",
      pushToken: "push-token-fixture", // secret-scan-ok: inert fixture
      renewEveryMinutes: 60,
    },
  },
} as unknown as PlayerOneConfig;

describe("the Gmail watch renewal on the maintenance scheduler", () => {
  let gateway: MaintenanceScheduler;

  beforeEach(() => {
    vi.useFakeTimers();
    exec.runCommandWithTimeout.mockClear();
    __resetMaintenanceRegistrationsForTest();
    gateway = startMaintenanceScheduler({
      jobs: [],
      acceptRegistrations: true,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
  });

  afterEach(async () => {
    await stopGmailWatcher();
    void gateway.stop({ timeoutMs: 0 });
    __resetMaintenanceRegistrationsForTest();
    __resetPeriodicTasksForTest();
    vi.useRealTimers();
  });

  it("renews at its interval, cannot be paused, reports a failed renewal, and stop takes it off", async () => {
    const intervals = vi.spyOn(globalThis, "setInterval");
    try {
      await expect(startGmailWatcher(config)).resolves.toEqual({ started: true });
      // The watch start at boot.
      expect(exec.runCommandWithTimeout).toHaveBeenCalledTimes(1);
      expect(gateway.snapshot().jobs.map((job) => [job.name, job.intervalMs])).toEqual([
        [GMAIL_WATCH_RENEWAL_JOB, HOUR],
      ]);
      expect(gateway.tasks.listTasks().tasks).toEqual([
        expect.objectContaining({ name: GMAIL_WATCH_RENEWAL_JOB, label: "Gmail watch renewal", pausable: false }),
      ]);
      expect(gateway.tasks.pause(GMAIL_WATCH_RENEWAL_JOB)).toMatchObject({ ok: false });
      expect(intervals).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(HOUR - 1_000);
      expect(exec.runCommandWithTimeout).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(exec.runCommandWithTimeout).toHaveBeenCalledTimes(2);
      expect(gateway.snapshot().jobs[0]).toMatchObject({ runs: 1, lastOutcome: "ok" });

      // gog refuses: Background Tasks shows the renewal as failed.
      exec.runCommandWithTimeout.mockResolvedValueOnce({ code: 1, stdout: "", stderr: "watch refused" });
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(exec.runCommandWithTimeout).toHaveBeenCalledTimes(3);
      expect(gateway.snapshot().jobs[0]).toMatchObject({ runs: 2, failures: 1, lastOutcome: "failed" });

      await stopGmailWatcher();
      expect(gateway.snapshot().jobs).toEqual([]);
      await vi.advanceTimersByTimeAsync(3 * HOUR);
      expect(exec.runCommandWithTimeout).toHaveBeenCalledTimes(3);
    } finally {
      intervals.mockRestore();
    }
  });

  it("replaces the renewal of a start that was never stopped, rather than refusing the name", async () => {
    await startGmailWatcher(config);
    await startGmailWatcher(config);
    expect(gateway.snapshot().jobs.map((job) => job.name)).toEqual([GMAIL_WATCH_RENEWAL_JOB]);
  });
});
