import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEMORY_SPACE_BASELINE_VERSION } from "../memory-spaces/provider.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { clearEngramCoreBridgeForTest } from "./adapter-registry.js";
import { EngramCoordinator } from "./coordinator.js";
import {
  PENDING_SCAN_DEFERRAL_NOTICE_INTERVAL_MS,
  PENDING_SCAN_DEFERRAL_NOTICE_SCANS,
  PENDING_SCAN_DEFERRED_EVENT,
  PENDING_SCAN_RECOVERED_EVENT,
  PENDING_SCAN_TIMEOUT_MS,
} from "./pending-scan.js";
import {
  getEngramCoordinatorSettings,
  getEngramMemorySettings,
  importLegacyEngramSettings,
  listEngramQueue,
} from "./store.js";
import type { EngramPendingWork, EngramRuntimeAdapter, EngramTargetBinding } from "./types.js";

/**
 * A pending-work check that outlasts its deadline defers its own Space and
 * nothing else.
 *
 * The check went asynchronous on 2026-10-18 (#13), which made its 15 s timeout
 * reachable for the first time: a large inbox, or a libuv pool held by stuck
 * DNS lookups. The timeout carried no classification, so it went to the global
 * fail-safe: runs in every other Space aborted, a 24 h cooldown, the rest of
 * the scan skipped, and seven in a row disabled sleep everywhere. The walk it
 * gave up on also kept reading under the next scan's. And a Space deferred on
 * every scan never sleeps while it shows as on, so the operator is told once
 * it has lasted a while.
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
const SLOW = "large-inbox-memory";
const HEALTHY = "travel-memory";
const opened: DatabaseSync[] = [];

function seededDb(slugs: readonly string[]): DatabaseSync {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  opened.push(db);
  migratePlayerOneDb(db);
  importLegacyEngramSettings(
    slugs.map((slug) => ({
      slug,
      title: slug,
      sleepEnabled: true,
      thresholdFiles: 1,
      thresholdMinutes: 60,
      createdAt: new Date(BASE_TIME - 86_400_000).toISOString(),
    })),
    db,
  );
  const established = db.prepare("UPDATE engram_memory_settings SET initial_cleanup_pending = 0 WHERE slug = ?");
  for (const slug of slugs) {
    established.run(slug);
  }
  return db;
}

/** SLOW's check runs until its signal stops it, while `state.slow` holds; every other Space has one note. */
function adapterFor(slugs: readonly string[]) {
  const state = { slow: true, signals: [] as AbortSignal[] };
  const inspectPending = vi.fn(
    (slug: string, _binding?: EngramTargetBinding, options?: { signal?: AbortSignal }): Promise<EngramPendingWork> => {
      const work: EngramPendingWork = {
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: [`inbox:${slug}.md`],
        hasZoneWork: false,
      };
      if (slug !== SLOW || !state.slow) {
        return Promise.resolve(work);
      }
      const signal = options?.signal;
      if (signal) {
        state.signals.push(signal);
      }
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  );
  const adapter: EngramRuntimeAdapter = {
    listMemorySpaces: () =>
      slugs.map((slug) => ({
        slug,
        memoryId: `memory:${slug}`,
        bindingVersion: 1,
        title: slug,
        sleepEnabled: true,
        thresholdFiles: 1,
        thresholdMinutes: 60,
      })),
    maintainBaseline: vi.fn(async (slug: string) => ({
      version: MEMORY_SPACE_BASELINE_VERSION,
      status: "healthy" as const,
      identity: { id: `memory:${slug}`, bindingVersion: 1, rootFingerprint: `root:${slug}` },
      layout: "modern" as const,
      paths: { system: "system", inbox: "memory/inbox", library: "memory/library" },
      createdDirectories: [],
      code: null,
      reason: null,
    })),
    resolveTargetBinding: vi.fn(() => {
      throw new Error("no launch in these tests");
    }),
    inspectPending,
    launch: vi.fn().mockRejectedValue(new Error("no launch in these tests")),
    injectHealthCheck: vi.fn().mockResolvedValue({ inputId: "health:1" }),
    sessionActivityAt: vi.fn(async () => Date.now()),
    waitForRun: () => new Promise(() => {}),
  };
  return { adapter, inspectPending, state };
}

function coordinatorWith(db: DatabaseSync, adapter: EngramRuntimeAdapter) {
  const notifyOperator = vi.fn().mockResolvedValue(undefined);
  const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter, notifyOperator });
  const scan = (now: number) =>
    (coordinator as unknown as { scanAndQueue(now: number): Promise<void> }).scanAndQueue(now);
  return { coordinator, notifyOperator, scan };
}

