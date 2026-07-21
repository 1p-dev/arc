import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrateEasyDb } from "../easy-db/schema.js";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { EngramCoordinator } from "./coordinator.js";
import {
  claimNextEngram,
  enqueueEngram,
  getEngramCoordinatorSettings,
  getEngramMemorySettings,
  getEngramRun,
  importLegacyEngramSettings,
  listEngramQueue,
  markEngramRunning,
  prepareEngramLaunch,
  recordEngramProbationarySuccess,
  recordEngramSuspiciousFailure,
} from "./store.js";
import type { EngramRuntimeAdapter } from "./types.js";

vi.mock("../easy-db/database.js", () => ({
  getEasyDb: () => {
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
  createSubsystemLogger: () => ({ warn: () => {} }),
}));
vi.mock("./capacity.js", () => ({
  getEngramCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
}));

const BASE_TIME = Date.parse("2026-07-21T12:00:00.000Z");
const openDatabases: DatabaseSync[] = [];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

function createDb(): DatabaseSync {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migrateEasyDb(db);
  openDatabases.push(db);
  return db;
}

function seedSpaces(db: DatabaseSync, slugs: readonly string[]): void {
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
}

function createAdapter(
  inspectPending: EngramRuntimeAdapter["inspectPending"],
  injectHealthCheck: EngramRuntimeAdapter["injectHealthCheck"] = vi
    .fn()
    .mockResolvedValue({ inputId: "health:1" }),
  memorySlugs: readonly string[] = [],
): EngramRuntimeAdapter {
  return {
    listMemorySpaces: () =>
      memorySlugs.map((slug) => ({
        slug,
        title: slug,
        sleepEnabled: true,
        thresholdFiles: 1,
        thresholdMinutes: 60,
      })),
    inspectPending,
    launch: vi.fn().mockResolvedValue({ agentRunId: "agent-run:1" }),
    injectHealthCheck,
    waitForRun: () => new Promise(() => {}),
    notifyFault: vi.fn(),
  };
}

function startStoredRun(params: {
  coordinator: EngramCoordinator;
  db: DatabaseSync;
  slug: string;
  snapshot?: string[];
}) {
  const queued = enqueueEngram(
    {
      slug: params.slug,
      triggerKind: "automatic",
      reason: "files",
      priority: 1,
    },
    params.db,
  );
  const claimed = claimNextEngram(8, params.coordinator.ownerId, 5 * 60_000, Date.now(), params.db);
  if (!claimed || claimed.id !== queued.id) throw new Error("test claim failed");
  prepareEngramLaunch(
    {
      queueId: claimed.id,
      sessionKey: `agent:engram:sleep:${params.slug}:${claimed.id}`,
      pendingSnapshot: params.snapshot ?? [`inbox:${params.slug}.md`],
      leaseOwner: params.coordinator.ownerId,
      leaseExpiresAt: Date.now() + 5 * 60_000,
    },
    params.db,
  );
  const run = markEngramRunning(
    {
      queueId: claimed.id,
      runId: claimed.id,
      agentRunId: `agent-run:${claimed.id}`,
      leaseOwner: params.coordinator.ownerId,
    },
    params.db,
  );
  return { queued, run };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME);
});

afterEach(() => {
  for (const db of openDatabases.splice(0)) db.close();
  vi.useRealTimers();
});

