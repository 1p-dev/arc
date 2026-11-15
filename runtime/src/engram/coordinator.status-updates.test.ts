import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  startMaintenanceScheduler,
} from "../gateway/maintenance-scheduler.js";
import { __resetPeriodicTasksForTest } from "../infra/periodic-tasks.js";
import { MEMORY_SPACE_BASELINE_VERSION } from "../memory-spaces/provider.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { clearEngramCoreBridgeForTest } from "./adapter-registry.js";
import type { EngramProviderReadinessDecision } from "./capacity.js";
import { EngramCoordinator, type EngramCoordinatorDependencies } from "./coordinator.js";
import { enqueueEngram, importLegacyEngramSettings, listEngramQueue } from "./store.js";
import type { EngramCoordinatorSnapshot, EngramRuntimeAdapter } from "./types.js";

// Every status snapshot reads the queue total through listEngramQueue, and
// nothing else on these paths does, so its calls count the snapshots built.
vi.mock("./store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./store.js")>();
  return { ...actual, listEngramQueue: vi.fn(actual.listEngramQueue) };
});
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
  createSubsystemLogger: () => ({ warn: () => {}, info: () => {}, debug: () => {} }),
}));

const BASE_TIME = Date.parse("2026-07-21T12:00:00.000Z");
const SLUG = "legal-memory";
const READY: EngramProviderReadinessDecision = { ready: true, provider: "test", reason: null };
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const opened: DatabaseSync[] = [];
const dirs: string[] = [];
let gateway: MaintenanceScheduler;

function openDb(file = ":memory:"): DatabaseSync {
  const db = new (requireNodeSqlite().DatabaseSync)(file);
  opened.push(db);
  return db;
}

function seeded(db: DatabaseSync): DatabaseSync {
  migratePlayerOneDb(db);
  importLegacyEngramSettings(
    [{ slug: SLUG, title: SLUG, sleepEnabled: true, thresholdFiles: 1, thresholdMinutes: 60 }],
    db,
  );
  db.prepare("UPDATE engram_memory_settings SET initial_cleanup_pending = 0 WHERE slug = ?").run(SLUG);
  return db;
}

function idleAdapter(): EngramRuntimeAdapter {
  return {
    listMemorySpaces: () => [
      {
        slug: SLUG,
        memoryId: `memory:${SLUG}`,
        bindingVersion: 1,
        title: SLUG,
        sleepEnabled: true,
        thresholdFiles: 1,
        thresholdMinutes: 60,
      },
    ],
    maintainBaseline: vi.fn(async () => ({
      version: MEMORY_SPACE_BASELINE_VERSION,
      status: "healthy" as const,
      identity: { id: `memory:${SLUG}`, bindingVersion: 1, rootFingerprint: `root:${SLUG}` },
      layout: "modern" as const,
      paths: { system: "system", inbox: "memory/inbox", library: "memory/library" },
      createdDirectories: [],
      code: null,
      reason: null,
    })),
    resolveTargetBinding: vi.fn(() => {
      throw new Error("no launch in these tests");
    }),
    inspectPending: vi.fn(async () => ({ hasWork: false, inboxFiles: 0, pendingKeys: [], hasZoneWork: false })),
    launch: vi.fn().mockRejectedValue(new Error("no launch in these tests")),
    injectHealthCheck: vi.fn().mockResolvedValue({ inputId: "health:1" }),
    sessionActivityAt: vi.fn(async () => Date.now()),
    waitForRun: () => new Promise(() => {}),
  };
}