/** Run one scan to the end, letting the deadline pass on the way. */
async function scanPastTheDeadline(scan: (now: number) => Promise<void>, now: number): Promise<void> {
  const done = scan(now);
  await vi.advanceTimersByTimeAsync(PENDING_SCAN_TIMEOUT_MS);
  await done;
}

function expectCircuitUntouched(db: DatabaseSync): void {
  expect(getEngramCoordinatorSettings(db)).toMatchObject({ consecutiveFailures: 0, cooldownUntil: null });
  expect(getEngramMemorySettings(SLOW, db)).toMatchObject({ sleepEnabled: true, faultAt: null });
}

function linesWith(evt: string): string[] {
  return logged.lines.filter((line) => line.includes(`evt=${evt} `));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME);
  // The scan's slice clock stands still, so it never yields between Spaces: a
  // coordinator that was never started stops at a yield, and these drive the
  // scan directly.
  vi.spyOn(performance, "now").mockReturnValue(0);
  logged.lines.length = 0;
});

afterEach(() => {
  for (const db of opened.splice(0)) {
    db.close();
  }
  clearEngramCoreBridgeForTest();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("a pending-work check past its deadline", () => {
  it("defers only its own Space, stops its walk, and the scan goes on to the next Space", async () => {
    const db = seededDb([SLOW, HEALTHY]);
    const { adapter, inspectPending, state } = adapterFor([SLOW, HEALTHY]);
    const { notifyOperator, scan } = coordinatorWith(db, adapter);

    await scanPastTheDeadline(scan, BASE_TIME);

    expect(inspectPending.mock.calls.map(([slug]) => slug)).toEqual([SLOW, HEALTHY]);
    expect(state.signals).toHaveLength(1);
    expect(state.signals[0]?.aborted).toBe(true);
    expectCircuitUntouched(db);
    expect(notifyOperator).not.toHaveBeenCalled();
    expect(listEngramQueue({}, db).items).toEqual([expect.objectContaining({ slug: HEALTHY, status: "queued" })]);
  });

  it("logs the deferral when it starts and when the check completes again, not on every scan between", async () => {
    const db = seededDb([SLOW]);
    const { adapter, state } = adapterFor([SLOW]);
    const { scan } = coordinatorWith(db, adapter);

    await scanPastTheDeadline(scan, BASE_TIME);
    await scanPastTheDeadline(scan, BASE_TIME + 60_000);

    const deferred = linesWith(PENDING_SCAN_DEFERRED_EVENT);
    expect(deferred).toHaveLength(1);
    expect(deferred[0]).toMatch(/^warn /u);
    expect(deferred[0]).toContain(`slug=${SLOW} timeoutMs=${PENDING_SCAN_TIMEOUT_MS}`);
    expect(linesWith(PENDING_SCAN_RECOVERED_EVENT)).toEqual([]);
    expectCircuitUntouched(db);

    state.slow = false;
    await scan(BASE_TIME + 120_000);

    expect(linesWith(PENDING_SCAN_RECOVERED_EVENT)).toEqual([
      `info evt=${PENDING_SCAN_RECOVERED_EVENT} slug=${SLOW} deferredScans=2`,
    ]);
    expect(listEngramQueue({}, db).items).toEqual([expect.objectContaining({ slug: SLOW, status: "queued" })]);
  });

  it("tells the operator once when a Space has been deferred for a run of scans, and about a later run only a day after", async () => {
    const db = seededDb([SLOW, HEALTHY]);
    const { adapter, state } = adapterFor([SLOW, HEALTHY]);
    const { notifyOperator, scan } = coordinatorWith(db, adapter);
    const deferredNotices = () =>
      notifyOperator.mock.calls.map(([notice]) => notice).filter((notice) => notice.kind === "memory_scan_deferred");
    let now = BASE_TIME;
    const deferredScan = async () => {
      await scanPastTheDeadline(scan, now);
      now += 60_000;
    };
    const completedScan = async () => {
      state.slow = false;
      await scan(now);
      now += 60_000;
      state.slow = true;
    };

    for (let scans = 1; scans < PENDING_SCAN_DEFERRAL_NOTICE_SCANS; scans += 1) {
      await deferredScan();
    }
    expect(deferredNotices()).toEqual([]);

    await deferredScan();
    expect(deferredNotices()).toEqual([
      {
        kind: "memory_scan_deferred",
        slug: SLOW,
        deferredScans: PENDING_SCAN_DEFERRAL_NOTICE_SCANS,
        timeoutMs: PENDING_SCAN_TIMEOUT_MS,
      },
    ]);

    await deferredScan();
    await deferredScan();
    expect(deferredNotices()).toHaveLength(1);
    expectCircuitUntouched(db);

    // A check that completes ends the run, but a new run within the day is not told.
    await completedScan();
    for (let scans = 0; scans < PENDING_SCAN_DEFERRAL_NOTICE_SCANS; scans += 1) {
      await deferredScan();
    }
    expect(deferredNotices()).toHaveLength(1);

    // A run that is still going a day after the first notice is told then.
    now = BASE_TIME + (PENDING_SCAN_DEFERRAL_NOTICE_SCANS - 1) * 60_000 + PENDING_SCAN_DEFERRAL_NOTICE_INTERVAL_MS;
    await deferredScan();
    expect(deferredNotices()).toHaveLength(2);
    expect(notifyOperator.mock.calls.every(([notice]) => notice.kind === "memory_scan_deferred")).toBe(true);
  });

  it("goes on with the scan when telling the operator fails", async () => {
    const db = seededDb([SLOW, HEALTHY]);
    const { adapter, inspectPending } = adapterFor([SLOW, HEALTHY]);
    const { notifyOperator, scan } = coordinatorWith(db, adapter);
    notifyOperator.mockRejectedValue(new Error("bell unavailable"));

    for (let scans = 0; scans < PENDING_SCAN_DEFERRAL_NOTICE_SCANS; scans += 1) {
      await scanPastTheDeadline(scan, BASE_TIME + scans * 60_000);
    }

    expect(notifyOperator).toHaveBeenCalledOnce();
    expect(inspectPending.mock.calls.filter(([slug]) => slug === HEALTHY)).toHaveLength(
      PENDING_SCAN_DEFERRAL_NOTICE_SCANS,
    );
    expectCircuitUntouched(db);
  });

  it("refuses a manual trigger with its own code and leaves the circuit alone", async () => {
    const db = seededDb([SLOW]);
    const { adapter } = adapterFor([SLOW]);
    const { coordinator, notifyOperator } = coordinatorWith(db, adapter);

    const triggered = coordinator.trigger(SLOW).then(
      () => null,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(PENDING_SCAN_TIMEOUT_MS);

    expect(await triggered).toEqual(new Error("engram_memory_space_pending_scan_timed_out"));
    expectCircuitUntouched(db);
    expect(notifyOperator).not.toHaveBeenCalled();
    expect(listEngramQueue({}, db).total).toBe(0);
  });
});
