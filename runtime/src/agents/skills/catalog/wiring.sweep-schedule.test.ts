import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  startMaintenanceScheduler,
} from "../../../gateway/maintenance-scheduler.js";
import { __resetPeriodicTasksForTest } from "../../../infra/periodic-tasks.js";
import { SkillCatalog } from "./service.js";
import { ensureSkillCatalog, resetSkillCatalogForTest, SKILL_CATALOG_SWEEP_INTERVAL_MS } from "./wiring.js";

/**
 * The catalog's signature sweep runs on the gateway's maintenance scheduler
 * (#13): one job, first run five minutes after the first ensureSkillCatalog,
 * then every five minutes, never in the same tick as another maintenance job,
 * and gone with resetSkillCatalogForTest. A sweep that comes before the catalog
 * is built does nothing, and each sweep is awaited, so a failed one is the
 * scheduler's to record and log rather than an unhandled rejection.
 *
 * Inside a test run ensureSkillCatalog schedules no sweep, as before, so these
 * cases lift the VITEST switch for the one call that schedules it.
 */

let home: string;
let gateway: MaintenanceScheduler;
const previous = {
  PLAYER_ONE_HOME: process.env.PLAYER_ONE_HOME,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
};
const schedulerErrors: string[] = [];

/** ensureSkillCatalog as the gateway calls it, outside a test run. */
function ensureAsTheGatewayDoes(): Promise<SkillCatalog> {
  vi.stubEnv("VITEST", "false");
  try {
    return ensureSkillCatalog();
  } finally {
    vi.unstubAllEnvs();
  }
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-sweep-schedule-"));
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = path.join(home, "state");
  fs.mkdirSync(path.join(home, ".1p"), { recursive: true });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.useFakeTimers();
  resetSkillCatalogForTest();
  __resetMaintenanceRegistrationsForTest();
  schedulerErrors.length = 0;
  gateway = startMaintenanceScheduler({
    jobs: [],
    acceptRegistrations: true,
    log: { info: () => {}, warn: () => {}, error: (message) => schedulerErrors.push(message) },
  });
});

afterEach(() => {
  resetSkillCatalogForTest();
  void gateway.stop({ timeoutMs: 0 });
  __resetMaintenanceRegistrationsForTest();
  __resetPeriodicTasksForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(home, { recursive: true, force: true });
});

describe("the skill catalog sweep on the maintenance scheduler", () => {
  it("sweeps five minutes after the first ensureSkillCatalog and every five minutes after, until reset takes it off", async () => {
    const sweep = vi.spyOn(SkillCatalog.prototype, "sweep").mockResolvedValue([]);
    await ensureAsTheGatewayDoes();
    expect(gateway.snapshot().jobs.map((job) => [job.name, job.intervalMs])).toEqual([
      ["skill-catalog-sweep", SKILL_CATALOG_SWEEP_INTERVAL_MS],
    ]);

    await vi.advanceTimersByTimeAsync(SKILL_CATALOG_SWEEP_INTERVAL_MS - 1_000);
    expect(sweep).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sweep).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SKILL_CATALOG_SWEEP_INTERVAL_MS);
    expect(sweep).toHaveBeenCalledTimes(2);

    // The catalog is built once, so asking again adds no second job.
    await ensureAsTheGatewayDoes();
    expect(gateway.snapshot().jobs).toHaveLength(1);

    resetSkillCatalogForTest();
    expect(gateway.snapshot().jobs).toEqual([]);
    await vi.advanceTimersByTimeAsync(4 * SKILL_CATALOG_SWEEP_INTERVAL_MS);
    expect(sweep).toHaveBeenCalledTimes(2);
  });

  it("does nothing until the catalog is built, and a failed sweep is logged without stopping the next", async () => {
    let finishBuild = () => {};
    const load = vi.spyOn(SkillCatalog.prototype, "loadSnapshotAndValidate").mockImplementation(
      () =>
        new Promise<{ reused: string[]; rescanned: string[] }>((resolve) => {
          finishBuild = () => resolve({ reused: [], rescanned: [] });
        }),
    );
    const sweep = vi
      .spyOn(SkillCatalog.prototype, "sweep")
      .mockRejectedValueOnce(new Error("EIO: skills root unreadable"))
      .mockResolvedValue([]);
    const building = ensureAsTheGatewayDoes();
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());

    // The first sweep falls due while the build is still going: it returns early.
    await vi.advanceTimersByTimeAsync(SKILL_CATALOG_SWEEP_INTERVAL_MS);
    expect(gateway.snapshot().jobs).toMatchObject([{ name: "skill-catalog-sweep", runs: 1, failures: 0 }]);
    expect(sweep).not.toHaveBeenCalled();

    finishBuild();
    await building;

    // The next one fails: the scheduler records and logs it, and nothing is left unhandled.
    await vi.advanceTimersByTimeAsync(SKILL_CATALOG_SWEEP_INTERVAL_MS);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(gateway.snapshot().jobs[0]).toMatchObject({ runs: 2, failures: 1 });
    expect(schedulerErrors).toEqual([
      expect.stringMatching(/^evt=maintenance_job_failed name=skill-catalog-sweep .*EIO: skills root unreadable/),
    ]);

    // And the one after runs as usual.
    await vi.advanceTimersByTimeAsync(SKILL_CATALOG_SWEEP_INTERVAL_MS);
    expect(sweep).toHaveBeenCalledTimes(2);
    expect(gateway.snapshot().jobs[0]).toMatchObject({ runs: 3, failures: 1 });
  });
});