function coordinatorOn(db: DatabaseSync, overrides: EngramCoordinatorDependencies = {}) {
  const broadcasts: EngramCoordinatorSnapshot[] = [];
  const readiness = vi.fn(async () => READY);
  const adapter = idleAdapter();
  const coordinator = new EngramCoordinator({
    db,
    startupGraceMs: 0,
    getRuntimeAdapter: () => adapter,
    getProviderReadinessDecision: readiness,
    broadcast: (event, payload) => {
      if (event === "engram.coordinator.updated") {
        // The coordinator sends its snapshot as this event's payload.
        broadcasts.push(payload as EngramCoordinatorSnapshot);
      }
    },
    ...overrides,
  });
  return { coordinator, broadcasts, readiness };
}

/** Enqueued straight through the store, as no coordinator method does it: no explicit update follows. */
function enqueueQuietly(db: DatabaseSync, notBeforeAt = Date.now() + 24 * 60 * 60_000): void {
  enqueueEngram({ slug: SLUG, triggerKind: "manual", reason: "manual", priority: 1, notBeforeAt }, db);
}

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

const snapshotsBuilt = () => vi.mocked(listEngramQueue).mock.calls.length;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME);
  __resetMaintenanceRegistrationsForTest();
  gateway = startMaintenanceScheduler({ jobs: [], acceptRegistrations: true, log: quiet });
  vi.mocked(listEngramQueue).mockClear();
});

afterEach(async () => {
  await gateway.stop({ timeoutMs: 0 });
  for (const db of opened.splice(0)) {
    db.close();
  }
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  clearEngramCoreBridgeForTest();
  __resetMaintenanceRegistrationsForTest();
  __resetPeriodicTasksForTest();
  vi.useRealTimers();
});

describe("the Engram status update on the 5s ticks", () => {
  it("builds no snapshot and broadcasts nothing on a tick where nothing changed", async () => {
    const { coordinator, broadcasts } = coordinatorOn(seeded(openDb()));
    await coordinator.start();
    await vi.advanceTimersByTimeAsync(5_000);
    const built = snapshotsBuilt();
    const sent = broadcasts.length;
    expect(sent).toBeGreaterThan(0);

    // Ten pairs of ticks before the next scan, with nothing to report.
    await vi.advanceTimersByTimeAsync(50_000);

    expect(snapshotsBuilt()).toBe(built);
    expect(broadcasts).toHaveLength(sent);
    await coordinator.stop();
  });

  it("broadcasts each scan's new scan times once, then goes quiet again", async () => {
    const { coordinator, broadcasts } = coordinatorOn(seeded(openDb()));
    await coordinator.start();
    await vi.advanceTimersByTimeAsync(55_000);
    const before = broadcasts.length;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(broadcasts.length).toBe(before + 1);
    expect(broadcasts.at(-1)?.lastScanAt).toBe(BASE_TIME + 60_000);

    const built = snapshotsBuilt();
    await vi.advanceTimersByTimeAsync(50_000);
    expect(snapshotsBuilt()).toBe(built);
    await coordinator.stop();
  });

  it("broadcasts a write that no code path announces on the next tick", async () => {
    const db = seeded(openDb());
    const { coordinator, broadcasts } = coordinatorOn(db);
    await coordinator.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(broadcasts.at(-1)?.queuedCount).toBe(0);

    enqueueQuietly(db);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(broadcasts.at(-1)?.queuedCount).toBe(1);
    await coordinator.stop();
  });

  it("broadcasts a commit made on another connection to the file on the next tick", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engram-status-"));
    dirs.push(dir);
    const file = path.join(dir, "1p.db");
    const db = seeded(openDb(file));
    const other = openDb(file);
    const { coordinator, broadcasts } = coordinatorOn(db);
    await coordinator.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(broadcasts.at(-1)?.queuedCount).toBe(0);

    // The other connection has no triggers of this coordinator's: only the
    // file's data version can tell the coordinator about it.
    enqueueQuietly(other);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(broadcasts.at(-1)?.queuedCount).toBe(1);
    await coordinator.stop();
  });

  it("broadcasts a pause that ends with time, with no write at all", async () => {
    const { coordinator, broadcasts } = coordinatorOn(seeded(openDb()), { startupGraceMs: 12_000 });
    await coordinator.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(broadcasts.at(-1)?.pause).toMatchObject({ paused: true, code: "startup_grace" });

    await vi.advanceTimersByTimeAsync(5_000);

    expect(broadcasts.at(-1)?.pause).toEqual({ paused: false, code: null, reason: null });
    await coordinator.stop();
  });

  it("builds again for an update asked for while one is being built", async () => {
    let answer: (value: EngramProviderReadinessDecision) => void = () => {};
    const readiness = vi.fn(
      () =>
        new Promise<EngramProviderReadinessDecision>((resolve) => {
          answer = resolve;
        }),
    );
    const { coordinator, broadcasts } = coordinatorOn(seeded(openDb()), {
      getProviderReadinessDecision: readiness,
    });
    // The first update waits on the readiness check; the second, asked for
    // meanwhile, used to be dropped until the next tick's rebuild.
    coordinator.updateMemorySettings(SLUG, { thresholdFiles: 2 });
    await settle();
    expect(readiness).toHaveBeenCalledTimes(1);
    const built = snapshotsBuilt();
    coordinator.updateMemorySettings(SLUG, { thresholdFiles: 3 });

    answer(READY);
    await settle();

    expect(snapshotsBuilt()).toBe(built + 2);
    expect(broadcasts.at(-1)?.memorySpaces.items[0]?.thresholdFiles).toBe(3);
  });
});