describe("Engram coordinator safety loop", () => {
  it("accepts completion only after independently verified progress", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const adapter = createAdapter(() => ({
      hasWork: false,
      inboxFiles: 0,
      pendingKeys: [],
      hasZoneWork: false,
    }));
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });

    const result = await coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: run.sessionKey },
      summary: { moved: 1 },
    });

    expect(result).toMatchObject({
      slug: "legal-memory",
      status: "completed",
      pendingBefore: 1,
      pendingAfter: 0,
    });
    expect(getEngramRun(run.id, db)).toMatchObject({ status: "completed", pendingAfter: 0 });
    expect(listEngramQueue({}, db).total).toBe(0);
  });

  it("aborts all active Engrams but records one failure and cancels siblings", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const abortAll = vi.fn();
    const adapter = createAdapter((slug) => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: [`inbox:${slug}.md`],
      hasZoneWork: false,
    }));
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });
    const first = startStoredRun({ coordinator, db, slug: "legal-memory" }).run;
    const sibling = startStoredRun({ coordinator, db, slug: "travel-memory" }).run;

    const result = await coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: first.sessionKey },
    });

    expect(result.status).toBe("faulted");
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramRun(first.id, db)?.status).toBe("failed");
    expect(getEngramRun(sibling.id, db)?.status).toBe("cancelled");
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      enabled: true,
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
    });
    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      sleepEnabled: true,
      faultReason: "Engram reported completion without a verified reduction in pending work.",
    });
    expect(getEngramMemorySettings("travel-memory", db)).toMatchObject({
      sleepEnabled: true,
      faultReason: null,
    });
  });

  it("keeps circuit re-enable at cap one until a verified probation run succeeds", async () => {
    const db = createDb();
    for (let failure = 1; failure <= 7; failure += 1) {
      recordEngramSuspiciousFailure({ reason: `Failure ${failure}`, now: BASE_TIME + failure }, db);
    }
    let now = BASE_TIME + 10;
    const adapter = createAdapter(() => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: ["inbox:pending.md"],
      hasZoneWork: false,
    }));
    const coordinator = new EngramCoordinator({
      db,
      now: () => now,
      getRuntimeAdapter: () => adapter,
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
      getGovernorStatus: () => ({
        enabled: false,
        mode: "dark",
        posture: "normal",
        pressureState: null,
        stale: false,
        sinceMs: null,
        restrictions: [],
        decisions: {},
      }),
      isDiskSafeguardActive: () => false,
    });

    const reenabled = coordinator.reenable();
    expect(reenabled).toMatchObject({ consecutiveFailures: 0, probationAfterAt: now });
    const probationState = await (
      coordinator as unknown as {
        resolveDispatchState(): Promise<{ maxConcurrent: number }>;
      }
    ).resolveDispatchState();
    expect(probationState.maxConcurrent).toBe(1);

    now += 2;
    expect(recordEngramProbationarySuccess({ runStartedAt: now - 1, now }, db).accepted).toBe(true);
    const normalState = await (
      coordinator as unknown as {
        resolveDispatchState(): Promise<{ maxConcurrent: number }>;
      }
    ).resolveDispatchState();
    expect(normalState.maxConcurrent).toBe(2);
  });

  it("injects a check after ten minutes and requires a tool checkpoint within five", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const injectHealthCheck = vi.fn().mockResolvedValue({ inputId: "health:1" });
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:legal-memory.md"],
        hasZoneWork: false,
      }),
      injectHealthCheck,
    );
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });

    await expect(
      coordinator.checkpointSleep({ caller: { agentId: "engram", sessionKey: run.sessionKey } }),
    ).rejects.toThrow("engram_checkpoint_claim_lost");

    vi.setSystemTime(BASE_TIME + 10 * 60_000);
    await (
      coordinator as unknown as { superviseHealth(now: number): Promise<void> }
    ).superviseHealth(Date.now());
    expect(injectHealthCheck).toHaveBeenCalledTimes(1);

    const checkpoint = await coordinator.checkpointSleep({
      caller: { agentId: "engram", sessionKey: run.sessionKey },
      message: "Still processing the inbox.",
    });
    expect(checkpoint).toMatchObject({
      status: "recorded",
      checkpointedAt: BASE_TIME + 10 * 60_000,
      nextHealthCheckAt: BASE_TIME + 20 * 60_000,
    });
    await expect(
      coordinator.checkpointSleep({ caller: { agentId: "engram", sessionKey: run.sessionKey } }),
    ).rejects.toThrow("engram_checkpoint_claim_lost");

    vi.setSystemTime(BASE_TIME + 20 * 60_000);
    await (
      coordinator as unknown as { superviseHealth(now: number): Promise<void> }
    ).superviseHealth(Date.now());
    expect(injectHealthCheck).toHaveBeenCalledTimes(2);

    vi.setSystemTime(BASE_TIME + 25 * 60_000);
    await (
      coordinator as unknown as { superviseHealth(now: number): Promise<void> }
    ).superviseHealth(Date.now());
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramRun(run.id, db)?.status).toBe("timed_out");
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(1);
  });

  it("fails one episode when health-check injection never settles", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const injectHealthCheck = vi.fn(() => new Promise<never>(() => {}));
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:legal-memory.md"],
        hasZoneWork: false,
      }),
      injectHealthCheck,
    );
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });

    vi.setSystemTime(BASE_TIME + 10 * 60_000);
    const supervision = (
      coordinator as unknown as { superviseHealth(now: number): Promise<void> }
    ).superviseHealth(Date.now());
    await flushMicrotasks();
    expect(injectHealthCheck).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30_000);
    await supervision;

    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramRun(run.id, db)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("health-check injection timed out"),
    });
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(1);
  });

  it("fails closed and records one episode when the health supervisor throws", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const adapter = createAdapter(() => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: ["inbox:legal-memory.md"],
      hasZoneWork: false,
    }));
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    const healthTick = vi.fn().mockRejectedValue(new Error("supervisor exploded"));
    const internal = coordinator as unknown as {
      started: boolean;
      nextScanAt: number | null;
      healthTick: () => Promise<void>;
      kickHealth(): void;
      resolveDispatchState(): Promise<{ pause: { paused: boolean; code: string | null } }>;
    };
    internal.started = true;
    internal.nextScanAt = Number.MAX_SAFE_INTEGER;
    internal.healthTick = healthTick;

    internal.kickHealth();
    await flushMicrotasks();

    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramRun(run.id, db)?.status).toBe("failed");
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(1);
    expect(adapter.notifyFault).toHaveBeenCalledTimes(1);
    await expect(internal.resolveDispatchState()).resolves.toMatchObject({
      pause: { paused: true, code: "runtime_unavailable" },
    });

    internal.kickHealth();
    await flushMicrotasks();
    expect(healthTick).toHaveBeenCalledTimes(1);
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(1);
    internal.started = false;
  });

  it("stays process-locally paused when the health failure cannot reach SQLite", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const adapter = createAdapter(() => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: ["inbox:legal-memory.md"],
      hasZoneWork: false,
    }));
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    db.exec(`
      CREATE TRIGGER reject_health_failure_persistence
      BEFORE UPDATE OF consecutive_failures ON engram_coordinator_settings
      WHEN NEW.consecutive_failures > OLD.consecutive_failures
      BEGIN
        SELECT RAISE(ABORT, 'simulated unavailable circuit store');
      END
    `);
    const internal = coordinator as unknown as {
      started: boolean;
      nextScanAt: number | null;
      healthTick: () => Promise<void>;
      kickHealth(): void;
      resolveDispatchState(): Promise<{ pause: { paused: boolean; code: string | null } }>;
    };
    internal.started = true;
    internal.nextScanAt = Number.MAX_SAFE_INTEGER;
    internal.healthTick = vi.fn().mockRejectedValue(new Error("supervisor exploded"));

    internal.kickHealth();
    await flushMicrotasks();

    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramRun(run.id, db)?.status).toBe("running");
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);
    await expect(internal.resolveDispatchState()).resolves.toMatchObject({
      pause: { paused: true, code: "runtime_unavailable" },
    });
    internal.started = false;
  });

  it("stops active work without counting a failure when an operator switches Engram off", () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const abortAll = vi.fn();
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:legal-memory.md"],
        hasZoneWork: false,
      }),
      undefined,
      ["legal-memory"],
    );
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });

    const settings = coordinator.updateSettings({ enabled: false });

    expect(settings.enabled).toBe(false);
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramRun(run.id, db)?.status).toBe("cancelled");
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);
    expect(getEngramMemorySettings("legal-memory", db)?.faultAt).toBeNull();
  });

  it("supervises health while the inventory scan is blocked", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const scan = deferred<[]>();
    const injectHealthCheck = vi.fn().mockResolvedValue({ inputId: "health:blocked-scan" });
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:legal-memory.md"],
        hasZoneWork: false,
      }),
      injectHealthCheck,
    );
    adapter.listMemorySpaces = () => scan.promise;
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: vi.fn(),
    });
    startStoredRun({ coordinator, db, slug: "legal-memory" });

    const internal = coordinator as unknown as {
      started: boolean;
      kickHealth(): void;
    };
    internal.started = true;
    coordinator.kick();
    await flushMicrotasks();
    vi.setSystemTime(BASE_TIME + 10 * 60_000);
    internal.kickHealth();
    await flushMicrotasks();

    expect(injectHealthCheck).toHaveBeenCalledTimes(1);
    internal.started = false;
    scan.resolve([]);
    await flushMicrotasks();
  });

  it("drains only the disabled Memory Space without recording a failure", () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const abortAll = vi.fn();
    const adapter = createAdapter(() => ({
      hasWork: false,
      inboxFiles: 0,
      pendingKeys: [],
      hasZoneWork: false,
    }));
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    const travel = enqueueEngram(
      { slug: "travel-memory", triggerKind: "automatic", reason: "files", priority: 1 },
      db,
    );

    expect(coordinator.updateMemorySettings("legal-memory", { sleepEnabled: false })).toMatchObject(
      {
        sleepEnabled: false,
      },
    );

    expect(abortAll).toHaveBeenCalledWith(
      "Sleep was switched off for this Memory Space by an operator.",
      new Set([run.sessionKey]),
    );
    expect(getEngramRun(run.id, db)?.status).toBe("cancelled");
    expect(listEngramQueue({}, db).items).toEqual([
      expect.objectContaining({ id: travel.id, slug: "travel-memory", status: "queued" }),
    ]);
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);
  });

  it("removes an unregistered Memory Space after cancelling its active run", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const abortAll = vi.fn();
    const adapter = createAdapter(() => ({
      hasWork: false,
      inboxFiles: 0,
      pendingKeys: [],
      hasZoneWork: false,
    }));
    adapter.listMemorySpaces = () => [
      {
        slug: "travel-memory",
        title: "Travel",
        sleepEnabled: true,
        thresholdFiles: 1,
        thresholdMinutes: 60,
      },
    ];
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });

    await (coordinator as unknown as { scanAndQueue(now: number): Promise<void> }).scanAndQueue(
      BASE_TIME,
    );

    expect(abortAll).toHaveBeenCalledWith(
      "The target Memory Space is no longer registered; its Engram run was cancelled.",
      new Set([run.sessionKey]),
    );
    expect(getEngramRun(run.id, db)?.status).toBe("cancelled");
    expect(getEngramMemorySettings("legal-memory", db)).toBeNull();
    expect(getEngramMemorySettings("travel-memory", db)).not.toBeNull();
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);
  });

  it("discovers exact fresh Memory Space state without pruning existing inventory", async () => {
    const db = createDb();
    seedSpaces(db, ["existing-memory"]);
    const adapter = createAdapter(
      () => ({
        hasWork: false,
        inboxFiles: 0,
        pendingKeys: [],
        hasZoneWork: false,
      }),
      undefined,
      ["existing-memory", "fresh-memory"],
    );
    const listMemorySpaces = vi.spyOn(adapter, "listMemorySpaces");
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });

    await expect(coordinator.getMemoryStates(["fresh-memory"])).resolves.toEqual([
      expect.objectContaining({
        settings: expect.objectContaining({ slug: "fresh-memory", sleepEnabled: true }),
        queue: null,
      }),
    ]);
    expect(getEngramMemorySettings("existing-memory", db)).not.toBeNull();
    expect(listMemorySpaces).toHaveBeenCalledTimes(1);

    enqueueEngram(
      { slug: "fresh-memory", triggerKind: "manual", reason: "manual", priority: 100 },
      db,
    );
    await expect(coordinator.getMemoryStates(["fresh-memory"])).resolves.toEqual([
      expect.objectContaining({
        queue: expect.objectContaining({ status: "queued", sessionKey: null }),
      }),
    ]);
    expect(listMemorySpaces).toHaveBeenCalledTimes(1);
  });

  it("aborts and settles a launch that resolves after operator disable without a failure", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const launch = deferred<{ agentRunId: string }>();
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:legal-memory.md"],
        hasZoneWork: false,
      }),
      undefined,
      ["legal-memory"],
    );
    adapter.launch = vi.fn(() => launch.promise);
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });

    await coordinator.start();
    await flushMicrotasks();
    expect(adapter.launch).toHaveBeenCalledTimes(1);
    const launching = listEngramQueue({}, db).items[0]!;
    expect(launching.status).toBe("launching");

    coordinator.updateSettings({ enabled: false });
    launch.resolve({ agentRunId: "agent-run:late-disable" });
    await flushMicrotasks();

    expect(abortAll).toHaveBeenCalledTimes(2);
    expect(listEngramQueue({}, db).items).not.toContainEqual(
      expect.objectContaining({ id: launching.id }),
    );
    expect(listEngramQueue({}, db).items.every((item) => item.status === "queued")).toBe(true);
    expect(getEngramRun(`engram-cancel:${launching.id}`, db)?.status).toBe("cancelled");
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);
    await coordinator.stop();
  });

  it("faults one ambiguous prepared launch when its launch lease expires", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const launch = deferred<{ agentRunId: string }>();
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:legal-memory.md"],
        hasZoneWork: false,
      }),
      undefined,
      ["legal-memory"],
    );
    adapter.launch = vi.fn(() => launch.promise);
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });

    await coordinator.start();
    await flushMicrotasks();
    const launching = listEngramQueue({}, db).items[0]!;
    expect(launching.sessionKey).not.toBeNull();

    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(getEngramRun(`engram-launch:${launching.id}`, db)?.status).toBe("timed_out");
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(1);
    expect(abortAll).toHaveBeenCalledTimes(1);

    launch.resolve({ agentRunId: "agent-run:late-expired-lease" });
    await flushMicrotasks();
    expect(abortAll).toHaveBeenCalledTimes(2);
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(1);
    await coordinator.stop();
  });

  it("aborts and settles a launch that resolves after coordinator stop without a failure", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const launch = deferred<{ agentRunId: string }>();
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:legal-memory.md"],
        hasZoneWork: false,
      }),
      undefined,
      ["legal-memory"],
    );
    adapter.launch = vi.fn(() => launch.promise);
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });

    await coordinator.start();
    await flushMicrotasks();
    expect(adapter.launch).toHaveBeenCalledTimes(1);
    const launching = listEngramQueue({}, db).items[0]!;

    await coordinator.stop();
    launch.resolve({ agentRunId: "agent-run:late-stop" });
    await flushMicrotasks();

    expect(abortAll).toHaveBeenCalledTimes(2);
    expect(listEngramQueue({}, db).items).not.toContainEqual(
      expect.objectContaining({ id: launching.id }),
    );
    expect(getEngramRun(`engram-cancel:${launching.id}`, db)?.status).toBe("cancelled");
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);
  });

  it("treats prepared launch recovery as one cautious failure episode", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const preparedIds: string[] = [];
    for (const slug of ["legal-memory", "travel-memory"]) {
      const queued = enqueueEngram(
        { slug, triggerKind: "automatic", reason: "files", priority: 1 },
        db,
      );
      const claimed = claimNextEngram(8, "previous-owner", 60_000, BASE_TIME, db)!;
      expect(claimed.id).toBe(queued.id);
      prepareEngramLaunch(
        {
          queueId: claimed.id,
          sessionKey: `agent:engram:sleep:${slug}:${claimed.id}`,
          pendingSnapshot: [`inbox:${slug}.md`],
          leaseOwner: "previous-owner",
          leaseExpiresAt: BASE_TIME + 60_000,
        },
        db,
      );
      preparedIds.push(claimed.id);
    }
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:pending.md"],
        hasZoneWork: false,
      }),
      undefined,
      ["legal-memory", "travel-memory"],
    );
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });

    await coordinator.start();
    await flushMicrotasks();

    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(1);
    for (const id of preparedIds) {
      expect(getEngramRun(`engram-launch:${id}`, db)?.status).toBe("failed");
    }
    const queue = listEngramQueue({}, db).items;
    expect(queue.every((item) => item.status === "queued")).toBe(true);
    for (const id of preparedIds) {
      expect(queue).not.toContainEqual(expect.objectContaining({ id }));
    }
    await coordinator.stop();
  });

  it("cancels and reports queued rows beyond the first two hundred", async () => {
    const db = createDb();
    const slugs = Array.from(
      { length: 205 },
      (_, index) => `space-${String(index).padStart(3, "0")}`,
    );
    seedSpaces(db, slugs);
    let lowestPriorityId = "";
    for (const [priority, slug] of slugs.entries()) {
      const item = enqueueEngram({ slug, triggerKind: "automatic", reason: "files", priority }, db);
      if (priority === 0) lowestPriorityId = item.id;
    }
    const adapter = createAdapter(() => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: ["inbox:pending.md"],
      hasZoneWork: false,
    }));
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
      isDiskSafeguardActive: () => false,
    });

    const snapshot = await coordinator.snapshot({ memoryLimit: 1, memoryOffset: 0 });
    expect(snapshot.memorySpaces.items[0]).toMatchObject({
      slug: "space-000",
      queueStatus: "queued",
    });
    expect(coordinator.cancelQueueItem(lowestPriorityId)).toBe(true);
    expect(listEngramQueue({}, db).total).toBe(204);
  });
});
