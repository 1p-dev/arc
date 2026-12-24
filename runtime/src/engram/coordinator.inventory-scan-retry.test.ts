import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  registerMaintenanceJob,
  startMaintenanceScheduler,
} from "../gateway/maintenance-scheduler.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { __resetPeriodicTasksForTest } from "../infra/periodic-tasks.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { clearEngramCoreBridgeForTest } from "./adapter-registry.js";
import { EngramCoordinator } from "./coordinator.js";
import type {
  EngramCoordinatorSnapshot,
  EngramInventoryCheck,
  EngramLegacyMemorySpace,
  EngramOperatorFaultNotice,
  EngramRuntimeAdapter,
} from "./types.js";

/**
 * A failed Memory Space inventory scan is tried again soon, and never beside
 * the scan it gave up on.
 *
 * A scan that timed out on a busy boot used to hold the next one off for an
 * hour, so sleep stayed paused, and the dashboard said Engram's runtime was
 * unavailable, long after the machine had recovered. The timeout only stops
 * the wait: the listing goes on reading, which is why a quicker retry has to
 * know whether it is still running.
 */

const logged = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock("../player-one-db/database.js", () => ({
  getPlayerOneDb: () => {
    throw new Error("Engram coordinator tests must inject a database");
  },
}));
vi.mock("../infra/resource-governor.js", () => ({
  getResourceGovernorStatus: () => ({
    enabled: false,
    mode: "dark",
    posture: "normal",
    pressureState: null,
    stale: false,
    sinceMs: null,
    restrictions: [],
    decisions: {},
  }),
}));
vi.mock("../infra/resource-monitor.js", () => ({
  getDiskSafeguardStatus: () => ({ active: false }),
}));
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({
    warn: (message: string) => logged.lines.push(`warn ${message}`),
    info: (message: string) => logged.lines.push(`info ${message}`),
    debug: () => {},
  }),
}));

const BASE_TIME = Date.parse("2026-07-21T12:00:00.000Z");
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const SCAN_JOB = "engram-memory-scan";
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

type Listing = () => EngramLegacyMemorySpace[] | Promise<EngramLegacyMemorySpace[]>;

let db: DatabaseSync;
let gateway: MaintenanceScheduler;
let running: EngramCoordinator | null = null;
/** Set, the runtime adapter cannot be reached. */
let adapterError: Error | null = null;

/** A coordinator over `listing`, and the seconds after the boot at which each listing started. */
async function boot(listing: Listing) {
  const startedAt: number[] = [];
  const state = { listing };
  const adapter: EngramRuntimeAdapter = {
    listMemorySpaces: () => {
      startedAt.push((Date.now() - BASE_TIME) / SECOND);
      return state.listing();
    },
    resolveTargetBinding: () => {
      throw new Error("no launch in these tests");
    },
    inspectPending: () => ({ hasWork: false, inboxFiles: 0, pendingKeys: [], hasZoneWork: false }),
    launch: vi.fn().mockRejectedValue(new Error("no launch in these tests")),
    injectHealthCheck: vi.fn().mockResolvedValue({ inputId: "health:1" }),
    sessionActivityAt: vi.fn(async () => Date.now()),
    waitForRun: () => new Promise(() => {}),
  };
  const notices: EngramOperatorFaultNotice[] = [];
  const broadcasts: EngramCoordinatorSnapshot[] = [];
  const coordinator = new EngramCoordinator({
    db,
    getRuntimeAdapter: () => {
      if (adapterError) {
        throw adapterError;
      }
      return adapter;
    },
    broadcast: (_event, payload) => {
      broadcasts.push(payload as EngramCoordinatorSnapshot);
    },
    startupGraceMs: 0,
    getProviderReadinessDecision: async () => ({ ready: true, provider: "test", reason: null }),
    getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
    notifyOperator: (notice) => {
      notices.push(notice);
    },
  });
  running = coordinator;
  await coordinator.start();
  await vi.advanceTimersByTimeAsync(0);
  return { coordinator, notices, broadcasts, startedAt, state };
}

const pauseCode = async (coordinator: EngramCoordinator) => (await coordinator.snapshot()).pause.code;
const checkOf = async (coordinator: EngramCoordinator): Promise<EngramInventoryCheck | undefined> =>
  (await coordinator.snapshot()).pause.check;
const recoveries = () => logged.lines.filter((line) => line.includes("evt=engram-inventory-scan-recovered"));
const failing: Listing = () => {
  throw new Error("orchestration store unavailable");
};