describe("provider readiness on the 5s ticks", () => {
  it("is not asked again on ticks with no start due", async () => {
    const { coordinator, readiness } = coordinatorOn(seeded(openDb()));
    await coordinator.start();
    await vi.advanceTimersByTimeAsync(5_000);
    const asked = readiness.mock.calls.length;
    expect(asked).toBeGreaterThan(0);

    // Two scans and twenty-four ticks with the queue empty.
    await vi.advanceTimersByTimeAsync(120_000);

    expect(readiness).toHaveBeenCalledTimes(asked);
    await coordinator.stop();
  });

  it("is asked again for a due start once its answer is 30s old, and not before", async () => {
    const db = seeded(openDb());
    const readiness = vi.fn(
      async (): Promise<EngramProviderReadinessDecision> => ({ ready: false, provider: null, reason: "no provider" }),
    );
    const { coordinator } = coordinatorOn(db, { getProviderReadinessDecision: readiness });
    await coordinator.start();
    await vi.advanceTimersByTimeAsync(5_000);
    const asked = readiness.mock.calls.length;
    expect(asked).toBeGreaterThan(0);
    enqueueQuietly(db, Date.now());

    // The answer held was given at start: young enough until 30s.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(readiness).toHaveBeenCalledTimes(asked);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(readiness).toHaveBeenCalledTimes(asked + 1);
    await coordinator.stop();
  });

  it("is asked once for two status reads that land together", async () => {
    let answer: (value: EngramProviderReadinessDecision) => void = () => {};
    const readiness = vi.fn(
      () =>
        new Promise<EngramProviderReadinessDecision>((resolve) => {
          answer = resolve;
        }),
    );
    const { coordinator } = coordinatorOn(seeded(openDb()), { getProviderReadinessDecision: readiness });

    const first = coordinator.snapshot();
    const second = coordinator.snapshot();
    await settle();
    answer(READY);

    const [a, b] = await Promise.all([first, second]);
    expect(readiness).toHaveBeenCalledTimes(1);
    expect(a.pause).toEqual(b.pause);
  });

  it("is asked again by a status read once its answer is 30s old", async () => {
    const { coordinator, readiness } = coordinatorOn(seeded(openDb()));
    await coordinator.snapshot();
    await vi.advanceTimersByTimeAsync(29_000);
    await coordinator.snapshot();
    expect(readiness).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    await coordinator.snapshot();

    expect(readiness).toHaveBeenCalledTimes(2);
  });
});
