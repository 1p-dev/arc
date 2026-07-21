import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrateEasyDb } from "../easy-db/schema.js";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { EngramCoordinator } from "./coordinator.js";
import {
  claimNextEngram,
  countActiveEngrams,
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
import type { EngramRuntimeAdapter, EngramTargetBinding } from "./types.js";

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

function targetBinding(slug: string): EngramTargetBinding {
  return {
    memoryId: `memory:${slug}`,
    bindingVersion: 1,
    rootFingerprint: `root:${slug}`,
    workspaceId: `workspace:${slug}`,
    basePath: null,
    foldSourceId: `fold:${slug}`,
    foldProjectSlug: slug,
    foldProjectId: `fold-project:${slug}`,
    foldEndpointUrl: null,
    layout: "two-zone",
    indexedRoot: "memory",
    excludedRoots: [],
    zones: [{ path: "inbox", policy: "curated" }],
  };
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
    resolveTargetBinding: (slug) => targetBinding(slug),
    inspectPending,
    launch: vi.fn().mockResolvedValue({ agentRunId: "agent-run:1" }),
    injectHealthCheck,
    waitForRun: () => new Promise(() => {}),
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
      targetBinding: targetBinding(params.slug),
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
  it("does not admit Engram tools while a launch is only prepared", () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () =>
        createAdapter(() => ({
          hasWork: true,
          inboxFiles: 1,
          pendingKeys: ["inbox:legal-memory.md"],
          hasZoneWork: false,
        })),
    });
    const queued = enqueueEngram(
      {
        slug: "legal-memory",
        triggerKind: "automatic",
        reason: "files",
        priority: 1,
      },
      db,
    );
    const claimed = claimNextEngram(1, coordinator.ownerId, 5 * 60_000, Date.now(), db);
    if (!claimed || claimed.id !== queued.id) throw new Error("test claim failed");
    const sessionKey = `agent:engram:sleep:legal-memory:${claimed.id}`;
    prepareEngramLaunch(
      {
        queueId: claimed.id,
        sessionKey,
        pendingSnapshot: ["inbox:legal-memory.md"],
        targetBinding: targetBinding("legal-memory"),
        leaseOwner: coordinator.ownerId,
        leaseExpiresAt: Date.now() + 5 * 60_000,
      },
      db,
    );
    const caller = { agentId: "engram", sessionKey };

    expect(coordinator.getActiveTarget(caller)).toBeNull();
    expect(() => coordinator.beginOperation(caller)).toThrow("engram_active_target_not_found");
  });

  it("revokes target, tools, checkpoint and completion immediately when the health lease expires", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () =>
        createAdapter(() => ({
          hasWork: false,
          inboxFiles: 0,
          pendingKeys: [],
          hasZoneWork: false,
        })),
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    const caller = { agentId: "engram", sessionKey: run.sessionKey };
    const admittedBeforeExpiry = coordinator.beginOperation(caller);

    vi.setSystemTime(BASE_TIME + 15 * 60_000 + 1);

    expect(coordinator.getActiveTarget(caller)).toBeNull();
    expect(() => coordinator.beginOperation(caller)).toThrow("engram_active_target_not_found");
    await expect(coordinator.assertOperationActive(admittedBeforeExpiry.id)).rejects.toThrow(
      "engram_operation_lease_revoked",
    );
    await expect(coordinator.checkpointSleep({ caller })).rejects.toThrow(
      "engram_active_target_not_found",
    );
    await expect(coordinator.completeSleep({ caller })).resolves.toMatchObject({
      status: "rejected",
      message: expect.stringContaining("No active coordinator-owned Engram target"),
    });
    coordinator.endOperation(admittedBeforeExpiry.id);
  });

  it("keeps an accepted completion active until its gateway command settles", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const settlement = deferred<{
      status: "ok" | "error" | "timeout";
      error?: string;
    }>();
    const adapter = createAdapter(() => ({
      hasWork: false,
      inboxFiles: 0,
      pendingKeys: [],
      hasZoneWork: false,
    }));
    adapter.waitForRun = vi.fn(() => settlement.promise);
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    if (!run.sessionKey || !run.agentRunId) throw new Error("test run was not launched");
    const kick = vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(
        queueId: string,
        sessionKey: string,
        agentRunId: string,
        runtime: EngramRuntimeAdapter,
      ): void;
    };
    internal.started = true;
    internal.watchRun(run.id, run.sessionKey, run.agentRunId, adapter);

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
    expect(getEngramRun(run.id, db)).toMatchObject({ status: "running", pendingAfter: null });
    expect(countActiveEngrams(db)).toBe(1);
    expect(listEngramQueue({}, db).total).toBe(1);
    expect(kick).not.toHaveBeenCalled();
    await expect(
      coordinator.settlePersistedSleepCompletion({
        agentId: "engram",
        sessionKey: run.sessionKey,
      }),
    ).resolves.toBe(false);
    expect(getEngramRun(run.id, db)?.status).toBe("running");

    settlement.resolve({ status: "ok" });
    await flushMicrotasks();

    expect(getEngramRun(run.id, db)).toMatchObject({ status: "completed", pendingAfter: 0 });
    expect(countActiveEngrams(db)).toBe(0);
    expect(listEngramQueue({}, db).total).toBe(0);
    expect(kick).toHaveBeenCalledTimes(1);
    internal.started = false;
  });

  it("defers an accepted fault until settlement, then cancels sibling Engrams", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const abortAll = vi.fn();
    const settlement = deferred<{
      status: "ok" | "error" | "timeout";
      error?: string;
    }>();
    const adapter = createAdapter((slug) => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: [`inbox:${slug}.md`],
      hasZoneWork: false,
    }));
    adapter.waitForRun = vi.fn(() => settlement.promise);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });
    const first = startStoredRun({ coordinator, db, slug: "legal-memory" }).run;
    const sibling = startStoredRun({ coordinator, db, slug: "travel-memory" }).run;
    if (!first.sessionKey || !first.agentRunId) throw new Error("test run was not launched");
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(
        queueId: string,
        sessionKey: string,
        agentRunId: string,
        runtime: EngramRuntimeAdapter,
      ): void;
    };
    internal.started = true;
    internal.watchRun(first.id, first.sessionKey, first.agentRunId, adapter);

    const result = await coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: first.sessionKey },
    });

    expect(result.status).toBe("faulted");
    expect(abortAll).not.toHaveBeenCalled();
    expect(getEngramRun(first.id, db)?.status).toBe("running");
    expect(getEngramRun(sibling.id, db)?.status).toBe("running");
    expect(countActiveEngrams(db)).toBe(2);

    settlement.resolve({ status: "ok" });
    await flushMicrotasks();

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
    internal.started = false;
  });

  it("applies an accepted fault once its completion result is persisted", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const abortAll = vi.fn();
    const settlement = deferred<{
      status: "ok" | "error" | "timeout";
      error?: string;
    }>();
    const adapter = createAdapter((slug) => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: [`inbox:${slug}.md`],
      hasZoneWork: false,
    }));
    adapter.waitForRun = vi.fn(() => settlement.promise);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });
    const first = startStoredRun({ coordinator, db, slug: "legal-memory" }).run;
    const sibling = startStoredRun({ coordinator, db, slug: "travel-memory" }).run;
    if (!first.sessionKey || !first.agentRunId) throw new Error("test run was not launched");
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(
        queueId: string,
        sessionKey: string,
        agentRunId: string,
        runtime: EngramRuntimeAdapter,
      ): void;
    };
    internal.started = true;
    internal.watchRun(first.id, first.sessionKey, first.agentRunId, adapter);
    const caller = { agentId: "engram", sessionKey: first.sessionKey };

    await expect(
      coordinator.completeSleep({ caller, error: "The memory contract is unsafe." }),
    ).resolves.toMatchObject({ status: "faulted" });
    expect(getEngramRun(first.id, db)?.status).toBe("running");
    expect(getEngramRun(sibling.id, db)?.status).toBe("running");

    await expect(coordinator.settlePersistedSleepCompletion(caller)).resolves.toBe(true);

    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramRun(first.id, db)?.status).toBe("failed");
    expect(getEngramRun(sibling.id, db)?.status).toBe("cancelled");
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
      lastFailureReason: "The memory contract is unsafe.",
    });

    await expect(coordinator.settlePersistedSleepCompletion(caller)).resolves.toBe(false);
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(1);

    settlement.resolve({ status: "ok" });
    await flushMicrotasks();
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(1);
    internal.started = false;
  });

  it("blocks new dispatch as soon as a faulted completion is accepted", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "queued-memory"]);
    const settlement = deferred<{
      status: "ok" | "error" | "timeout";
      error?: string;
    }>();
    const adapter = createAdapter((slug) => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: [`inbox:${slug}.md`],
      hasZoneWork: false,
    }));
    adapter.waitForRun = vi.fn(() => settlement.promise);
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    const active = startStoredRun({ coordinator, db, slug: "legal-memory" }).run;
    enqueueEngram(
      {
        slug: "queued-memory",
        triggerKind: "automatic",
        reason: "files",
        priority: 1,
      },
      db,
    );
    if (!active.sessionKey || !active.agentRunId) throw new Error("test run was not launched");
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(
        queueId: string,
        sessionKey: string,
        agentRunId: string,
        runtime: EngramRuntimeAdapter,
      ): void;
      dispatchAvailable(): Promise<void>;
    };
    internal.started = true;
    internal.watchRun(active.id, active.sessionKey, active.agentRunId, adapter);

    await expect(
      coordinator.completeSleep({
        caller: { agentId: "engram", sessionKey: active.sessionKey },
        error: "The memory contract could not be applied safely.",
      }),
    ).resolves.toMatchObject({ status: "faulted" });
    await internal.dispatchAvailable();

    expect(adapter.launch).not.toHaveBeenCalled();
    expect(listEngramQueue({}, db).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slug: "legal-memory", status: "running" }),
        expect.objectContaining({ slug: "queued-memory", status: "queued" }),
      ]),
    );
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);

    settlement.resolve({ status: "ok" });
    await flushMicrotasks();
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
    });
    internal.started = false;
  });

  it("rejects duplicate and unrelated completion calls without freeing the slot", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const inspection = deferred<{
      hasWork: boolean;
      inboxFiles: number;
      pendingKeys: string[];
      hasZoneWork: boolean;
    }>();
    const inspectPending = vi.fn(() => inspection.promise);
    const adapter = createAdapter(inspectPending);
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });

    const accepted = coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: run.sessionKey },
      summary: { moved: 1 },
    });
    await flushMicrotasks();

    await expect(
      coordinator.completeSleep({
        caller: { agentId: "engram", sessionKey: run.sessionKey },
      }),
    ).resolves.toMatchObject({
      status: "rejected",
      message: expect.stringContaining("already accepted"),
    });
    await expect(
      coordinator.completeSleep({
        caller: { agentId: "engram", sessionKey: "agent:engram:sleep:other" },
      }),
    ).resolves.toMatchObject({ status: "rejected" });

    inspection.resolve({
      hasWork: false,
      inboxFiles: 0,
      pendingKeys: [],
      hasZoneWork: false,
    });
    await expect(accepted).resolves.toMatchObject({ status: "completed" });
    expect(inspectPending).toHaveBeenCalledTimes(1);
    expect(getEngramRun(run.id, db)?.status).toBe("running");
    expect(countActiveEngrams(db)).toBe(1);
  });

  it("waits for an in-flight operation before verifying completion and closes admission", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const inspectPending = vi.fn(() => ({
      hasWork: false,
      inboxFiles: 0,
      pendingKeys: [],
      hasZoneWork: false,
    }));
    const adapter = createAdapter(inspectPending);
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    const caller = { agentId: "engram", sessionKey: run.sessionKey };
    const lease = coordinator.beginOperation(caller);

    const completion = coordinator.completeSleep({ caller, summary: { moved: 1 } });
    await flushMicrotasks();

    expect(inspectPending).not.toHaveBeenCalled();
    expect(() => coordinator.beginOperation(caller)).toThrow("engram_completion_in_progress");

    coordinator.endOperation(lease.id);
    await expect(completion).resolves.toMatchObject({ status: "completed", pendingAfter: 0 });

    expect(inspectPending).toHaveBeenCalledWith("legal-memory", targetBinding("legal-memory"));
    expect(() => coordinator.beginOperation(caller)).toThrow("engram_completion_in_progress");
    coordinator.endOperation(lease.id);
  });

  it("does not verify a same-batch completion until its parallel mutation settles", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const releaseMutation = deferred<void>();
    const order: string[] = [];
    let pendingKeys = ["inbox:legal-memory.md"];
    const adapter = createAdapter(
      vi.fn(() => {
        order.push("inspect");
        return {
          hasWork: pendingKeys.length > 0,
          inboxFiles: pendingKeys.length,
          pendingKeys,
          hasZoneWork: false,
        };
      }),
    );
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    const caller = { agentId: "engram", sessionKey: run.sessionKey };

    const mutation = (async () => {
      const lease = coordinator.beginOperation(caller);
      await releaseMutation.promise;
      pendingKeys = [];
      order.push("mutation");
      coordinator.endOperation(lease.id);
    })();
    const completion = coordinator.completeSleep({ caller });
    await flushMicrotasks();

    expect(order).toEqual([]);
    releaseMutation.resolve();
    await expect(Promise.all([mutation, completion])).resolves.toEqual([
      undefined,
      expect.objectContaining({ status: "completed", pendingAfter: 0 }),
    ]);
    expect(order).toEqual(["mutation", "inspect"]);
  });

  it("revokes an admitted operation without forgetting its lease before release", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () =>
        createAdapter(() => ({
          hasWork: true,
          inboxFiles: 1,
          pendingKeys: ["inbox:legal-memory.md"],
          hasZoneWork: false,
        })),
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    const lease = coordinator.beginOperation({ agentId: "engram", sessionKey: run.sessionKey });
    const internal = coordinator as unknown as { operationLeases: Map<string, unknown> };

    await expect(coordinator.assertOperationActive(lease.id)).resolves.toBeUndefined();
    coordinator.updateSettings({ enabled: false });

    await expect(coordinator.assertOperationActive(lease.id)).rejects.toThrow(
      "engram_operation_lease_revoked",
    );
    expect(internal.operationLeases.has(lease.id)).toBe(true);
    coordinator.endOperation(lease.id);
    expect(internal.operationLeases.has(lease.id)).toBe(false);
  });

  it("revokes an admitted operation when its target binding changes before mutation", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const original = targetBinding("legal-memory");
    const moved = {
      ...original,
      excludedRoots: ["memory/new-nested-space"],
    };
    const bindingCheck = deferred<EngramTargetBinding>();
    const adapter = createAdapter(() => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: ["inbox:legal-memory.md"],
      hasZoneWork: false,
    }));
    adapter.resolveTargetBinding = vi.fn(() => bindingCheck.promise);
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    const lease = coordinator.beginOperation({ agentId: "engram", sessionKey: run.sessionKey });

    const assertion = coordinator.assertOperationActive(lease.id);
    bindingCheck.resolve(moved);

    await expect(assertion).rejects.toThrow("engram_operation_lease_revoked");
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramRun(run.id, db)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("changed before a workspace mutation"),
    });
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(1);
    coordinator.endOperation(lease.id);
  });

  it("faults completion when the bound Memory Space moves and inspects only the original target", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const original = targetBinding("legal-memory");
    const moved: EngramTargetBinding = {
      ...original,
      bindingVersion: original.bindingVersion + 1,
      rootFingerprint: "root:legal-memory:moved",
    };
    let current = original;
    const inspectPending = vi.fn((_slug: string, binding?: EngramTargetBinding) => {
      if (JSON.stringify(binding) !== JSON.stringify(current)) {
        throw new Error("engram_target_binding_changed");
      }
      return {
        hasWork: false,
        inboxFiles: 0,
        pendingKeys: [],
        hasZoneWork: false,
      };
    });
    const settlement = deferred<{ status: "ok" | "error" | "timeout"; error?: string }>();
    const adapter = createAdapter(inspectPending);
    adapter.resolveTargetBinding = () => current;
    adapter.waitForRun = vi.fn(() => settlement.promise);
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    if (!run.sessionKey || !run.agentRunId) throw new Error("test run was not launched");
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(
        queueId: string,
        sessionKey: string,
        agentRunId: string,
        runtime: EngramRuntimeAdapter,
      ): void;
    };
    internal.started = true;
    internal.watchRun(run.id, run.sessionKey, run.agentRunId, adapter);
    current = moved;

    await expect(
      coordinator.completeSleep({
        caller: { agentId: "engram", sessionKey: run.sessionKey },
      }),
    ).resolves.toMatchObject({
      status: "faulted",
      message: expect.stringContaining("engram_target_binding_changed"),
    });
    expect(inspectPending).toHaveBeenCalledWith("legal-memory", original);
    expect(getEngramRun(run.id, db)?.status).toBe("running");

    settlement.resolve({ status: "ok" });
    await flushMicrotasks();

    expect(getEngramRun(run.id, db)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("engram_target_binding_changed"),
    });
    internal.started = false;
  });

  it("rechecks the target binding after accepted completion before recording success", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const original = targetBinding("legal-memory");
    const moved: EngramTargetBinding = {
      ...original,
      bindingVersion: 2,
      rootFingerprint: "root:legal-memory:moved-after-completion",
    };
    let current = original;
    const settlement = deferred<{
      status: "ok" | "error" | "timeout";
      error?: string;
    }>();
    const adapter = createAdapter(() => ({
      hasWork: false,
      inboxFiles: 0,
      pendingKeys: [],
      hasZoneWork: false,
    }));
    adapter.resolveTargetBinding = vi.fn(() => current);
    adapter.waitForRun = vi.fn(() => settlement.promise);
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    if (!run.sessionKey || !run.agentRunId) throw new Error("test run was not launched");
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(
        queueId: string,
        sessionKey: string,
        agentRunId: string,
        runtime: EngramRuntimeAdapter,
      ): void;
    };
    internal.started = true;
    internal.watchRun(run.id, run.sessionKey, run.agentRunId, adapter);

    await expect(
      coordinator.completeSleep({ caller: { agentId: "engram", sessionKey: run.sessionKey } }),
    ).resolves.toMatchObject({ status: "completed" });
    current = moved;
    settlement.resolve({ status: "ok" });
    await flushMicrotasks();

    expect(getEngramRun(run.id, db)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("changed before the completed run settled"),
    });
    internal.started = false;
  });

  it("faults an accepted completion when its gateway command does not settle cleanly", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const settlement = deferred<{
      status: "ok" | "error" | "timeout";
      error?: string;
    }>();
    const adapter = createAdapter(() => ({
      hasWork: false,
      inboxFiles: 0,
      pendingKeys: [],
      hasZoneWork: false,
    }));
    adapter.waitForRun = vi.fn(() => settlement.promise);
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    if (!run.sessionKey || !run.agentRunId) throw new Error("test run was not launched");
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(
        queueId: string,
        sessionKey: string,
        agentRunId: string,
        runtime: EngramRuntimeAdapter,
      ): void;
    };
    internal.started = true;
    internal.watchRun(run.id, run.sessionKey, run.agentRunId, adapter);

    await expect(
      coordinator.completeSleep({
        caller: { agentId: "engram", sessionKey: run.sessionKey },
      }),
    ).resolves.toMatchObject({ status: "completed" });
    expect(getEngramRun(run.id, db)?.status).toBe("running");

    settlement.resolve({ status: "error", error: "gateway command disappeared" });
    await flushMicrotasks();

    expect(getEngramRun(run.id, db)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("gateway command disappeared"),
    });
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
    });
    internal.started = false;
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

  it("fails closed once when the runtime adapter disappears before a health check", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const adapter = createAdapter(() => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: ["inbox:legal-memory.md"],
      hasZoneWork: false,
    }));
    let runtimeAvailable = true;
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => {
        if (!runtimeAvailable) throw new Error("runtime adapter unavailable");
        return adapter;
      },
      abortAllEngramSessions: abortAll,
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });

    runtimeAvailable = false;
    vi.setSystemTime(BASE_TIME + 10 * 60_000);
    const superviseHealth = (
      coordinator as unknown as { superviseHealth(now: number): Promise<void> }
    ).superviseHealth.bind(coordinator);
    await superviseHealth(Date.now());
    await superviseHealth(Date.now());

    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramRun(run.id, db)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("runtime adapter unavailable"),
    });
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(1);
  });

  it("recovers an expired running lease as one failure episode", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const adapter = createAdapter(() => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: ["inbox:legal-memory.md"],
      hasZoneWork: false,
    }));
    const abortAll = vi.fn();
    const notifyOperator = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
      notifyOperator,
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    db.prepare(
      `UPDATE engram_queue
          SET lease_expires_at = ?, next_health_check_at = ?, health_check_deadline = NULL
        WHERE id = ?`,
    ).run(BASE_TIME + 1_000, BASE_TIME + 10 * 60_000, run.id);
    vi.setSystemTime(BASE_TIME + 2_000);
    const internal = coordinator as unknown as {
      started: boolean;
      healthTick(): Promise<void>;
    };
    internal.started = true;

    await internal.healthTick();
    await internal.healthTick();

    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramRun(run.id, db)).toMatchObject({
      status: "timed_out",
      error: "Engram run missed its health-check deadline",
    });
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(1);
    internal.started = false;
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
    const notifyOperator = vi.fn().mockResolvedValue(undefined);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
      notifyOperator,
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
    expect(notifyOperator).toHaveBeenCalledTimes(1);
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

  it("bounds a hung asynchronous inventory scan and waits an hour before retrying", async () => {
    const db = createDb();
    const adapter = createAdapter(() => ({
      hasWork: false,
      inboxFiles: 0,
      pendingKeys: [],
      hasZoneWork: false,
    }));
    const listMemorySpaces = vi.fn(() => new Promise<never>(() => {}));
    adapter.listMemorySpaces = listMemorySpaces;
    const notifyOperator = vi.fn().mockResolvedValue(undefined);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      notifyOperator,
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
    });
    const internal = coordinator as unknown as {
      started: boolean;
      tick(): Promise<void>;
      resolveDispatchState(): Promise<{ pause: { paused: boolean; code: string | null } }>;
    };

    internal.started = true;
    const scan = internal.tick();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(30_000);
    await scan;

    await expect(internal.resolveDispatchState()).resolves.toMatchObject({
      pause: { paused: true, code: "runtime_unavailable" },
    });
    expect(listMemorySpaces).toHaveBeenCalledTimes(1);
    expect(notifyOperator).toHaveBeenCalledWith({
      kind: "coordinator_fault",
      reason: expect.stringContaining("inventory scan failed"),
      retryAt: BASE_TIME + 30_000 + 60 * 60_000,
    });

    vi.setSystemTime(BASE_TIME + 30_000 + 59 * 60_000);
    await internal.tick();
    expect(listMemorySpaces).toHaveBeenCalledTimes(1);

    const firstRetryAt = BASE_TIME + 30_000 + 60 * 60_000;
    vi.setSystemTime(firstRetryAt);
    const repeatedScan = internal.tick();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(30_000);
    await repeatedScan;
    expect(listMemorySpaces).toHaveBeenCalledTimes(2);
    expect(notifyOperator).toHaveBeenCalledTimes(1);

    adapter.listMemorySpaces = () => [];
    vi.setSystemTime(firstRetryAt + 30_000 + 60 * 60_000);
    await internal.tick();
    await expect(internal.resolveDispatchState()).resolves.toMatchObject({
      pause: { paused: false, code: null },
    });
    internal.started = false;
  });

  it("durably disables and reports one Memory Space whose pending scan times out", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const inspectPending = vi.fn(() => new Promise<never>(() => {}));
    const adapter = createAdapter(inspectPending, undefined, ["legal-memory"]);
    const notifyOperator = vi.fn().mockResolvedValue(undefined);
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
      notifyOperator,
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    const internal = coordinator as unknown as { scanAndQueue(now: number): Promise<void> };

    const scan = internal.scanAndQueue(BASE_TIME);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(15_000);
    await scan;

    expect(abortAll).toHaveBeenCalledWith(
      expect.stringContaining("pending-work scan failed"),
      new Set([run.sessionKey]),
    );
    expect(getEngramRun(run.id, db)).toMatchObject({
      status: "cancelled",
      error: expect.stringContaining("pending-work scan failed"),
    });
    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      sleepEnabled: false,
      faultAt: new Date(BASE_TIME + 15_000).toISOString(),
      faultReason: expect.stringContaining("timed out"),
    });
    expect(notifyOperator).toHaveBeenCalledTimes(1);
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);

    await internal.scanAndQueue(Date.now());
    expect(inspectPending).toHaveBeenCalledTimes(1);
    expect(notifyOperator).toHaveBeenCalledTimes(1);
  });

  it("disables only the target Memory Space when a manual pending scan fails", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const adapter = createAdapter(() => {
      throw new Error("memory root is unavailable");
    });
    const notifyOperator = vi.fn().mockResolvedValue(undefined);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      notifyOperator,
    });

    await expect(coordinator.trigger("legal-memory")).rejects.toThrow(
      "pending-work scan failed during manual trigger",
    );

    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      sleepEnabled: false,
      faultReason: expect.stringContaining("memory root is unavailable"),
    });
    expect(getEngramMemorySettings("travel-memory", db)?.sleepEnabled).toBe(true);
    expect(notifyOperator).toHaveBeenCalledTimes(1);
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);
  });

  it("treats a pre-launch target fault as scoped rather than a global failure", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const adapter = createAdapter(() => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: ["inbox:legal-memory.md"],
      hasZoneWork: false,
    }));
    adapter.resolveTargetBinding = vi.fn(() => {
      throw new Error("target binding is invalid");
    });
    const notifyOperator = vi.fn().mockResolvedValue(undefined);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      notifyOperator,
    });
    const queued = enqueueEngram(
      { slug: "legal-memory", triggerKind: "manual", reason: "manual", priority: 100 },
      db,
    );
    const claimed = claimNextEngram(
      1,
      coordinator.ownerId,
      5 * 60_000,
      BASE_TIME,
      db,
    );
    if (!claimed || claimed.id !== queued.id) throw new Error("test claim failed");
    const internal = coordinator as unknown as {
      launchClaim(item: typeof claimed): Promise<void>;
    };

    await internal.launchClaim(claimed);

    expect(adapter.launch).not.toHaveBeenCalled();
    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      sleepEnabled: false,
      faultReason: expect.stringContaining("target preflight failed before launch"),
    });
    expect(getEngramMemorySettings("travel-memory", db)?.sleepEnabled).toBe(true);
    expect(getEngramRun(`engram-cancel:${claimed.id}`, db)?.status).toBe("cancelled");
    expect(notifyOperator).toHaveBeenCalledTimes(1);
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);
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

  it("faults an active Memory Space that disappears and preserves its safety history", async () => {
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
      "The target Memory Space disappeared from the registry during its active Engram run.",
    );
    expect(getEngramRun(run.id, db)?.status).toBe("failed");
    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      lastStartedAt: new Date(BASE_TIME).toISOString(),
      faultReason: "The target Memory Space disappeared from the registry during its active Engram run.",
    });
    expect(getEngramMemorySettings("travel-memory", db)).not.toBeNull();
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
    });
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

  it("pins one target binding through launch and faults if it changes after session start", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const original = targetBinding("legal-memory");
    const moved: EngramTargetBinding = {
      ...original,
      bindingVersion: original.bindingVersion + 1,
      rootFingerprint: "root:legal-memory:moved",
    };
    const inspectPending = vi.fn(() => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: ["inbox:legal-memory.md"],
      hasZoneWork: false,
    }));
    const adapter = createAdapter(inspectPending, undefined, ["legal-memory"]);
    adapter.resolveTargetBinding = vi.fn().mockReturnValueOnce(original).mockReturnValue(moved);
    const launchCalled = deferred<void>();
    adapter.launch = vi.fn(async () => {
      launchCalled.resolve();
      return { agentRunId: "agent-run:1" };
    });
    const abortCalled = deferred<void>();
    const abortAll = vi.fn(() => abortCalled.resolve());
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });

    await coordinator.start();
    await launchCalled.promise;
    await abortCalled.promise;
    await flushMicrotasks();

    expect(inspectPending).toHaveBeenCalledWith("legal-memory", original);
    expect(adapter.launch).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "legal-memory", targetBinding: original }),
    );
    const launchRequest = vi.mocked(adapter.launch).mock.calls[0]![0];
    const queueId = launchRequest.sessionKey.split(":").at(-1)!;
    expect(abortAll).toHaveBeenCalledWith(
      "The target Memory Space binding changed while its Engram run was launching.",
    );
    expect(getEngramRun(`engram-launch:${queueId}`, db)).toMatchObject({
      status: "failed",
      error: "The target Memory Space binding changed while its Engram run was launching.",
    });
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: expect.any(Number),
    });
    await coordinator.stop();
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
    const launchStarted = deferred<void>();
    adapter.launch = vi.fn(() => {
      launchStarted.resolve();
      return launch.promise;
    });
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });

    await coordinator.start();
    await launchStarted.promise;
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
    const launchStarted = deferred<void>();
    adapter.launch = vi.fn(() => {
      launchStarted.resolve();
      return launch.promise;
    });
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });

    await coordinator.start();
    await launchStarted.promise;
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

  it("records a cautious failure when a launch resolves after coordinator stop", async () => {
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
    const launchStarted = deferred<void>();
    adapter.launch = vi.fn(() => {
      launchStarted.resolve();
      return launch.promise;
    });
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });

    await coordinator.start();
    await launchStarted.promise;
    expect(adapter.launch).toHaveBeenCalledTimes(1);
    const launching = listEngramQueue({}, db).items[0]!;

    await coordinator.stop();
    expect(coordinator.getActiveTarget({
      agentId: "engram",
      sessionKey: launching.sessionKey ?? "",
    })).toBeNull();
    launch.resolve({ agentRunId: "agent-run:late-stop" });
    await flushMicrotasks();

    expect(abortAll).toHaveBeenCalledTimes(2);
    expect(listEngramQueue({}, db).items).not.toContainEqual(
      expect.objectContaining({ id: launching.id }),
    );
    expect(getEngramRun(`engram-launch:${launching.id}`, db)?.status).toBe("failed");
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
    });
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
          targetBinding: targetBinding(slug),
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
