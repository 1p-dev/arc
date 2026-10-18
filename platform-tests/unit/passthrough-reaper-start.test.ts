/**
 * The reaper's start guard (plugin-migration chunk 09). The plugin's register
 * runs twice per boot, so the guard has to hold across a second evaluation of
 * the module, not only across a second call into the same one: the state
 * that keeps a tenant to ONE reaper lives outside the module.
 *
 * And its cadence, which is the gateway's maintenance scheduler's (#13): one
 * job, run at the scheduler's start and then every ten minutes (#10), under the
 * default ceiling, so a long run never keeps the other maintenance jobs waiting
 * past it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

vi.mock("../../runtime/src/config/io.js", async (importOriginal) => ({
  // importOriginal plus one override: the reaper's default dependencies read
  // the config for the session store location; a test must never read the
  // developer's config file.
  ...(await importOriginal<Record<string, unknown>>()),
  loadConfig: () => ({}),
}));

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  __resetMaintenanceRegistrationsForTest,
  DEFAULT_MAINTENANCE_JOB_CEILING_MS,
  startMaintenanceScheduler,
} from "../../runtime/src/gateway/maintenance-scheduler.js";
import { __resetPeriodicTasksForTest } from "../../runtime/src/infra/periodic-tasks.js";

const REAPER_STATE = Symbol.for("player-one.sessions.passthrough-reaper");

let tmpDir: string;
let previousStateDir: string | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "passthrough-reaper-start-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = tmpDir;
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
  delete (globalThis as Record<symbol, unknown>)[REAPER_STATE];
  __resetMaintenanceRegistrationsForTest();
});

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[REAPER_STATE];
  // The reaper's job outlives its module's state: forget it with the guard.
  __resetMaintenanceRegistrationsForTest();
  __resetPeriodicTasksForTest();
  vi.useRealTimers();
  vi.resetModules();
  closeDb();
  setDbPathForTests(null);
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadReaper() {
  return import("../../runtime/src/sessions/passthrough-reaper.js");
}

describe("startPassthroughReaper", () => {
  it("starts once, announces both retentions, the leftover reclaim, interval, run budget and grace, and ignores a second call", async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const reaper = await loadReaper();
    reaper.startPassthroughReaper(log);
    reaper.startPassthroughReaper(log);
    await vi.runOnlyPendingTimersAsync();

    const starts = log.info.mock.calls.filter(([line]) => String(line).includes("[passthrough-reaper] starting"));
    expect(starts).toEqual([
      [
        "[passthrough-reaper] starting (retention 72h, one-off retention 6h, leftover reclaim 7d, " +
          "interval 10m, run budget 20s, quarantine grace 2h)",
      ],
    ]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("keeps the guard across a second evaluation of the module", async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    (await loadReaper()).startPassthroughReaper(log);
    vi.resetModules();
    (await loadReaper()).startPassthroughReaper(log);
    await vi.runOnlyPendingTimersAsync();

    const starts = log.info.mock.calls.filter(([line]) => String(line).includes("[passthrough-reaper] starting"));
    expect(starts).toHaveLength(1);
    // A second registration of its job would have been refused, and said so.
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("runs on the gateway's maintenance scheduler: at its start, then every ten minutes, under the default ceiling", async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const gateway = startMaintenanceScheduler({
      jobs: [],
      acceptRegistrations: true,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    try {
      (await loadReaper()).startPassthroughReaper(log);
      const job = () => gateway.snapshot().jobs.find((entry) => entry.name === "passthrough-reaper");
      expect(job()).toMatchObject({ intervalMs: 10 * 60_000, ceilingMs: DEFAULT_MAINTENANCE_JOB_CEILING_MS, runs: 0 });

      // Due at once: the first run is the one the old timer ran at start.
      await vi.waitFor(() => expect(job()?.runs).toBe(1));
      const first = job();
      expect(first?.lastStartedAt).not.toBeNull();
      expect(Math.abs((first?.nextDueAt ?? 0) - (first?.lastStartedAt ?? 0) - 10 * 60_000)).toBeLessThanOrEqual(2);
    } finally {
      await gateway.stop({ timeoutMs: 0 });
    }
  });

  it("lets a 30s job keep its cadence beside a sweep that runs past the ceiling, and does not start the sweep again until it ends", async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const schedulerWarnings: string[] = [];
    // A 30s job, as the job orchestrator's recovery sweep is, first due 30s in.
    const sweepTimes: number[] = [];
    const gateway = startMaintenanceScheduler({
      jobs: [
        {
          name: "thirty-second-job",
          label: "Thirty-second job",
          description: "Records when it runs, beside the reaper.",
          intervalMs: 30_000,
          run: () => void sweepTimes.push(Date.now()),
        },
      ],
      acceptRegistrations: true,
      log: { info: () => {}, warn: (line) => schedulerWarnings.push(line), error: () => {} },
    });
    // The sweep's first step resolves the store directory; holding it there
    // stands in for a sweep slowed by the volume.
    let releaseSweep: (() => void) | undefined;
    let realpathCalls = 0;
    const realpath = (target: string) => {
      realpathCalls += 1;
      return new Promise<string>((resolve) => {
        releaseSweep = () => resolve(target);
      });
    };
    try {
      const t0 = Date.now();
      (await loadReaper()).startPassthroughReaper(log, { realpath });
      const reaperJob = () => gateway.snapshot().jobs.find((entry) => entry.name === "passthrough-reaper");
      await vi.advanceTimersByTimeAsync(0);
      expect(realpathCalls).toBe(1);

      // Released at the ceiling: the 30s job runs then, not when the sweep ends.
      await vi.advanceTimersByTimeAsync(DEFAULT_MAINTENANCE_JOB_CEILING_MS + 1_000);
      expect(sweepTimes).toHaveLength(1);
      expect(sweepTimes[0] - t0).toBeLessThanOrEqual(DEFAULT_MAINTENANCE_JOB_CEILING_MS + 1_000);
      expect(schedulerWarnings).toEqual([
        expect.stringContaining("evt=maintenance_job_over_ceiling name=passthrough-reaper state=running"),
      ]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sweepTimes).toHaveLength(3);
      expect(reaperJob()).toMatchObject({ runs: 0, overrunning: true });
      expect(realpathCalls).toBe(1);

      releaseSweep?.();
      await vi.waitFor(() => expect(reaperJob()?.runs).toBe(1));
      expect(realpathCalls).toBe(1);
      expect(log.warn).not.toHaveBeenCalled();
    } finally {
      releaseSweep?.();
      await gateway.stop({ timeoutMs: 0 });
    }
  });
});