function hungListing() {
  let settle!: (spaces: EngramLegacyMemorySpace[]) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<EngramLegacyMemorySpace[]>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  return { listing: () => promise, settle: () => settle([]), fail: () => fail(new Error("late failure")) };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME);
  logged.lines.length = 0;
  adapterError = null;
  db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  __resetMaintenanceRegistrationsForTest();
  gateway = startMaintenanceScheduler({ jobs: [], acceptRegistrations: true, log: quiet });
});

afterEach(async () => {
  await running?.stop();
  running = null;
  void gateway.stop({ timeoutMs: 0 });
  db.close();
  clearEngramCoreBridgeForTest();
  __resetMaintenanceRegistrationsForTest();
  __resetPeriodicTasksForTest();
  vi.useRealTimers();
});

describe("a failed Memory Space inventory scan", () => {
  it("is retried within two minutes of a timeout at boot, and the pause lifts with one line in the log", async () => {
    const slow = hungListing();
    const { coordinator, notices, startedAt, state } = await boot(slow.listing);

    await vi.advanceTimersByTimeAsync(30 * SECOND);
    expect(await pauseCode(coordinator)).toBe("runtime_unavailable");
    expect(notices).toEqual([
      {
        kind: "coordinator_fault",
        reason: "Engram Memory Space inventory scan failed: Engram Memory Space inventory scan timed out after 30000ms",
        retryAt: BASE_TIME + 90 * SECOND,
      },
    ]);

    // The machine catches up: the late listing ends and the next one answers.
    slow.settle();
    state.listing = () => [];
    await vi.advanceTimersByTimeAsync(90 * SECOND);

    expect(startedAt).toEqual([0, 120]);
    expect(await pauseCode(coordinator)).toBeNull();
    expect(recoveries()).toEqual([expect.stringMatching(/^info .* failedScans=1$/)]);

    // Healthy again: back to the scan interval, with nothing more to say.
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(startedAt).toEqual([0, 120, 180, 240]);
    expect(recoveries()).toHaveLength(1);
    expect(notices).toHaveLength(1);
  });

  it("waits longer after each failure, up to an hour, and tells the operator once", async () => {
    const { coordinator, notices, startedAt } = await boot(failing);

    await vi.advanceTimersByTimeAsync(183 * MINUTE);

    expect(startedAt.map((seconds) => seconds / 60)).toEqual([0, 1, 3, 7, 15, 31, 63, 123, 183]);
    expect(await pauseCode(coordinator)).toBe("runtime_unavailable");
    expect(notices).toHaveLength(1);
  });

  it("starts from the short wait again after a recovery", async () => {
    const { startedAt, state } = await boot(failing);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    state.listing = () => [];
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(startedAt.map((seconds) => seconds / 60)).toEqual([0, 1, 3, 7]);

    state.listing = failing;
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(startedAt.map((seconds) => seconds / 60)).toEqual([0, 1, 3, 7, 8, 9]);
  });

  it.each(["settle", "fail"] as const)(
    "never starts a listing beside one still running, Run now and a settings change included, until it ends (%s)",
    async (ending) => {
      const hung = hungListing();
      const { coordinator, notices, startedAt, state } = await boot(hung.listing);
      state.listing = () => [];

      await vi.advanceTimersByTimeAsync(20 * MINUTE);
      expect(gateway.tasks.runNow(SCAN_JOB)).toMatchObject({ ok: true });
      await vi.advanceTimersByTimeAsync(0);
      coordinator.updateSettings({ scanIntervalSeconds: 30 });
      await vi.advanceTimersByTimeAsync(0);

      expect(startedAt).toEqual([0]);
      expect((await coordinator.snapshot()).pause).toMatchObject({
        code: "runtime_unavailable",
        reason: expect.stringContaining("timed out after 30000ms"),
      });
      expect(notices).toHaveLength(1);

      hung[ending]();
      await vi.advanceTimersByTimeAsync(0);
      expect(gateway.tasks.runNow(SCAN_JOB)).toMatchObject({ ok: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(startedAt).toEqual([0, 1200]);
      expect(await pauseCode(coordinator)).toBeNull();
    },
  );

  it("scans on Run now without waiting out the retry", async () => {
    const { coordinator, startedAt, state } = await boot(failing);
    state.listing = () => [];
    await vi.advanceTimersByTimeAsync(10 * SECOND);

    expect(gateway.tasks.runNow(SCAN_JOB)).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(0);

    expect(startedAt).toEqual([0, 10]);
    expect(await pauseCode(coordinator)).toBeNull();
  });

  it("sends at most one notice an hour when scans fail and recover in turn", async () => {
    let calls = 0;
    const { notices, state, startedAt } = await boot(() => (calls++ % 2 === 0 ? failing() : []));

    await vi.advanceTimersByTimeAsync(59 * MINUTE);
    expect(startedAt).toHaveLength(60);
    expect(notices).toHaveLength(1);

    // One that is still failing an hour after the last notice is told then.
    state.listing = failing;
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(notices).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(notices).toHaveLength(2);
  });
});

// What the dashboard card and the Engram page say goes by this, never by the error's text.
describe("what the status says of a failed Memory Space check", () => {
  const at = (seconds: number) => BASE_TIME + seconds * SECOND;

  it("is slow after a timeout, with the time the next scheduled scan really runs, and is gone after a success", async () => {
    const slow = hungListing();
    const { coordinator, startedAt, state } = await boot(slow.listing);
    expect(await checkOf(coordinator)).toBeUndefined();

    await vi.advanceTimersByTimeAsync(30 * SECOND);
    // The hold ends at 90 s, but the scan job runs each minute: the try comes at 120 s.
    expect(await checkOf(coordinator)).toEqual({ state: "slow", nextTryAt: at(120), running: false });

    slow.settle();
    state.listing = () => [];
    await vi.advanceTimersByTimeAsync(90 * SECOND);
    expect(startedAt).toEqual([0, 120]);
    expect((await coordinator.snapshot()).pause).toEqual({ paused: false, code: null, reason: null });
  });

  it("is failing after any other error, and each next try is when a listing then starts", async () => {
    const { coordinator, startedAt } = await boot(failing);
    for (let tries = 1; tries <= 6; tries += 1) {
      const check = await checkOf(coordinator);
      expect(check).toMatchObject({ state: "failing", running: false });
      const nextTryAt = check?.nextTryAt ?? 0;
      expect(nextTryAt).toBeGreaterThan(Date.now());
      await vi.advanceTimersByTimeAsync(nextTryAt - Date.now());
      expect(startedAt).toHaveLength(tries + 1);
      expect(at(startedAt.at(-1) ?? 0)).toBe(nextTryAt);
    }
  });

  it("goes from slow to failing by itself once checks have failed for an hour", async () => {
    const hung = hungListing();
    const { coordinator } = await boot(hung.listing);
    await vi.advanceTimersByTimeAsync(30 * SECOND + 59 * MINUTE);
    expect(await checkOf(coordinator)).toMatchObject({ state: "slow" });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await checkOf(coordinator)).toMatchObject({ state: "failing" });
  });

  it("says a try is under way while its listing runs, and tells the page so", async () => {
    const { coordinator, broadcasts, state } = await boot(failing);
    const next = hungListing();
    state.listing = next.listing;
    broadcasts.length = 0;
    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(await checkOf(coordinator)).toMatchObject({ state: "failing", running: true });
    expect(broadcasts.at(-1)?.pause.check?.running).toBe(true);

    next.settle();
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(await checkOf(coordinator)).toBeUndefined();
    expect(broadcasts.at(-1)?.pause.check).toBeUndefined();
  });

  it("names no next try when no scan is scheduled", async () => {
    // Its name is taken, so the coordinator's own scan job is refused.
    registerMaintenanceJob({
      name: SCAN_JOB,
      label: "Taken",
      description: "Holds the name.",
      intervalMs: 24 * 60 * MINUTE,
      run: () => {},
    });
    const { coordinator } = await boot(failing);
    expect(await checkOf(coordinator)).toEqual({ state: "failing", nextTryAt: null, running: false });
  });

  it("names no next try while the operator has the scan paused, and the true one after", async () => {
    const { coordinator, broadcasts, startedAt } = await boot(failing);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await checkOf(coordinator)).toMatchObject({ nextTryAt: at(180) });

    expect(gateway.tasks.pause(SCAN_JOB)).toMatchObject({ ok: true });
    broadcasts.length = 0;
    await vi.advanceTimersByTimeAsync(90 * SECOND);
    expect(await checkOf(coordinator)).toEqual({ state: "failing", nextTryAt: null, running: false });
    expect(broadcasts.at(-1)?.pause.check?.nextTryAt).toBeNull();

    // The run that fell due meanwhile comes at once, still inside the hold, so the try is one interval after it.
    expect(gateway.tasks.resume(SCAN_JOB)).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(await checkOf(coordinator)).toMatchObject({ nextTryAt: at(210) });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(startedAt).toEqual([0, 60, 210]);
  });

  it("stays out of a pause that is the runtime's own", async () => {
    const { coordinator } = await boot(() => []);
    adapterError = new Error("no adapter is registered");
    expect((await coordinator.snapshot()).pause).toEqual({
      paused: true,
      code: "runtime_unavailable",
      reason: "Engram runtime is unavailable: no adapter is registered",
    });
  });
});
