import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  startMaintenanceScheduler,
} from "../gateway/maintenance-scheduler.js";
import { keepRunFailureReason } from "../gateway/run-failure-reason.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { __resetPeriodicTasksForTest, takePeriodicTasksSinceLastRead } from "../infra/periodic-tasks.js";
import { memorySystemPendingWork, pendingWorkSnapshot } from "../knowledge/memory-space-pending-work.js";
import {
  ensureNewMemorySpaceDirectories,
  newMemorySpaceReadContract,
  newMemorySpaceRecallIndex,
  newMemorySpaceSummary,
  newMemorySpaceWriteContract,
  newMemorySpaceZones,
} from "../knowledge/memory-system-scaffold.js";
import type { MemorySystemRow } from "../knowledge/memory-systems.js";
import {
  MEMORY_SPACE_BASELINE_VERSION,
  MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY,
} from "../memory-spaces/provider.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { clearEngramCoreBridgeForTest } from "./adapter-registry.js";
import { EngramCoordinator } from "./coordinator.js";
import { ENGRAM_PERIODIC_CLEANUP_PENDING_KEY } from "./policy.js";
import {
  claimNextEngram,
  clearEngramCircuitCooldown,
  countActiveEngrams,
  disableEngramMemoryAfterScanFailure,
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
  updateEngramMemorySettings,
} from "./store.js";
import type { EngramOperatorFaultNotice, EngramRuntimeAdapter, EngramTargetBinding } from "./types.js";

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
vi.mock("./capacity.js", () => ({
  getEngramCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
  getEngramProviderReadinessDecision: async () => ({
    ready: true,
    provider: "test",
    reason: null,
  }),
  getEngramRouteContextWindowTokens: () => 200_000,
}));

const BASE_TIME = Date.parse("2026-07-21T12:00:00.000Z");
const LOCAL_PERMANENT_FAILURE = {
  scope: "memory_space",
  permanence: "permanent",
  category: "contract",
  code: "memory_contract_invalid",
  reason: "WRITE.md is missing a valid filing contract.",
  remediation: "Repair WRITE.md, then re-enable sleep for this Memory Space.",
} as const;
/** Confined to one Space, not certainly permanent: parks that Space (#775). */
const PARKABLE_FAULT = {
  scope: "memory_space",
  permanence: "transient",
  category: "target_access",
  code: "library_deposit_route_rejected",
  reason: "The workspace guard rejected memory/library/inbox.",
  remediation: "Check the Memory Space's zone policy.",
} as const;
const DAY = 24 * 60 * 60_000;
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
  for (let index = 0; index < 20; index += 1) {
    await Promise.resolve();
  }
}

function createDb(): DatabaseSync {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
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
  const markEstablished = db.prepare("UPDATE engram_memory_settings SET initial_cleanup_pending = 0 WHERE slug = ?");
  for (const slug of slugs) {
    markEstablished.run(slug);
  }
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
  injectHealthCheck: EngramRuntimeAdapter["injectHealthCheck"] = vi.fn().mockResolvedValue({ inputId: "health:1" }),
  memorySlugs: readonly string[] = [],
  sessionActivityAt: EngramRuntimeAdapter["sessionActivityAt"] = vi.fn(async () => Date.now()),
): EngramRuntimeAdapter {
  return {
    listMemorySpaces: () =>
      memorySlugs.map((slug) => ({
        slug,
        memoryId: `memory:${slug}`,
        bindingVersion: 1,
        title: slug,
        sleepEnabled: true,
        thresholdFiles: 1,
        thresholdMinutes: 60,
      })),
    resolveTargetBinding: (slug) => targetBinding(slug),
    inspectPending,
    launch: vi.fn().mockResolvedValue({ agentRunId: "agent-run:1" }),
    injectHealthCheck,
    sessionActivityAt,
    waitForRun: () => new Promise(() => {}),
  };
}

function baselineResult(slug: string, status: "healthy" | "repaired" = "healthy") {
  return {
    version: MEMORY_SPACE_BASELINE_VERSION,
    status,
    identity: {
      id: `memory:${slug}`,
      bindingVersion: 1,
      rootFingerprint: `root:${slug}`,
    },
    layout: "modern" as const,
    paths: {
      system: "system",
      inbox: "memory/inbox",
      library: "memory/library",
    },
    createdDirectories: status === "repaired" ? ["memory/library"] : [],
    code: null,
    reason: null,
  };
}

function startStoredRun(params: {
  coordinator: EngramCoordinator;
  db: DatabaseSync;
  slug: string;
  snapshot?: string[];
  binding?: EngramTargetBinding;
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
  if (!claimed || claimed.id !== queued.id) {
    throw new Error("test claim failed");
  }
  prepareEngramLaunch(
    {
      queueId: claimed.id,
      sessionKey: `agent:engram:sleep:${params.slug}:${claimed.id}`,
      pendingSnapshot: params.snapshot ?? [`inbox:${params.slug}.md`],
      targetBinding: params.binding ?? targetBinding(params.slug),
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

/** The run reports a blocked pass, and the completion tool's result is persisted. */
async function reportAcceptedFault(
  coordinator: EngramCoordinator,
  run: { sessionKey: string | null },
  failure: Record<string, unknown>,
  toolCallId: string,
): Promise<void> {
  if (!run.sessionKey) {
    throw new Error("test run was not launched");
  }
  const caller = { agentId: "engram", sessionKey: run.sessionKey };
  await expect(coordinator.completeSleep({ caller, toolCallId, failure })).resolves.toMatchObject({
    status: "faulted",
  });
  await expect(coordinator.settlePersistedSleepCompletion({ ...caller, toolCallId })).resolves.toBe(true);
}

/**
 * `registerEngramCoreBridge` guards a process-wide singleton, so a test that
 * fails between `start()` and `stop()` leaves the bridge registered and every
 * later `start()` throws `engram_core_bridge_already_registered`, hiding the one
 * real failure behind a wall of identical errors. Drop any registration the test
 * did not release itself, through the module's own reset hook rather than by
 * reaching into the global registry.
 */
function releaseLeakedCoreBridge(): void {
  clearEngramCoreBridgeForTest();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME);
});

afterEach(() => {
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
  releaseLeakedCoreBridge();
  // The scan's job and the periodic names are process-wide too: a test that
  // fails before stop() must not leave them to the next one.
  __resetMaintenanceRegistrationsForTest();
  __resetPeriodicTasksForTest();
  vi.useRealTimers();
});

describe("Engram coordinator safety loop", () => {
  it("does not dispatch during the first five minutes after coordinator startup", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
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
      getProviderReadinessDecision: async () => ({
        ready: true,
        provider: "openai-codex",
        reason: null,
      }),
    });

    await coordinator.start();
    await flushMicrotasks();

    expect(adapter.launch).not.toHaveBeenCalled();
    await expect(coordinator.snapshot()).resolves.toMatchObject({
      pause: { paused: true, code: "startup_grace" },
    });
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
    });

    vi.setSystemTime(BASE_TIME + 5 * 60_000);
    await expect(coordinator.snapshot()).resolves.toMatchObject({
      pause: { paused: false, code: null },
    });
    expect(adapter.launch).not.toHaveBeenCalled();
    await coordinator.stop();
  });

  it("keeps work queued without a failure until routed provider authentication is ready", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    let providerReady = false;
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
    adapter.maintainBaseline = vi.fn(async (slug) => baselineResult(slug));
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      startupGraceMs: 0,
      getProviderReadinessDecision: async () => ({
        ready: providerReady,
        provider: providerReady ? "openai-codex" : null,
        reason: providerReady ? null : "Engram is waiting for a connected model provider.",
      }),
    });

    await coordinator.start();
    await flushMicrotasks();

    expect(adapter.launch).not.toHaveBeenCalled();
    expect(listEngramQueue({}, db).items).toEqual([
      expect.objectContaining({ slug: "legal-memory", status: "queued" }),
    ]);
    await expect(coordinator.snapshot()).resolves.toMatchObject({
      pause: { paused: true, code: "provider_unavailable" },
    });
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
    });

    providerReady = true;
    vi.setSystemTime(BASE_TIME + 30_000);
    await expect(coordinator.snapshot()).resolves.toMatchObject({
      pause: { paused: false, code: null },
    });
    await coordinator.stop();
  });

  it("rechecks cached model admission immediately after routing or provider changes", async () => {
    const db = createDb();
    let capacityPaused = true;
    const getCapacityDecision = vi.fn(async () => ({
      paused: capacityPaused,
      provider: "openai-codex",
      reason: capacityPaused ? "The routed provider is inside the Engram reserve." : null,
    }));
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () =>
        createAdapter(() => ({
          hasWork: false,
          inboxFiles: 0,
          pendingKeys: [],
          hasZoneWork: false,
        })),
      getProviderReadinessDecision: async () => ({
        ready: true,
        provider: "openai-codex",
        reason: null,
      }),
      getCapacityDecision,
    });

    await expect(coordinator.snapshot()).resolves.toMatchObject({
      pause: { paused: true, code: "low_capacity" },
    });
    capacityPaused = false;
    await expect(coordinator.snapshot()).resolves.toMatchObject({
      pause: { paused: true, code: "low_capacity" },
    });
    expect(getCapacityDecision).toHaveBeenCalledTimes(1);

    const kick = vi.spyOn(coordinator, "kick");
    coordinator.recheckModelAdmission({ refreshUsage: true });

    await expect(coordinator.snapshot()).resolves.toMatchObject({
      pause: { paused: false, code: null },
    });
    expect(getCapacityDecision).toHaveBeenCalledTimes(2);
    expect(kick).toHaveBeenCalledOnce();
  });

  it("discards an in-flight capacity result after model admission changes", async () => {
    const db = createDb();
    const firstDecision = deferred<{
      paused: boolean;
      provider: string;
      reason: string | null;
    }>();
    const getCapacityDecision = vi
      .fn()
      .mockImplementationOnce(() => firstDecision.promise)
      .mockResolvedValue({ paused: false, provider: "openai-codex", reason: null });
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () =>
        createAdapter(() => ({
          hasWork: false,
          inboxFiles: 0,
          pendingKeys: [],
          hasZoneWork: false,
        })),
      getProviderReadinessDecision: async () => ({
        ready: true,
        provider: "openai-codex",
        reason: null,
      }),
      getCapacityDecision,
    });

    const snapshot = coordinator.snapshot();
    await flushMicrotasks();
    expect(getCapacityDecision).toHaveBeenCalledOnce();

    coordinator.recheckModelAdmission();
    firstDecision.resolve({
      paused: true,
      provider: "anthropic",
      reason: "The previous route was inside the Engram reserve.",
    });

    await expect(snapshot).resolves.toMatchObject({
      pause: { paused: false, code: null },
    });
    expect(getCapacityDecision).toHaveBeenCalledTimes(2);
  });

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
    if (!claimed || claimed.id !== queued.id) {
      throw new Error("test claim failed");
    }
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

    // Past the reply deadline AND its lease grace (old tracker #627): the lease
    // now outlives the deadline it protects, and revocation follows the lease.
    vi.setSystemTime(BASE_TIME + 15 * 60_000 + 30_000 + 1);

    expect(coordinator.getActiveTarget(caller)).toBeNull();
    expect(() => coordinator.beginOperation(caller)).toThrow("engram_active_target_not_found");
    await expect(coordinator.assertOperationActive(admittedBeforeExpiry.id)).rejects.toThrow(
      "engram_operation_lease_revoked",
    );
    await expect(coordinator.checkpointSleep({ caller })).rejects.toThrow("engram_active_target_not_found");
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
    if (!run.sessionKey || !run.agentRunId) {
      throw new Error("test run was not launched");
    }
    const kick = vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(queueId: string, sessionKey: string, agentRunId: string, runtime: EngramRuntimeAdapter): void;
    };
    internal.started = true;
    internal.watchRun(run.id, run.sessionKey, run.agentRunId, adapter);

    const result = await coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: run.sessionKey },
      toolCallId: "complete-success",
      summary: { moved: 1 },
      cleanupCompleted: false,
    });

    expect(result).toMatchObject({
      slug: "legal-memory",
      status: "completed",
      pendingBefore: 1,
      pendingAfter: 0,
      cleanupCompleted: false,
    });
    expect(getEngramRun(run.id, db)).toMatchObject({ status: "running", pendingAfter: null });
    expect(countActiveEngrams(db)).toBe(1);
    expect(listEngramQueue({}, db).total).toBe(1);
    expect(kick).not.toHaveBeenCalled();
    await expect(
      coordinator.settlePersistedSleepCompletion({
        agentId: "engram",
        sessionKey: run.sessionKey,
        toolCallId: "complete-success",
      }),
    ).resolves.toBe(true);
    expect(getEngramRun(run.id, db)?.status).toBe("running");

    settlement.resolve({ status: "ok" });
    await flushMicrotasks();

    expect(getEngramRun(run.id, db)).toMatchObject({
      status: "completed",
      pendingAfter: 0,
      summary: { moved: 1 },
    });
    expect(getEngramRun(run.id, db)?.summary).toEqual({ moved: 1 });
    expect(countActiveEngrams(db)).toBe(0);
    expect(listEngramQueue({}, db).total).toBe(0);
    expect(kick).toHaveBeenCalledTimes(1);
    internal.started = false;
  });

  it("parks only the Memory Space whose run ended unverified; the sibling keeps sleeping (#710)", async () => {
    const db = createDb();
    seedSpaces(db, ["affiliate-websites", "sibling", "third"]);
    const quiet = deferred<{ status: "ok" | "error" | "timeout"; error?: string }>();
    const siblingWait = deferred<{ status: "ok" | "error" | "timeout"; error?: string }>();
    const abortAll = vi.fn();
    const notifyOperator = vi.fn();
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
      notifyOperator,
    });
    const { run } = startStoredRun({ coordinator, db, slug: "affiliate-websites" });
    // The sibling's own start-interval gate is per space, so it launches too.
    const { run: siblingRun } = startStoredRun({ coordinator, db, slug: "sibling" });
    if (!run.sessionKey || !run.agentRunId || !siblingRun.sessionKey || !siblingRun.agentRunId) {
      throw new Error("test runs were not launched");
    }
    // Keyed by the agent run id the watcher hands over (`agent-run:<queue id>`).
    adapter.waitForRun = vi.fn((agentRunId: string) =>
      agentRunId === run.agentRunId ? quiet.promise : siblingWait.promise,
    );
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(queueId: string, sessionKey: string, agentRunId: string, runtime: EngramRuntimeAdapter): void;
    };
    internal.started = true;
    internal.watchRun(run.id, run.sessionKey, run.agentRunId, adapter);
    internal.watchRun(siblingRun.id, siblingRun.sessionKey, siblingRun.agentRunId, adapter);

    // The model finished its work and simply never called
    // memory_system_sleep_complete: the session ends cleanly, no intent.
    quiet.resolve({ status: "ok" });
    await flushMicrotasks();

    expect(getEngramRun(run.id, db)).toMatchObject({
      status: "failed",
      error: "Engram session ended without verified completion",
      failureScope: "memory_space",
      failureCode: "completion_unverified",
    });
    expect(getEngramMemorySettings("affiliate-websites", db)).toMatchObject({
      sleepEnabled: true,
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
    });
    // Only that space's session was stopped, and only that space is parked.
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(abortAll).toHaveBeenCalledWith(
      expect.stringContaining("without verified completion"),
      new Set([run.sessionKey]),
    );
    expect(notifyOperator).toHaveBeenCalledTimes(1);
    expect(notifyOperator).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "memory_cooldown",
        slug: "affiliate-websites",
        cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
      }),
    );

    // The sibling still sleeps, and the coordinator's global row never moved.
    expect(getEngramRun(siblingRun.id, db)?.status).toBe("running");
    expect(countActiveEngrams(db)).toBe(1);
    expect(getEngramMemorySettings("sibling", db)).toMatchObject({ cooldownUntil: null, faultAt: null });
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
      lastFailureReason: null,
    });
    // And the parked space refuses a manual trigger while a third space can
    // still be queued: the pause is the space's, not the coordinator's.
    expect(() =>
      enqueueEngram({ slug: "affiliate-websites", triggerKind: "manual", reason: "manual", priority: 100 }, db),
    ).toThrow("engram_memory_space_cooldown");
    expect(enqueueEngram({ slug: "third", triggerKind: "manual", reason: "manual", priority: 100 }, db)).toMatchObject({
      slug: "third",
    });
    internal.started = false;
  });

  it.each(["transient", "unknown"] as const)(
    "parks only the Space whose run reported a %s fault confined to it; the others keep sleeping (#775)",
    async (permanence) => {
      const db = createDb();
      seedSpaces(db, ["legal-memory", "travel-memory", "third"]);
      const abortAll = vi.fn();
      const notifyOperator = vi.fn();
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
        notifyOperator,
      });
      vi.spyOn(coordinator, "kick").mockImplementation(() => {});
      const failure = { ...PARKABLE_FAULT, permanence };
      const first = startStoredRun({ coordinator, db, slug: "legal-memory" }).run;
      const sibling = startStoredRun({ coordinator, db, slug: "travel-memory" }).run;
      const internal = coordinator as unknown as { hasAcceptedGlobalFaultIntent(): boolean };
      const caller = { agentId: "engram", sessionKey: first.sessionKey };

      await expect(
        coordinator.completeSleep({ caller, toolCallId: "complete-parkable", failure }),
      ).resolves.toMatchObject({ status: "faulted", failure });
      // Waiting for its own settlement holds up nobody else's dispatch.
      expect(internal.hasAcceptedGlobalFaultIntent()).toBe(false);
      await expect(
        coordinator.settlePersistedSleepCompletion({ ...caller, toolCallId: "complete-parkable" }),
      ).resolves.toBe(true);

      expect(getEngramRun(first.id, db)).toMatchObject({
        status: "failed",
        failureScope: "memory_space",
        failurePermanence: permanence,
        failureCode: "library_deposit_route_rejected",
      });
      expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
        sleepEnabled: true,
        cooldownUntil: BASE_TIME + DAY,
        parkSignature: "target_access/library_deposit_route_rejected",
        consecutiveParks: 1,
      });
      // Only its own session is stopped, and the notice names only this Space.
      expect(abortAll).toHaveBeenCalledTimes(1);
      expect(abortAll).toHaveBeenCalledWith(failure.reason, new Set([first.sessionKey]));
      expect(notifyOperator).toHaveBeenCalledTimes(1);
      expect(notifyOperator).toHaveBeenCalledWith({
        kind: "memory_cooldown",
        slug: "legal-memory",
        reason: failure.reason,
        cooldownUntil: BASE_TIME + DAY,
        failure,
        consecutiveParks: 1,
        sameFailureSpaces: 1,
        systemicLimit: 4,
        parkedSpaces: 1,
        anyFailureLimit: 6,
        windowMs: 2 * DAY,
      });

      // The sibling still sleeps, a third Space can still queue, and the
      // coordinator's global row never moved.
      expect(getEngramRun(sibling.id, db)?.status).toBe("running");
      expect(getEngramMemorySettings("travel-memory", db)).toMatchObject({ cooldownUntil: null, faultAt: null });
      expect(getEngramCoordinatorSettings(db)).toMatchObject({
        consecutiveFailures: 0,
        cooldownUntil: null,
        lastFailureReason: null,
      });
      expect(
        enqueueEngram({ slug: "third", triggerKind: "manual", reason: "manual", priority: 100 }, db),
      ).toMatchObject({ slug: "third" });
      expect(() =>
        enqueueEngram({ slug: "legal-memory", triggerKind: "manual", reason: "manual", priority: 100 }, db),
      ).toThrow("engram_memory_space_cooldown");
    },
  );

  it("still pauses every Space at once for a system fault with the same code (#775)", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const abortAll = vi.fn();
    const notifyOperator = vi.fn();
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
      notifyOperator,
    });
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    // The same input as the parked case with only the scope changed.
    const failure = { ...PARKABLE_FAULT, scope: "system" } as const;
    const first = startStoredRun({ coordinator, db, slug: "legal-memory" }).run;
    const sibling = startStoredRun({ coordinator, db, slug: "travel-memory" }).run;
    const internal = coordinator as unknown as { hasAcceptedGlobalFaultIntent(): boolean };
    const caller = { agentId: "engram", sessionKey: first.sessionKey };

    await expect(coordinator.completeSleep({ caller, toolCallId: "complete-system", failure })).resolves.toMatchObject({
      status: "faulted",
      failure,
    });
    expect(internal.hasAcceptedGlobalFaultIntent()).toBe(true);
    await expect(
      coordinator.settlePersistedSleepCompletion({ ...caller, toolCallId: "complete-system" }),
    ).resolves.toBe(true);

    expect(getEngramRun(first.id, db)?.status).toBe("failed");
    expect(getEngramRun(sibling.id, db)?.status).toBe("cancelled");
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + DAY,
    });
    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      cooldownUntil: null,
      parkSignature: null,
      consecutiveParks: 0,
    });
    expect(abortAll).toHaveBeenCalledWith(failure.reason);
    expect(notifyOperator).toHaveBeenCalledWith(expect.objectContaining({ kind: "global_fault", failure }));
  });

  it("pauses sleep for every Space when a fourth Space fails the same way, across coordinator restarts (#775)", async () => {
    const db = createDb();
    seedSpaces(db, ["a", "b", "c", "d", "bystander"]);
    const notices: EngramOperatorFaultNotice[] = [];
    let abortAll = vi.fn();
    let bystander: { id: string } | null = null;
    for (const slug of ["a", "b", "c", "d"]) {
      // A fresh coordinator for every failure, as after a gateway restart: the
      // count lives in 1p.db, so a restart cannot set it back to zero.
      abortAll = vi.fn();
      const coordinator = new EngramCoordinator({
        db,
        getRuntimeAdapter: () =>
          createAdapter((space) => ({
            hasWork: true,
            inboxFiles: 1,
            pendingKeys: [`inbox:${space}.md`],
            hasZoneWork: false,
          })),
        abortAllEngramSessions: abortAll,
        notifyOperator: (notice) => {
          notices.push(notice);
        },
      });
      vi.spyOn(coordinator, "kick").mockImplementation(() => {});
      if (slug === "d") {
        bystander = startStoredRun({ coordinator, db, slug: "bystander" }).run;
      }
      const run = startStoredRun({ coordinator, db, slug }).run;
      await reportAcceptedFault(coordinator, run, PARKABLE_FAULT, `complete-${slug}`);
    }

    expect(notices.map((notice) => notice.kind)).toEqual([
      "memory_cooldown",
      "memory_cooldown",
      "memory_cooldown",
      "systemic_fault",
    ]);
    expect(
      notices.slice(0, 3).map((notice) => (notice.kind === "memory_cooldown" ? notice.sameFailureSpaces : null)),
    ).toEqual([1, 2, 3]);
    expect(notices[3]).toEqual({
      kind: "systemic_fault",
      basis: "same_failure",
      slug: "d",
      reason: expect.stringContaining(
        "4 Memory Spaces failed the same way (target_access/library_deposit_route_rejected)",
      ),
      signature: "target_access/library_deposit_route_rejected",
      spaces: ["a", "b", "c", "d"].map((slug) => ({
        slug,
        signature: "target_access/library_deposit_route_rejected",
      })),
      windowMs: 2 * DAY,
      cooldownUntil: BASE_TIME + DAY,
      consecutiveFailures: 1,
      globallyDisabled: false,
      failure: PARKABLE_FAULT,
    });
    // The fourth failure stops every Engram session, not only its own.
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(abortAll).toHaveBeenCalledWith(expect.stringContaining("4 Memory Spaces failed the same way"));
    expect(getEngramRun(bystander!.id, db)?.status).toBe("cancelled");
    expect(countActiveEngrams(db)).toBe(0);
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + DAY,
    });
  });

  it("pauses every Space when six fail in different ways, naming each with its code (#775)", async () => {
    const db = createDb();
    const slugs = ["a", "b", "c", "d", "e", "f"];
    seedSpaces(db, slugs);
    const notices: EngramOperatorFaultNotice[] = [];
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () =>
        createAdapter((space) => ({
          hasWork: true,
          inboxFiles: 1,
          pendingKeys: [`inbox:${space}.md`],
          hasZoneWork: false,
        })),
      abortAllEngramSessions: vi.fn(),
      notifyOperator: (notice) => {
        notices.push(notice);
      },
    });
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    for (const slug of slugs) {
      const run = startStoredRun({ coordinator, db, slug }).run;
      await reportAcceptedFault(
        coordinator,
        run,
        { ...PARKABLE_FAULT, code: `deposit_rejected_${slug}` },
        `complete-${slug}`,
      );
    }

    expect(notices.map((notice) => notice.kind)).toEqual([
      ...Array.from({ length: 5 }, () => "memory_cooldown"),
      "systemic_fault",
    ]);
    expect(
      notices.slice(0, 5).map((notice) => (notice.kind === "memory_cooldown" ? notice.parkedSpaces : null)),
    ).toEqual([1, 2, 3, 4, 5]);
    expect(notices[5]).toMatchObject({
      kind: "systemic_fault",
      basis: "mixed_failures",
      slug: "f",
      signature: null,
      spaces: slugs.map((slug) => ({ slug, signature: `target_access/deposit_rejected_${slug}` })),
    });
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + DAY,
    });
  });

  it("reports a parked Space's pause and lifts it early at the operator's request (#775)", async () => {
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
      abortAllEngramSessions: vi.fn(),
      notifyOperator: vi.fn(),
    });
    const kick = vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const run = startStoredRun({ coordinator, db, slug: "legal-memory" }).run;
    await reportAcceptedFault(coordinator, run, PARKABLE_FAULT, "complete-legal");

    const snapshot = await coordinator.snapshot();
    expect(snapshot.memorySpaces.items[0]).toMatchObject({
      slug: "legal-memory",
      cooldownUntil: BASE_TIME + DAY,
      parkSignature: "target_access/library_deposit_route_rejected",
      parkedAt: BASE_TIME,
      consecutiveParks: 1,
    });
    kick.mockClear();

    expect(coordinator.resumeMemorySpace("legal-memory")).toMatchObject({
      cooldownUntil: null,
      parkSignature: null,
      consecutiveParks: 0,
    });
    expect(kick).toHaveBeenCalledTimes(1);
    expect(
      enqueueEngram({ slug: "legal-memory", triggerKind: "manual", reason: "manual", priority: 100 }, db),
    ).toMatchObject({ slug: "legal-memory" });
  });

  it("fails closed when a successful completion result was not durably persisted", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const settlement = deferred<{
      status: "ok" | "error" | "timeout";
      error?: string;
    }>();
    const abortAll = vi.fn();
    const adapter = createAdapter(() => ({
      hasWork: false,
      inboxFiles: 0,
      pendingKeys: [],
      hasZoneWork: false,
    }));
    adapter.waitForRun = vi.fn(() => settlement.promise);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    if (!run.sessionKey || !run.agentRunId) {
      throw new Error("test run was not launched");
    }
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(queueId: string, sessionKey: string, agentRunId: string, runtime: EngramRuntimeAdapter): void;
    };
    internal.started = true;
    internal.watchRun(run.id, run.sessionKey, run.agentRunId, adapter);

    await expect(
      coordinator.completeSleep({
        caller: { agentId: "engram", sessionKey: run.sessionKey },
        toolCallId: "complete-not-persisted",
      }),
    ).resolves.toMatchObject({ status: "completed" });

    settlement.resolve({ status: "ok" });
    await flushMicrotasks();

    expect(getEngramRun(run.id, db)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("durably persisted"),
    });
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
    });
    internal.started = false;
  });

  it.each([
    {
      name: "accepts cleanup plus ordinary work when both are cleared",
      before: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY, "inbox:a.md"],
      after: [],
      cleanupCompleted: true,
      status: "completed",
      pendingAfter: 0,
      message: "pending work cleared",
    },
    {
      name: "accepts partial ordinary progress while cleanup remains due",
      before: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY, "inbox:a.md", "inbox:b.md"],
      after: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY, "inbox:b.md"],
      cleanupCompleted: false,
      status: "partial",
      pendingAfter: 2,
      message: "Verified progress accepted",
    },
    {
      name: "rejects an omitted cleanup attestation",
      before: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY, "inbox:a.md"],
      after: [],
      cleanupCompleted: undefined,
      status: "faulted",
      message: "omitted cleanup_completed",
    },
    {
      name: "rejects cleanup true while the marker remains",
      before: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY, "inbox:a.md"],
      after: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY],
      cleanupCompleted: true,
      status: "faulted",
      message: "marker remains",
    },
    {
      name: "keeps markerless initial cleanup retryable when it remains incomplete",
      before: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY, "inbox:a.md"],
      after: [],
      cleanupCompleted: false,
      status: "partial",
      pendingAfter: 1,
      message: "Verified progress accepted",
    },
    {
      name: "rejects marker-only progress when ordinary work was admitted",
      before: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY, "inbox:a.md"],
      after: ["inbox:a.md"],
      cleanupCompleted: true,
      retryFirst: true,
      status: "faulted",
      message: "without reducing any admitted inbox or zone work",
    },
    {
      name: "accepts a cleanup-only first pass when its marker is cleared",
      before: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY],
      after: [],
      cleanupCompleted: true,
      status: "completed",
      pendingAfter: 0,
      message: "pending work cleared",
    },
    {
      name: "accepts periodic cleanup with verified ordinary progress",
      before: [ENGRAM_PERIODIC_CLEANUP_PENDING_KEY, "inbox:a.md"],
      after: [],
      cleanupCompleted: true,
      status: "completed",
      pendingAfter: 0,
      message: "pending work cleared",
    },
    {
      name: "accepts ordinary progress when periodic cleanup remains incomplete",
      before: [ENGRAM_PERIODIC_CLEANUP_PENDING_KEY, "inbox:a.md", "inbox:b.md"],
      after: ["inbox:b.md"],
      cleanupCompleted: false,
      status: "partial",
      pendingAfter: 2,
      message: "Verified progress accepted",
    },
    {
      name: "rejects periodic cleanup which only removes its synthetic key",
      before: [ENGRAM_PERIODIC_CLEANUP_PENDING_KEY, "inbox:a.md"],
      after: ["inbox:a.md"],
      cleanupCompleted: true,
      retryFirst: true,
      status: "faulted",
      message: "without reducing any admitted inbox or zone work",
    },
  ] as const)("$name", async (testCase) => {
    const db = createDb();
    const slug = `cleanup-memory-${openDatabases.length}`;
    seedSpaces(db, [slug]);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () =>
        createAdapter(() => ({
          hasWork: testCase.after.length > 0,
          inboxFiles: testCase.after.filter((key) => key.startsWith("inbox:")).length,
          pendingKeys: [...testCase.after],
          hasZoneWork: testCase.after.some((key) => key.startsWith("zone:")),
        })),
    });
    const { run } = startStoredRun({
      coordinator,
      db,
      slug,
      snapshot: [...testCase.before],
    });

    if ("retryFirst" in testCase && testCase.retryFirst) {
      const first = await coordinator.completeSleep({
        caller: { agentId: "engram", sessionKey: run.sessionKey },
        toolCallId: `complete-${slug}-retry`,
        ...(testCase.cleanupCompleted === undefined ? {} : { cleanupCompleted: testCase.cleanupCompleted }),
      });
      expect(first.status).toBe("retry");
      expect(first.remainingInboxPaths).toEqual(["memory/inbox/a.md"]);
    }

    const result = await coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: run.sessionKey },
      toolCallId: `complete-${slug}`,
      ...(testCase.cleanupCompleted === undefined ? {} : { cleanupCompleted: testCase.cleanupCompleted }),
    });

    expect(result.status).toBe(testCase.status);
    expect(result.message).toContain(testCase.message);
    if ("pendingAfter" in testCase) {
      expect(result.pendingAfter).toBe(testCase.pendingAfter);
    }
    if (testCase.cleanupCompleted !== undefined) {
      expect(result.cleanupCompleted).toBe(testCase.cleanupCompleted);
    }
  });

  it("does not clear probation after an incomplete initial cleanup settles", async () => {
    const db = createDb();
    const slug = "markerless-upgraded-memory";
    seedSpaces(db, [slug]);
    recordEngramSuspiciousFailure({ reason: "Previous failure", now: BASE_TIME - 2 }, db);
    clearEngramCircuitCooldown(BASE_TIME - 1, db);
    const settlement = deferred<{ status: "ok" | "error" | "timeout"; error?: string }>();
    const adapter = createAdapter(() => ({
      hasWork: false,
      inboxFiles: 0,
      pendingKeys: [],
      hasZoneWork: false,
    }));
    adapter.waitForRun = vi.fn(() => settlement.promise);
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    const { run } = startStoredRun({
      coordinator,
      db,
      slug,
      snapshot: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY, "inbox:a.md"],
    });
    if (!run.sessionKey || !run.agentRunId) {
      throw new Error("test run was not launched");
    }
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(queueId: string, sessionKey: string, agentRunId: string, runtime: EngramRuntimeAdapter): void;
    };
    internal.started = true;
    internal.watchRun(run.id, run.sessionKey, run.agentRunId, adapter);

    const result = await coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: run.sessionKey },
      toolCallId: "complete-initial-cleanup-partial",
      cleanupCompleted: false,
    });

    expect(result).toMatchObject({
      status: "partial",
      pendingAfter: 1,
      cleanupCompleted: false,
    });
    await expect(
      coordinator.settlePersistedSleepCompletion({
        agentId: "engram",
        sessionKey: run.sessionKey,
        toolCallId: "complete-initial-cleanup-partial",
      }),
    ).resolves.toBe(true);

    settlement.resolve({ status: "ok" });
    await flushMicrotasks();

    expect(getEngramRun(run.id, db)).toMatchObject({
      status: "partial",
      pendingAfter: 1,
      // The run row itemises what is left rather than carrying the raw pending
      // snapshot: the unfinished cleanup marker shows up as a still-pending
      // cleanup with every admitted inbox item cleared.
      cleanupPendingAfter: true,
      inboxItemsRemaining: [],
      cleanupCompleted: false,
    });
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      // Clearing the cooldown is a guarded resume: it zeroes the failure count
      // and arms probation. The probation marker surviving this settlement is
      // what proves an incomplete cleanup did not count as a clean run.
      consecutiveFailures: 0,
      probationAfterAt: BASE_TIME - 1,
    });
    internal.started = false;
  });

  it("defers an accepted suspicious-completion fault until settlement, then parks only that Space", async () => {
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
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
      abortAllEngramSessions: abortAll,
    });
    const first = startStoredRun({ coordinator, db, slug: "legal-memory" }).run;
    const sibling = startStoredRun({ coordinator, db, slug: "travel-memory" }).run;
    if (!first.sessionKey || !first.agentRunId) {
      throw new Error("test run was not launched");
    }
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(queueId: string, sessionKey: string, agentRunId: string, runtime: EngramRuntimeAdapter): void;
    };
    internal.started = true;
    internal.watchRun(first.id, first.sessionKey, first.agentRunId, adapter);

    const firstAttempt = await coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: first.sessionKey },
      toolCallId: "complete-retry-once",
    });
    expect(firstAttempt.status).toBe("retry");

    const result = await coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: first.sessionKey },
      toolCallId: "complete-fault",
    });

    expect(result.status).toBe("faulted");
    expect(abortAll).not.toHaveBeenCalled();
    expect(getEngramRun(first.id, db)?.status).toBe("running");
    expect(getEngramRun(sibling.id, db)?.status).toBe("running");
    expect(countActiveEngrams(db)).toBe(2);
    await expect(
      coordinator.settlePersistedSleepCompletion({
        agentId: "engram",
        sessionKey: first.sessionKey,
        toolCallId: "complete-fault",
      }),
    ).resolves.toBe(true);

    settlement.resolve({ status: "ok" });
    await flushMicrotasks();

    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(abortAll).toHaveBeenCalledWith(
      "Engram reported completion without a verified reduction in pending work.",
      new Set([first.sessionKey]),
    );
    expect(getEngramRun(first.id, db)?.status).toBe("failed");
    expect(getEngramRun(sibling.id, db)?.status).toBe("running");
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      enabled: true,
      consecutiveFailures: 0,
      cooldownUntil: null,
    });
    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      sleepEnabled: true,
      faultReason: "Engram reported completion without a verified reduction in pending work.",
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
    });
    expect(getEngramMemorySettings("travel-memory", db)).toMatchObject({
      sleepEnabled: true,
      faultReason: null,
      cooldownUntil: null,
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
    if (!first.sessionKey || !first.agentRunId) {
      throw new Error("test run was not launched");
    }
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(queueId: string, sessionKey: string, agentRunId: string, runtime: EngramRuntimeAdapter): void;
    };
    internal.started = true;
    internal.watchRun(first.id, first.sessionKey, first.agentRunId, adapter);
    const caller = { agentId: "engram", sessionKey: first.sessionKey };

    await expect(
      coordinator.completeSleep({
        caller,
        toolCallId: "complete-global",
        error: "The memory contract is unsafe.",
      }),
    ).resolves.toMatchObject({ status: "faulted" });
    expect(getEngramRun(first.id, db)?.status).toBe("running");
    expect(getEngramRun(sibling.id, db)?.status).toBe("running");

    await expect(
      coordinator.settlePersistedSleepCompletion({
        ...caller,
        toolCallId: "complete-global",
      }),
    ).resolves.toBe(true);

    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramRun(first.id, db)?.status).toBe("failed");
    expect(getEngramRun(sibling.id, db)?.status).toBe("cancelled");
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
      lastFailureReason: "The memory contract is unsafe.",
    });

    await expect(
      coordinator.settlePersistedSleepCompletion({
        ...caller,
        toolCallId: "complete-global",
      }),
    ).resolves.toBe(false);
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(1);

    settlement.resolve({ status: "ok" });
    await flushMicrotasks();
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(1);
    internal.started = false;
  });

  it("isolates one permanent Memory Space fault while a sibling continues", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const abortAll = vi.fn();
    const notifyOperator = vi.fn();
    const adapter = createAdapter((slug) => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: [`inbox:${slug}.md`],
      hasZoneWork: false,
    }));
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
      abortAllEngramSessions: abortAll,
      notifyOperator,
    });
    const first = startStoredRun({ coordinator, db, slug: "legal-memory" }).run;
    enqueueEngram(
      {
        slug: "travel-memory",
        triggerKind: "automatic",
        reason: "files",
        priority: 1,
      },
      db,
    );
    if (!first.sessionKey || !first.agentRunId) {
      throw new Error("test run was not launched");
    }
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      hasAcceptedGlobalFaultIntent(): boolean;
      resolveDispatchState(): Promise<{ pause: { paused: boolean }; maxConcurrent: number }>;
    };
    internal.started = true;
    const caller = { agentId: "engram", sessionKey: first.sessionKey };

    await expect(
      coordinator.completeSleep({
        caller,
        toolCallId: "complete-local",
        failure: LOCAL_PERMANENT_FAILURE,
      }),
    ).resolves.toMatchObject({
      status: "faulted",
      failure: LOCAL_PERMANENT_FAILURE,
    });
    const sameSlug = enqueueEngram(
      {
        slug: "legal-memory",
        triggerKind: "automatic",
        reason: "files",
        priority: 1,
      },
      db,
    );
    expect(sameSlug).toMatchObject({ id: first.id, status: "running" });
    expect(listEngramQueue({}, db).items.filter((item) => item.slug === "legal-memory")).toHaveLength(1);
    expect(internal.hasAcceptedGlobalFaultIntent()).toBe(false);
    await expect(internal.resolveDispatchState()).resolves.toMatchObject({
      pause: { paused: false },
      maxConcurrent: 2,
    });
    const siblingClaim = claimNextEngram(2, coordinator.ownerId, 5 * 60_000, BASE_TIME, db);
    if (!siblingClaim) {
      throw new Error("sibling was not dispatchable");
    }
    prepareEngramLaunch(
      {
        queueId: siblingClaim.id,
        sessionKey: `agent:engram:sleep:travel-memory:${siblingClaim.id}`,
        pendingSnapshot: ["inbox:travel-memory.md"],
        targetBinding: targetBinding("travel-memory"),
        leaseOwner: coordinator.ownerId,
        leaseExpiresAt: BASE_TIME + 5 * 60_000,
      },
      db,
    );
    markEngramRunning(
      {
        queueId: siblingClaim.id,
        runId: siblingClaim.id,
        agentRunId: `agent-run:${siblingClaim.id}`,
        leaseOwner: coordinator.ownerId,
      },
      db,
    );

    await expect(
      coordinator.settlePersistedSleepCompletion({
        ...caller,
        toolCallId: "complete-local",
      }),
    ).resolves.toBe(true);
    expect(getEngramRun(first.id, db)).toMatchObject({
      status: "faulted",
      failureScope: "memory_space",
      failurePermanence: "permanent",
      failureCategory: "contract",
      failureCode: "memory_contract_invalid",
    });
    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      sleepEnabled: false,
      faultCategory: "contract",
      faultCode: "memory_contract_invalid",
    });
    expect(listEngramQueue({}, db).items).toEqual([
      expect.objectContaining({ slug: "travel-memory", status: "running" }),
    ]);
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
    });
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(abortAll).toHaveBeenCalledWith(LOCAL_PERMANENT_FAILURE.reason, new Set([first.sessionKey]));
    expect(notifyOperator).toHaveBeenCalledWith({
      kind: "memory_fault",
      slug: "legal-memory",
      faultAt: BASE_TIME,
      ...LOCAL_PERMANENT_FAILURE,
    });

    await expect(
      coordinator.settlePersistedSleepCompletion({
        ...caller,
        toolCallId: "complete-local",
      }),
    ).resolves.toBe(false);
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(notifyOperator).toHaveBeenCalledTimes(1);
    internal.started = false;
  });

  it("takes the global safety path when a target rebinds before local fault isolation", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const original = targetBinding("legal-memory");
    const moved: EngramTargetBinding = {
      ...original,
      bindingVersion: original.bindingVersion + 1,
      rootFingerprint: "root:legal-memory:replacement",
    };
    const adapter = createAdapter((slug) => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: [`inbox:${slug}.md`],
      hasZoneWork: false,
    }));
    adapter.resolveTargetBinding = vi.fn((slug) => (slug === "legal-memory" ? moved : targetBinding(slug)));
    const abortAll = vi.fn();
    const notifyOperator = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
      notifyOperator,
    });
    const first = startStoredRun({ coordinator, db, slug: "legal-memory" }).run;
    const sibling = startStoredRun({ coordinator, db, slug: "travel-memory" }).run;
    const caller = { agentId: "engram", sessionKey: first.sessionKey };

    await expect(
      coordinator.completeSleep({
        caller,
        toolCallId: "complete-rebound-local-fault",
        failure: LOCAL_PERMANENT_FAILURE,
      }),
    ).resolves.toMatchObject({ status: "faulted" });
    await expect(
      coordinator.settlePersistedSleepCompletion({
        ...caller,
        toolCallId: "complete-rebound-local-fault",
      }),
    ).resolves.toBe(true);

    expect(getEngramRun(first.id, db)).toMatchObject({
      status: "failed",
      failureScope: null,
      failurePermanence: null,
    });
    expect(getEngramRun(sibling.id, db)?.status).toBe("cancelled");
    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      sleepEnabled: true,
      faultScope: null,
      faultPermanence: null,
    });
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
    });
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(abortAll).toHaveBeenCalledWith(
      "Engram target binding changed before a permanent Memory Space fault could be isolated.",
    );
    expect(notifyOperator).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "global_fault",
        slug: "legal-memory",
        failure: LOCAL_PERMANENT_FAILURE,
      }),
    );
  });

  // A transient or unknown fault confined to one Space parks that Space
  // instead (#775); the "parks only the Space ..." cases pin that side.
  it("keeps every system, invalid or incomplete classification on the global safety path", async () => {
    const cases: Array<{
      name: string;
      failure?: unknown;
      error?: string;
      preservesClassification?: boolean;
    }> = [
      {
        name: "transient system fault",
        failure: { ...LOCAL_PERMANENT_FAILURE, scope: "system", permanence: "transient" },
        preservesClassification: true,
      },
      {
        name: "unknown system fault",
        failure: { ...LOCAL_PERMANENT_FAILURE, scope: "system", permanence: "unknown" },
        preservesClassification: true,
      },
      {
        name: "permanent system fault",
        failure: { ...LOCAL_PERMANENT_FAILURE, scope: "system" },
        preservesClassification: true,
      },
      {
        name: "invalid classification",
        failure: { ...LOCAL_PERMANENT_FAILURE, code: "" },
      },
      {
        name: "missing classification",
        error: "The run is blocked but could not classify the fault.",
      },
      {
        name: "conflicting legacy and structured inputs",
        failure: LOCAL_PERMANENT_FAILURE,
        error: "A conflicting legacy error was also supplied.",
      },
    ];

    for (const [caseIndex, testCase] of cases.entries()) {
      const db = createDb();
      seedSpaces(db, ["first-memory", "sibling-memory"]);
      const abortAll = vi.fn();
      const notifyOperator = vi.fn();
      const coordinator = new EngramCoordinator({
        db,
        getRuntimeAdapter: () =>
          createAdapter(() => ({
            hasWork: true,
            inboxFiles: 1,
            pendingKeys: ["inbox:item.md"],
            hasZoneWork: false,
          })),
        abortAllEngramSessions: abortAll,
        notifyOperator,
      });
      const first = startStoredRun({ coordinator, db, slug: "first-memory" }).run;
      const sibling = startStoredRun({ coordinator, db, slug: "sibling-memory" }).run;
      const caller = { agentId: "engram", sessionKey: first.sessionKey };
      const toolCallId = `complete-global-${caseIndex}`;

      await expect(
        coordinator.completeSleep({
          caller,
          toolCallId,
          ...(testCase.failure !== undefined ? { failure: testCase.failure } : {}),
          ...(testCase.error ? { error: testCase.error } : {}),
        }),
        testCase.name,
      ).resolves.toMatchObject({ status: "faulted" });
      await expect(coordinator.settlePersistedSleepCompletion({ ...caller, toolCallId }), testCase.name).resolves.toBe(
        true,
      );

      expect(getEngramRun(first.id, db)?.status, testCase.name).toBe("failed");
      expect(getEngramRun(sibling.id, db)?.status, testCase.name).toBe("cancelled");
      expect(getEngramCoordinatorSettings(db), testCase.name).toMatchObject({
        consecutiveFailures: 1,
        cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
      });
      expect(getEngramMemorySettings("first-memory", db)?.sleepEnabled, testCase.name).toBe(true);
      expect(getEngramMemorySettings("sibling-memory", db)?.sleepEnabled, testCase.name).toBe(true);
      expect(abortAll, testCase.name).toHaveBeenCalledTimes(1);
      const globalNotice = notifyOperator.mock.calls.find(([notice]) => notice.kind === "global_fault")?.[0];
      expect(globalNotice, testCase.name).toBeDefined();
      if (testCase.preservesClassification) {
        expect(globalNotice, testCase.name).toMatchObject({ failure: testCase.failure });
      } else {
        expect(globalNotice, testCase.name).not.toHaveProperty("failure");
      }
    }
  });

  it("settles only the exact persisted completion result when parallel results arrive out of order", async () => {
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
    const caller = { agentId: "engram", sessionKey: run.sessionKey };
    const lease = coordinator.beginOperation(caller);

    const accepted = coordinator.completeSleep({
      caller,
      toolCallId: "complete-a",
      failure: LOCAL_PERMANENT_FAILURE,
    });
    await flushMicrotasks();

    await expect(
      coordinator.completeSleep({
        caller,
        toolCallId: "complete-b",
        failure: LOCAL_PERMANENT_FAILURE,
      }),
    ).resolves.toMatchObject({ status: "rejected" });
    await expect(coordinator.settlePersistedSleepCompletion({ ...caller, toolCallId: "complete-b" })).resolves.toBe(
      false,
    );
    await expect(coordinator.settlePersistedSleepCompletion(caller)).resolves.toBe(false);
    expect(getEngramRun(run.id, db)?.status).toBe("running");

    coordinator.endOperation(lease.id);
    await expect(accepted).resolves.toMatchObject({ status: "faulted" });
    await expect(coordinator.settlePersistedSleepCompletion(caller)).resolves.toBe(false);
    await expect(coordinator.settlePersistedSleepCompletion({ ...caller, toolCallId: "complete-b" })).resolves.toBe(
      false,
    );
    expect(getEngramRun(run.id, db)?.status).toBe("running");
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);

    await expect(coordinator.settlePersistedSleepCompletion({ ...caller, toolCallId: "complete-a" })).resolves.toBe(
      true,
    );
    expect(getEngramRun(run.id, db)?.status).toBe("faulted");
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);
  });

  it("escalates globally when a locally faulted session cannot be terminated", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const abortAll = vi.fn(async (_reason: string, sessionKeys?: ReadonlySet<string>) => {
      if (sessionKeys) {
        throw new Error("target abort failed");
      }
    });
    const notifyOperator = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () =>
        createAdapter(() => ({
          hasWork: true,
          inboxFiles: 1,
          pendingKeys: ["inbox:item.md"],
          hasZoneWork: false,
        })),
      abortAllEngramSessions: abortAll,
      notifyOperator,
    });
    const first = startStoredRun({ coordinator, db, slug: "legal-memory" }).run;
    const sibling = startStoredRun({ coordinator, db, slug: "travel-memory" }).run;
    const caller = { agentId: "engram", sessionKey: first.sessionKey };

    await expect(
      coordinator.completeSleep({
        caller,
        toolCallId: "complete-local",
        failure: LOCAL_PERMANENT_FAILURE,
      }),
    ).resolves.toMatchObject({ status: "faulted" });
    await expect(
      coordinator.settlePersistedSleepCompletion({
        ...caller,
        toolCallId: "complete-local",
      }),
    ).resolves.toBe(true);

    expect(getEngramRun(first.id, db)?.status).toBe("faulted");
    expect(getEngramRun(sibling.id, db)?.status).toBe("failed");
    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      sleepEnabled: false,
      faultScope: "memory_space",
      faultPermanence: "permanent",
    });
    expect(getEngramRun(sibling.id, db)).toMatchObject({
      status: "failed",
      failureScope: null,
      failurePermanence: null,
    });
    expect(getEngramMemorySettings("travel-memory", db)).toMatchObject({
      sleepEnabled: true,
      faultScope: null,
      faultPermanence: null,
    });
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
    });
    expect(abortAll).toHaveBeenNthCalledWith(1, LOCAL_PERMANENT_FAILURE.reason, new Set([first.sessionKey]));
    expect(abortAll).toHaveBeenNthCalledWith(
      2,
      "Engram could not confirm termination of a locally faulted session: target abort failed",
    );
    expect(notifyOperator).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "global_fault",
        slug: "legal-memory",
        failure: LOCAL_PERMANENT_FAILURE,
      }),
    );
  });

  it("escalates globally when a permanent local fault cannot be persisted", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const abortAll = vi.fn();
    const notifyOperator = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () =>
        createAdapter(() => ({
          hasWork: true,
          inboxFiles: 1,
          pendingKeys: ["inbox:item.md"],
          hasZoneWork: false,
        })),
      abortAllEngramSessions: abortAll,
      notifyOperator,
    });
    const first = startStoredRun({ coordinator, db, slug: "legal-memory" }).run;
    const sibling = startStoredRun({ coordinator, db, slug: "travel-memory" }).run;
    db.exec(`
      CREATE TRIGGER fail_local_fault_persistence
      BEFORE UPDATE OF status ON engram_runs
      WHEN NEW.status = 'faulted'
      BEGIN
        SELECT RAISE(ABORT, 'forced local persistence failure');
      END;
    `);
    const caller = { agentId: "engram", sessionKey: first.sessionKey };

    await expect(
      coordinator.completeSleep({
        caller,
        toolCallId: "complete-local",
        failure: LOCAL_PERMANENT_FAILURE,
      }),
    ).resolves.toMatchObject({ status: "faulted" });
    await expect(
      coordinator.settlePersistedSleepCompletion({
        ...caller,
        toolCallId: "complete-local",
      }),
    ).resolves.toBe(true);

    expect(getEngramRun(first.id, db)?.status).toBe("failed");
    expect(getEngramRun(sibling.id, db)?.status).toBe("cancelled");
    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      sleepEnabled: true,
      faultScope: null,
      faultPermanence: null,
    });
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
    });
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(abortAll).toHaveBeenCalledWith(
      expect.stringContaining("could not safely isolate a permanent Memory Space fault"),
    );
    expect(notifyOperator).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "global_fault",
        slug: "legal-memory",
        failure: LOCAL_PERMANENT_FAILURE,
      }),
    );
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
    if (!active.sessionKey || !active.agentRunId) {
      throw new Error("test run was not launched");
    }
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(queueId: string, sessionKey: string, agentRunId: string, runtime: EngramRuntimeAdapter): void;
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

    // The run's admitted keys are asked for by name, so entries arriving past the
    // report limit cannot take their place and read as progress (#13).
    expect(inspectPending).toHaveBeenCalledWith("legal-memory", targetBinding("legal-memory"), {
      admittedPendingKeys: ["inbox:legal-memory.md"],
    });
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

    await expect(coordinator.assertOperationActive(lease.id)).rejects.toThrow("engram_operation_lease_revoked");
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
    if (!run.sessionKey || !run.agentRunId) {
      throw new Error("test run was not launched");
    }
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(queueId: string, sessionKey: string, agentRunId: string, runtime: EngramRuntimeAdapter): void;
    };
    internal.started = true;
    internal.watchRun(run.id, run.sessionKey, run.agentRunId, adapter);
    current = moved;

    await expect(
      coordinator.completeSleep({
        caller: { agentId: "engram", sessionKey: run.sessionKey },
        toolCallId: "complete-moved-target",
      }),
    ).resolves.toMatchObject({
      status: "faulted",
      message: expect.stringContaining("engram_target_binding_changed"),
    });
    expect(inspectPending).toHaveBeenCalledWith("legal-memory", original, {
      admittedPendingKeys: ["inbox:legal-memory.md"],
    });
    expect(getEngramRun(run.id, db)?.status).toBe("running");
    await expect(
      coordinator.settlePersistedSleepCompletion({
        agentId: "engram",
        sessionKey: run.sessionKey,
        toolCallId: "complete-moved-target",
      }),
    ).resolves.toBe(true);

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
    if (!run.sessionKey || !run.agentRunId) {
      throw new Error("test run was not launched");
    }
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(queueId: string, sessionKey: string, agentRunId: string, runtime: EngramRuntimeAdapter): void;
    };
    internal.started = true;
    internal.watchRun(run.id, run.sessionKey, run.agentRunId, adapter);

    const caller = { agentId: "engram", sessionKey: run.sessionKey };
    await expect(
      coordinator.completeSleep({ caller, toolCallId: "complete-before-target-move" }),
    ).resolves.toMatchObject({ status: "completed" });
    await expect(
      coordinator.settlePersistedSleepCompletion({
        ...caller,
        toolCallId: "complete-before-target-move",
      }),
    ).resolves.toBe(true);
    current = moved;
    settlement.resolve({ status: "ok" });
    await flushMicrotasks();

    expect(getEngramRun(run.id, db)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("changed before the completed run settled"),
    });
    internal.started = false;
  });

  it("isolates a permanent target fault raised while verifying a completion", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    let failPending = false;
    const settlement = deferred<{ status: "ok" | "error" | "timeout"; error?: string }>();
    const adapter = createAdapter(() => {
      if (failPending) {
        throw Object.assign(new Error(LOCAL_PERMANENT_FAILURE.reason), {
          engramFailure: LOCAL_PERMANENT_FAILURE,
        });
      }
      return { hasWork: false, inboxFiles: 0, pendingKeys: [], hasZoneWork: false };
    });
    adapter.waitForRun = vi.fn(() => settlement.promise);
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    if (!run.sessionKey || !run.agentRunId) {
      throw new Error("test run was not launched");
    }
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(queueId: string, sessionKey: string, agentRunId: string, runtime: EngramRuntimeAdapter): void;
    };
    internal.started = true;
    internal.watchRun(run.id, run.sessionKey, run.agentRunId, adapter);

    const caller = { agentId: "engram", sessionKey: run.sessionKey };
    failPending = true;
    await coordinator.completeSleep({ caller, toolCallId: "complete-with-vanished-root" });
    await coordinator.settlePersistedSleepCompletion({
      ...caller,
      toolCallId: "complete-with-vanished-root",
    });
    settlement.resolve({ status: "ok" });
    await flushMicrotasks();
    internal.started = false;

    // The classification survives the completion path, so the broken Space is
    // disabled on its own and the coordinator does not take a global cooldown.
    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      sleepEnabled: false,
      faultScope: "memory_space",
      faultPermanence: "permanent",
      faultCode: LOCAL_PERMANENT_FAILURE.code,
    });
    expect(getEngramMemorySettings("travel-memory", db)?.sleepEnabled).toBe(true);
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
      circuitDisabledAt: null,
    });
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
    if (!run.sessionKey || !run.agentRunId) {
      throw new Error("test run was not launched");
    }
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(queueId: string, sessionKey: string, agentRunId: string, runtime: EngramRuntimeAdapter): void;
    };
    internal.started = true;
    internal.watchRun(run.id, run.sessionKey, run.agentRunId, adapter);

    const caller = { agentId: "engram", sessionKey: run.sessionKey };
    await expect(
      coordinator.completeSleep({ caller, toolCallId: "complete-before-command-error" }),
    ).resolves.toMatchObject({ status: "completed" });
    await expect(
      coordinator.settlePersistedSleepCompletion({
        ...caller,
        toolCallId: "complete-before-command-error",
      }),
    ).resolves.toBe(true);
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

  it("classifies a run that errored out as a transient system failure the cooldown reschedules (local-ai #6)", async () => {
    // A provider WebSocket error ended a sleep eighteen minutes and half an
    // inbox in. Unclassified, it read as an ambiguous unverified end and the
    // operator disabled sleep; classified, the notice says the written work is
    // kept, the rest waits in the inbox, and sleep resumes after the cooldown.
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
    const notifyOperator = vi.fn(async () => {});
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: vi.fn(),
      notifyOperator,
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    if (!run.sessionKey || !run.agentRunId) {
      throw new Error("test run was not launched");
    }
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(queueId: string, sessionKey: string, agentRunId: string, runtime: EngramRuntimeAdapter): void;
    };
    internal.started = true;
    internal.watchRun(run.id, run.sessionKey, run.agentRunId, adapter);

    // What the wait answers is neutral for a model failure: the notice still says why.
    keepRunFailureReason(run.agentRunId, { status: "error", error: "WebSocket error on Work", ownerFailure: true });
    settlement.resolve({ status: "error", error: CONTACT_FAILURE_TEXT });
    await flushMicrotasks();

    expect(getEngramRun(run.id, db)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("WebSocket error"),
      failureScope: "system",
      failurePermanence: "transient",
      failureCategory: "runtime",
      failureCode: "run_errored",
    });
    expect(getEngramCoordinatorSettings(db)).toMatchObject({ consecutiveFailures: 1 });
    expect(getEngramCoordinatorSettings(db).cooldownUntil).toBeGreaterThan(BASE_TIME);
    expect(notifyOperator).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "global_fault",
        slug: "legal-memory",
        reason: expect.stringContaining("WebSocket error on Work"),
        failure: expect.objectContaining({
          code: "run_errored",
          remediation: expect.stringContaining("stay in the inbox for the next run"),
        }),
      }),
    );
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

  it("injects a check after ten minutes and faults an unanswered check once the run falls silent", async () => {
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
      [],
      // The session's last write is the checkpoint at ten minutes and nothing
      // after it. An unanswered check alone no longer faults a run
      // (old tracker #627); fifteen minutes of silence does.
      vi.fn(async () => BASE_TIME + 10 * 60_000),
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
    ).resolves.toMatchObject({
      status: "not_due",
      nextHealthCheckAt: BASE_TIME + 10 * 60_000,
    });

    vi.setSystemTime(BASE_TIME + 10 * 60_000);
    await (coordinator as unknown as { superviseHealth(now: number): Promise<void> }).superviseHealth(Date.now());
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
    ).resolves.toMatchObject({
      status: "not_due",
      nextHealthCheckAt: BASE_TIME + 20 * 60_000,
    });

    vi.setSystemTime(BASE_TIME + 20 * 60_000);
    await (coordinator as unknown as { superviseHealth(now: number): Promise<void> }).superviseHealth(Date.now());
    expect(injectHealthCheck).toHaveBeenCalledTimes(2);

    // Unanswered at 25 minutes but only fifteen minutes silent: left alone.
    vi.setSystemTime(BASE_TIME + 25 * 60_000);
    await (coordinator as unknown as { superviseHealth(now: number): Promise<void> }).superviseHealth(Date.now());
    expect(abortAll).not.toHaveBeenCalled();
    expect(getEngramRun(run.id, db)?.status).toBe("running");

    // Thirty minutes silent at the 40-minute deadline: faulted.
    for (const minute of [30, 35, 40]) {
      vi.setSystemTime(BASE_TIME + minute * 60_000);
      await (coordinator as unknown as { superviseHealth(now: number): Promise<void> }).superviseHealth(Date.now());
    }
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramRun(run.id, db)?.status).toBe("timed_out");
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(1);
  });

  /**
   * The watchdog rebuilt on activity (old tracker #627). These drive
   * `superviseHealth` on the coordinator's REAL five-second tick rather than
   * hand-stepped minutes: the first fix counted ticks, its "three extensions"
   * lasted twenty seconds on mai, and a hand-stepped test passed it anyway.
   */
  const TICK_MS = 5_000;
  async function tickUntil(coordinator: EngramCoordinator, from: number, until: number) {
    for (let at = from; at <= until; at += TICK_MS) {
      vi.setSystemTime(at);
      await (coordinator as unknown as { superviseHealth(now: number): Promise<void> }).superviseHealth(Date.now());
    }
  }
  const deadlineOf = (db: DatabaseSync, id: string) =>
    (
      db.prepare("SELECT health_check_deadline AS d FROM engram_queue WHERE id = ?").get(id) as
        | { d: number | null }
        | undefined
    )?.d;

  it("keeps an active run alive on a real five-second tick when its health check goes unanswered", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const injectHealthCheck = vi.fn().mockResolvedValue({ inputId: "health:1" });
    // The session keeps writing: activity is always thirty seconds ago.
    const sessionActivityAt = vi.fn(async () => Date.now() - 30_000);
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:legal-memory.md"],
        hasZoneWork: false,
      }),
      injectHealthCheck,
      [],
      sessionActivityAt,
    );
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });

    // Twenty minutes past the first check, 240 ticks, no checkpoint ever.
    await tickUntil(coordinator, BASE_TIME + 10 * 60_000, BASE_TIME + 30 * 60_000);

    expect(abortAll).not.toHaveBeenCalled();
    expect(getEngramRun(run.id, db)?.status).toBe("running");
    // Extended at 15, 20, 25 and 30 minutes: by the clock, not by the tick.
    // 240 ticks, four extensions.
    const keys = injectHealthCheck.mock.calls.map((call) => call[0].idempotencyKey);
    expect(keys).toHaveLength(5);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toBe(`engram-health:${run.id}:${BASE_TIME + 10 * 60_000}`);
    expect(deadlineOf(db, run.id)).toBe(BASE_TIME + 35 * 60_000);
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);
  });

  it("faults a run that has gone silent, by the clock, and says so", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const injectHealthCheck = vi.fn().mockResolvedValue({ inputId: "health:1" });
    // Last transcript write at twelve minutes, then nothing, ever.
    const lastWrite = BASE_TIME + 12 * 60_000;
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:legal-memory.md"],
        hasZoneWork: false,
      }),
      injectHealthCheck,
      [],
      vi.fn(async () => lastWrite),
    );
    const notices: unknown[] = [];
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: vi.fn(),
      notifyOperator: (notice) => {
        notices.push(notice);
      },
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });

    // Idle 3, 8, 13, 18, 23 and 28 minutes at the 15- to 40-minute deadlines:
    // alive. A full-length 128k generation is ~20 minutes of silence and must
    // never be faulted.
    await tickUntil(coordinator, BASE_TIME + 10 * 60_000, BASE_TIME + 40 * 60_000);
    expect(getEngramRun(run.id, db)?.status).toBe("running");

    // Idle 33 minutes at the 45-minute deadline: dead.
    await tickUntil(coordinator, BASE_TIME + 40 * 60_000 + TICK_MS, BASE_TIME + 45 * 60_000);
    const failed = getEngramRun(run.id, db);
    expect(failed?.status).toBe("timed_out");
    expect(failed?.finishedAt).toBe(BASE_TIME + 45 * 60_000);
    expect(failed?.error).toContain("written nothing for 33 minutes");
    expect(failed?.error).not.toContain("undelivered");
    expect(failed?.failureScope).toBe("system");
    expect(failed?.failurePermanence).toBe("transient");
    expect(failed?.failureCode).toBe("run_silent");
    expect(notices.at(-1)).toMatchObject({
      kind: "global_fault",
      failure: { scope: "system", permanence: "transient", code: "run_silent" },
    });
  });

  it("falls back to the run's own stamps when the session has no record", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:legal-memory.md"],
        hasZoneWork: false,
      }),
      vi.fn().mockResolvedValue({ inputId: "health:1" }),
      [],
      vi.fn(async () => null),
    );
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: vi.fn(),
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });

    // Started at BASE_TIME, never checkpointed, no session row: by its own
    // stamps it has been silent for thirty minutes at the 30-minute deadline,
    // so a missing record cannot keep a dead run alive.
    await tickUntil(coordinator, BASE_TIME + 10 * 60_000, BASE_TIME + 25 * 60_000);
    expect(getEngramRun(run.id, db)?.status).toBe("running");
    await tickUntil(coordinator, BASE_TIME + 25 * 60_000 + TICK_MS, BASE_TIME + 30 * 60_000);
    expect(getEngramRun(run.id, db)?.status).toBe("timed_out");
    expect(getEngramRun(run.id, db)?.failureCode).toBe("run_silent");
  });

  it("fails closed when an active run has no valid health-check state", async () => {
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
    db.prepare("UPDATE engram_queue SET next_health_check_at = NULL, health_check_deadline = NULL WHERE id = ?").run(
      run.id,
    );

    await expect(
      coordinator.checkpointSleep({ caller: { agentId: "engram", sessionKey: run.sessionKey } }),
    ).rejects.toThrow("engram_checkpoint_claim_lost");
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
    const supervision = (coordinator as unknown as { superviseHealth(now: number): Promise<void> }).superviseHealth(
      Date.now(),
    );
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
        if (!runtimeAvailable) {
          throw new Error("runtime adapter unavailable");
        }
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

    // The failed durable episode and the process-local fallback each make a
    // bounded abort attempt before the coordinator remains paused.
    expect(abortAll).toHaveBeenCalledTimes(2);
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
    const listMemorySpaces = vi.fn(() => scan.promise);
    adapter.listMemorySpaces = listMemorySpaces;
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: vi.fn(),
    });
    startStoredRun({ coordinator, db, slug: "legal-memory" });

    const internal = coordinator as unknown as {
      started: boolean;
      kickHealth(): void;
      runScheduledScan(context: { requested: boolean }): Promise<void>;
    };
    internal.started = true;
    const blockedScan = internal.runScheduledScan({ requested: false });
    await flushMicrotasks();
    expect(listMemorySpaces).toHaveBeenCalledTimes(1);
    vi.setSystemTime(BASE_TIME + 10 * 60_000);
    internal.kickHealth();
    await flushMicrotasks();

    expect(injectHealthCheck).toHaveBeenCalledTimes(1);
    internal.started = false;
    scan.resolve([]);
    await flushMicrotasks();
    await blockedScan;
  });

  it("queues the required initial cleanup when an upgraded space has no raw work", async () => {
    const db = createDb();
    const slug = "upgraded-memory";
    seedSpaces(db, [slug]);
    db.prepare("UPDATE engram_memory_settings SET initial_cleanup_pending = 1 WHERE slug = ?").run(slug);
    const adapter = createAdapter(
      () => ({
        hasWork: false,
        inboxFiles: 0,
        pendingKeys: [],
        hasZoneWork: false,
      }),
      undefined,
      [slug],
    );
    adapter.maintainBaseline = vi.fn(async () => baselineResult(slug));
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    const internal = coordinator as unknown as { scanAndQueue(now: number): Promise<void> };

    await internal.scanAndQueue(BASE_TIME);

    expect(listEngramQueue({}, db).items).toEqual([expect.objectContaining({ slug, status: "queued" })]);
  });

  it("maintains the structural baseline before pending inspection without waking an empty space", async () => {
    const db = createDb();
    const slug = "empty-memory";
    seedSpaces(db, [slug]);
    const order: string[] = [];
    const adapter = createAdapter(
      vi.fn(() => {
        order.push("pending");
        return {
          hasWork: false,
          inboxFiles: 0,
          pendingKeys: [],
          hasZoneWork: false,
        };
      }),
      undefined,
      [slug],
    );
    adapter.maintainBaseline = vi.fn(async () => {
      order.push("baseline");
      return baselineResult(slug, "repaired");
    });
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    const internal = coordinator as unknown as { scanAndQueue(now: number): Promise<void> };

    await internal.scanAndQueue(BASE_TIME);
    await internal.scanAndQueue(BASE_TIME + 60_000);

    expect(order).toEqual(["baseline", "pending", "pending"]);
    expect(adapter.maintainBaseline).toHaveBeenCalledTimes(1);
    expect(listEngramQueue({}, db).total).toBe(0);
    expect(getEngramMemorySettings(slug, db)).toMatchObject({
      baselineMaintenanceVersion: MEMORY_SPACE_BASELINE_VERSION,
      baselineStatus: "repaired",
      baselineRootFingerprint: `root:${slug}`,
    });
  });

  it("rechecks promptly when a rolling-upgrade provider does not yet support maintenance", async () => {
    const db = createDb();
    const slug = "rolling-upgrade-memory";
    seedSpaces(db, [slug]);
    const inspectPending = vi.fn(() => ({
      hasWork: false,
      inboxFiles: 0,
      pendingKeys: [],
      hasZoneWork: false,
    }));
    const adapter = createAdapter(inspectPending, undefined, [slug]);
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    const internal = coordinator as unknown as { scanAndQueue(now: number): Promise<void> };

    await internal.scanAndQueue(BASE_TIME);
    expect(getEngramMemorySettings(slug, db)).toMatchObject({
      baselineStatus: "unsupported",
      baselineNextCheckAt: BASE_TIME + 60_000,
    });
    expect(inspectPending).not.toHaveBeenCalled();

    adapter.maintainBaseline = vi.fn(async () => baselineResult(slug));
    await internal.scanAndQueue(BASE_TIME + 30_000);
    expect(adapter.maintainBaseline).not.toHaveBeenCalled();
    // Inside the recheck window the scan does not re-run maintenance, and an
    // "unsupported" Space stays deferred rather than being inspected. Without
    // that the Space would be scanned and queued here only for launchClaim's
    // forced check to cancel the work again, once per cycle.
    expect(inspectPending).not.toHaveBeenCalled();

    // Once the window elapses maintenance runs, the provider now supports it,
    // and only then is the Space inspected -- the first inspection of the run.
    await internal.scanAndQueue(BASE_TIME + 60_000);
    expect(adapter.maintainBaseline).toHaveBeenCalledTimes(1);
    expect(inspectPending).toHaveBeenCalledTimes(1);
    expect(getEngramMemorySettings(slug, db)).toMatchObject({
      baselineMaintenanceVersion: MEMORY_SPACE_BASELINE_VERSION,
      baselineStatus: "healthy",
    });
  });

  it("bounds baseline backfill work per inventory scan", async () => {
    const db = createDb();
    const slugs = ["baseline-batch-a", "baseline-batch-b", "baseline-batch-c", "baseline-batch-d", "baseline-batch-e"];
    seedSpaces(db, slugs);
    const inspectPending = vi.fn(() => ({
      hasWork: false,
      inboxFiles: 0,
      pendingKeys: [],
      hasZoneWork: false,
    }));
    const adapter = createAdapter(inspectPending, undefined, slugs);
    adapter.maintainBaseline = vi.fn(async (slug) => baselineResult(slug));
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    const internal = coordinator as unknown as { scanAndQueue(now: number): Promise<void> };

    await internal.scanAndQueue(BASE_TIME);
    expect(adapter.maintainBaseline).toHaveBeenCalledTimes(4);
    expect(inspectPending).toHaveBeenCalledTimes(4);

    await internal.scanAndQueue(BASE_TIME + 60_000);
    expect(adapter.maintainBaseline).toHaveBeenCalledTimes(5);
    expect(inspectPending).toHaveBeenCalledTimes(9);
  });

  it("tells the operator once when a baseline check finds something only a person can resolve (#900)", async () => {
    const db = createDb();
    const slug = "advisory-memory";
    seedSpaces(db, [slug]);
    const inspectPending = vi.fn(() => ({
      hasWork: false,
      inboxFiles: 0,
      pendingKeys: [],
      hasZoneWork: false,
    }));
    const adapter = createAdapter(inspectPending, undefined, [slug]);
    let finding: { code: string; reason: string } | null = {
      code: "memory_space_legacy_inbox_unadmitted",
      reason: "1 file(s) in an old inbox folder are not in its inbox.",
    };
    adapter.maintainBaseline = vi.fn(async () => ({
      ...baselineResult(slug),
      code: finding?.code ?? null,
      reason: finding?.reason ?? null,
    }));
    const notifyOperator = vi.fn();
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter, notifyOperator });
    const internal = coordinator as unknown as { scanAndQueue(now: number): Promise<void> };
    const recheck = () =>
      db.prepare("UPDATE engram_memory_settings SET baseline_next_check_at = NULL WHERE slug = ?").run(slug);

    await internal.scanAndQueue(BASE_TIME);
    // An advisory never stops the Space: it is still inspected for work.
    expect(inspectPending).toHaveBeenCalledTimes(1);
    expect(notifyOperator).toHaveBeenCalledTimes(1);
    expect(notifyOperator).toHaveBeenCalledWith({
      kind: "memory_advisory",
      slug,
      code: "memory_space_legacy_inbox_unadmitted",
      reason: "1 file(s) in an old inbox folder are not in its inbox.",
    });

    recheck();
    await internal.scanAndQueue(BASE_TIME + 60_000);
    expect(notifyOperator).toHaveBeenCalledTimes(1);

    finding = null;
    recheck();
    await internal.scanAndQueue(BASE_TIME + 120_000);
    expect(getEngramMemorySettings(slug, db)).toMatchObject({ baselineCode: null, baselineReason: null });
    expect(notifyOperator).toHaveBeenCalledTimes(1);

    finding = { code: "memory_space_legacy_inbox_unadmitted", reason: "1 new file." };
    recheck();
    await internal.scanAndQueue(BASE_TIME + 180_000);
    expect(notifyOperator).toHaveBeenCalledTimes(2);
  });

  it("maintains an operator-disabled Memory Space without inspecting or queuing it", async () => {
    const db = createDb();
    const slug = "disabled-memory";
    seedSpaces(db, [slug]);
    db.prepare("UPDATE engram_memory_settings SET sleep_enabled = 0 WHERE slug = ?").run(slug);
    const inspectPending = vi.fn();
    const adapter = createAdapter(inspectPending, undefined, [slug]);
    adapter.maintainBaseline = vi.fn(async () => baselineResult(slug));
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });

    await (coordinator as unknown as { scanAndQueue(now: number): Promise<void> }).scanAndQueue(BASE_TIME);

    expect(adapter.maintainBaseline).toHaveBeenCalledWith(slug, {
      id: `memory:${slug}`,
      bindingVersion: 1,
    });
    expect(inspectPending).not.toHaveBeenCalled();
    expect(listEngramQueue({}, db).total).toBe(0);
  });

  it("isolates a permanent baseline fault and continues with healthy siblings", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const inspectPending = vi.fn((slug: string) => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: [`inbox:${slug}.md`],
      hasZoneWork: false,
    }));
    const adapter = createAdapter(inspectPending, undefined, ["legal-memory", "travel-memory"]);
    const layoutFailure = {
      scope: "memory_space",
      permanence: "permanent",
      category: "layout",
      code: "memory_layout_ambiguous",
      reason: "More than one established inbox layout is present.",
      remediation: "Choose the active inbox layout, then re-enable Sleep.",
    } as const;
    adapter.maintainBaseline = vi.fn(async (slug) => {
      if (slug === "legal-memory") {
        throw Object.assign(new Error(layoutFailure.reason), { engramFailure: layoutFailure });
      }
      return baselineResult(slug);
    });
    const notifyOperator = vi.fn().mockResolvedValue(undefined);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      notifyOperator,
    });

    await (coordinator as unknown as { scanAndQueue(now: number): Promise<void> }).scanAndQueue(BASE_TIME);

    expect(inspectPending.mock.calls.map(([slug]) => slug)).toEqual(["travel-memory"]);
    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      sleepEnabled: false,
      faultCode: layoutFailure.code,
      baselineStatus: "failed",
    });
    expect(listEngramQueue({}, db).items).toEqual([
      expect.objectContaining({ slug: "travel-memory", status: "queued" }),
    ]);
    expect(notifyOperator).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "memory_fault", slug: "legal-memory" }),
    );
  });

  it("admits the required initial cleanup when raw work disappears before launch", async () => {
    const db = createDb();
    const slug = "launch-cleanup-memory";
    seedSpaces(db, [slug]);
    db.prepare("UPDATE engram_memory_settings SET initial_cleanup_pending = 1 WHERE slug = ?").run(slug);
    const adapter = createAdapter(() => ({
      hasWork: false,
      inboxFiles: 0,
      pendingKeys: [],
      hasZoneWork: false,
    }));
    adapter.maintainBaseline = vi.fn(async () => baselineResult(slug));
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    enqueueEngram({ slug, triggerKind: "automatic", reason: "zone", priority: 10 }, db);
    const claimed = claimNextEngram(1, coordinator.ownerId, 5 * 60_000, BASE_TIME, db);
    if (!claimed) {
      throw new Error("test claim failed");
    }
    const internal = coordinator as unknown as {
      started: boolean;
      launchClaim(item: typeof claimed): Promise<void>;
    };
    internal.started = true;

    await internal.launchClaim(claimed);

    expect(adapter.maintainBaseline).toHaveBeenCalledWith(slug, undefined);
    expect(adapter.launch).toHaveBeenCalledWith(
      expect.objectContaining({
        slug,
        pending: expect.objectContaining({
          hasWork: true,
          pendingKeys: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY],
        }),
      }),
    );
    internal.started = false;
  });

  it("does not launch while the provider is still rolling forward to baseline support", async () => {
    const db = createDb();
    const slug = "launch-provider-upgrade";
    seedSpaces(db, [slug]);
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:note.md"],
        hasZoneWork: false,
      }),
      undefined,
      [slug],
    );
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    enqueueEngram({ slug, triggerKind: "automatic", reason: "files", priority: 30 }, db);
    const claimed = claimNextEngram(1, coordinator.ownerId, 5 * 60_000, BASE_TIME, db);
    if (!claimed) {
      throw new Error("test claim failed");
    }
    const internal = coordinator as unknown as {
      started: boolean;
      launchClaim(item: typeof claimed): Promise<void>;
    };
    internal.started = true;

    await internal.launchClaim(claimed);

    expect(adapter.launch).not.toHaveBeenCalled();
    expect(getEngramMemorySettings(slug, db)).toMatchObject({
      baselineStatus: "unsupported",
      baselineNextCheckAt: BASE_TIME + 60_000,
    });
    // Cancellation retires the queue row and settles it as a cancelled run,
    // so the claim shows up in the run history rather than in the queue.
    expect(listEngramQueue({}, db).items).toEqual([]);
    expect(getEngramRun(`engram-cancel:${claimed.id}`, db)).toMatchObject({
      slug,
      status: "cancelled",
      error: expect.stringContaining("baseline maintenance must complete"),
    });
    internal.started = false;
  });

  it("defers a Space whose pending-work check times out and leaves a sibling's run alone", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const inspectPending = vi.fn(() => new Promise<never>(() => {}));
    const adapter = createAdapter(inspectPending, undefined, ["legal-memory", "travel-memory"]);
    adapter.maintainBaseline = vi.fn(async (slug) => baselineResult(slug));
    const notifyOperator = vi.fn().mockResolvedValue(undefined);
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
      notifyOperator,
    });
    // The scan skips a Space that already has an Engram running, so the hung
    // check has to belong to an idle sibling. The point of the test is the blast
    // radius. Until 2026-10-18 the timeout went to the global fail-safe and
    // failed the run on the other Space; since the check went asynchronous a
    // timeout is ordinary (a large inbox, a busy libuv pool), so it defers its
    // own Space and touches nothing else (pending-scan.ts).
    const { run } = startStoredRun({ coordinator, db, slug: "travel-memory" });
    const internal = coordinator as unknown as { scanAndQueue(now: number): Promise<void> };

    let settled = false;
    const scan = internal.scanAndQueue(BASE_TIME).finally(() => {
      settled = true;
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(15_000);
    // The scan goes on to the next Space, yielding a turn on the way.
    for (let turn = 0; turn < 10 && !settled; turn += 1) {
      await vi.advanceTimersToNextTimerAsync();
    }
    await scan;

    expect(abortAll).not.toHaveBeenCalled();
    expect(getEngramRun(run.id, db)).toMatchObject({ status: "running" });
    for (const slug of ["legal-memory", "travel-memory"]) {
      expect(getEngramMemorySettings(slug, db)).toMatchObject({ sleepEnabled: true, faultAt: null, faultScope: null });
    }
    expect(notifyOperator).not.toHaveBeenCalled();
    expect(getEngramCoordinatorSettings(db)).toMatchObject({ consecutiveFailures: 0, cooldownUntil: null });
  });

  it("continues scanning healthy siblings after isolating one permanent local scan fault", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const inspectPending = vi.fn((slug: string) => {
      if (slug === "legal-memory") {
        throw Object.assign(new Error(LOCAL_PERMANENT_FAILURE.reason), {
          engramFailure: LOCAL_PERMANENT_FAILURE,
        });
      }
      return {
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: [`inbox:${slug}.md`],
        hasZoneWork: false,
      };
    });
    const adapter = createAdapter(inspectPending, undefined, ["legal-memory", "travel-memory"]);
    adapter.maintainBaseline = vi.fn(async (slug) => baselineResult(slug));
    const notifyOperator = vi.fn().mockResolvedValue(undefined);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      notifyOperator,
    });
    const internal = coordinator as unknown as { scanAndQueue(now: number): Promise<void> };

    await internal.scanAndQueue(BASE_TIME);

    expect(inspectPending).toHaveBeenCalledWith("travel-memory", undefined, { signal: expect.any(AbortSignal) });
    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      sleepEnabled: false,
      faultCode: LOCAL_PERMANENT_FAILURE.code,
    });
    expect(listEngramQueue({}, db).items).toEqual([
      expect.objectContaining({ slug: "travel-memory", status: "queued" }),
    ]);
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
    });
    expect(notifyOperator).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "memory_fault", slug: "legal-memory" }),
    );
  });

  it("does not fault globally when sleep is disabled during a pending scan", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const inspection = deferred<{
      hasWork: boolean;
      inboxFiles: number;
      pendingKeys: string[];
      hasZoneWork: boolean;
    }>();
    const abortAll = vi.fn();
    const notifyOperator = vi.fn();
    const adapter = createAdapter(() => inspection.promise, undefined, ["legal-memory"]);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
      notifyOperator,
    });
    const internal = coordinator as unknown as { scanAndQueue(now: number): Promise<void> };

    const scan = internal.scanAndQueue(BASE_TIME);
    await flushMicrotasks();
    coordinator.updateMemorySettings("legal-memory", { sleepEnabled: false });
    inspection.resolve({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: ["inbox:item.md"],
      hasZoneWork: false,
    });
    await scan;

    expect(listEngramQueue({}, db).total).toBe(0);
    expect(getEngramMemorySettings("legal-memory", db)?.sleepEnabled).toBe(false);
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
    });
    expect(abortAll).not.toHaveBeenCalled();
    expect(notifyOperator).not.toHaveBeenCalled();
  });

  it("does not emit a global fault for a stale target-check trigger", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const bindingCheck = deferred<EngramTargetBinding>();
    const abortAll = vi.fn();
    const notifyOperator = vi.fn();
    const adapter = createAdapter(() => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: ["inbox:item.md"],
      hasZoneWork: false,
    }));
    adapter.resolveTargetBinding = vi.fn(() => bindingCheck.promise);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
      notifyOperator,
    });
    const { run } = startStoredRun({ coordinator, db, slug: "legal-memory" });
    const internal = coordinator as unknown as {
      failChangedActiveTarget(runtime: EngramRuntimeAdapter): Promise<boolean>;
    };

    const check = internal.failChangedActiveTarget(adapter);
    await flushMicrotasks();
    coordinator.updateMemorySettings("legal-memory", { sleepEnabled: false });
    bindingCheck.resolve({ ...targetBinding("legal-memory"), bindingVersion: 2 });
    await expect(check).resolves.toBe(false);
    await flushMicrotasks();

    expect(getEngramRun(run.id, db)?.status).toBe("cancelled");
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
    });
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(abortAll).toHaveBeenCalledWith(
      "Sleep was switched off for this Memory Space by an operator.",
      new Set([run.sessionKey]),
    );
    expect(notifyOperator).not.toHaveBeenCalled();
  });

  it("isolates a permanent target fault raised during supervision", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const abortAll = vi.fn();
    const notifyOperator = vi.fn().mockResolvedValue(undefined);
    const adapter = createAdapter(() => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: ["inbox:item.md"],
      hasZoneWork: false,
    }));
    adapter.resolveTargetBinding = vi.fn(() => {
      throw Object.assign(new Error(LOCAL_PERMANENT_FAILURE.reason), {
        engramFailure: LOCAL_PERMANENT_FAILURE,
      });
    });
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
      notifyOperator,
    });
    startStoredRun({ coordinator, db, slug: "legal-memory" });
    const internal = coordinator as unknown as {
      failChangedActiveTarget(runtime: EngramRuntimeAdapter): Promise<boolean>;
    };

    await expect(internal.failChangedActiveTarget(adapter)).resolves.toBe(true);
    await flushMicrotasks();

    // The broken Space is disabled with its classification intact, and the
    // global circuit is untouched so every other Space keeps running.
    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      sleepEnabled: false,
      faultScope: "memory_space",
      faultPermanence: "permanent",
      faultCode: LOCAL_PERMANENT_FAILURE.code,
    });
    expect(getEngramMemorySettings("travel-memory", db)?.sleepEnabled).toBe(true);
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
      circuitDisabledAt: null,
    });
  });

  it("treats an unclassified manual pending-scan failure as global", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const adapter = createAdapter(() => {
      throw new Error("memory root is unavailable");
    });
    adapter.maintainBaseline = vi.fn(async (slug) => baselineResult(slug));
    const notifyOperator = vi.fn().mockResolvedValue(undefined);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      notifyOperator,
    });

    await expect(coordinator.trigger("legal-memory")).rejects.toThrow("pending-work scan failed during manual trigger");

    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      sleepEnabled: true,
      faultReason: null,
    });
    expect(getEngramMemorySettings("travel-memory", db)?.sleepEnabled).toBe(true);
    expect(notifyOperator).toHaveBeenCalledTimes(1);
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
    });
  });

  it("isolates an explicitly permanent target-local pre-launch fault", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const adapter = createAdapter(() => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: ["inbox:legal-memory.md"],
      hasZoneWork: false,
    }));
    adapter.resolveTargetBinding = vi.fn(() => {
      throw Object.assign(new Error("target binding is invalid"), {
        engramFailure: LOCAL_PERMANENT_FAILURE,
      });
    });
    adapter.maintainBaseline = vi.fn(async (slug) => baselineResult(slug));
    const notifyOperator = vi.fn().mockResolvedValue(undefined);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      notifyOperator,
    });
    const queued = enqueueEngram({ slug: "legal-memory", triggerKind: "manual", reason: "manual", priority: 100 }, db);
    const claimed = claimNextEngram(1, coordinator.ownerId, 5 * 60_000, BASE_TIME, db);
    if (!claimed || claimed.id !== queued.id) {
      throw new Error("test claim failed");
    }
    const internal = coordinator as unknown as {
      launchClaim(item: typeof claimed): Promise<void>;
    };

    await internal.launchClaim(claimed);

    expect(adapter.launch).not.toHaveBeenCalled();
    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      sleepEnabled: false,
      faultReason: LOCAL_PERMANENT_FAILURE.reason,
      faultScope: "memory_space",
      faultPermanence: "permanent",
      faultCategory: "contract",
      faultCode: "memory_contract_invalid",
    });
    expect(getEngramMemorySettings("travel-memory", db)?.sleepEnabled).toBe(true);
    expect(getEngramRun(`engram-launch:${claimed.id}`, db)).toMatchObject({
      status: "faulted",
      failureScope: "memory_space",
      failurePermanence: "permanent",
    });
    expect(notifyOperator).toHaveBeenCalledTimes(1);
    expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);
  });

  it("escalates when a permanent preflight fault cannot confirm target-session termination", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const abortAll = vi.fn(async (_reason: string, sessionKeys?: ReadonlySet<string>) => {
      if (sessionKeys) {
        throw new Error("target abort failed");
      }
    });
    const notifyOperator = vi.fn();
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:item.md"],
        hasZoneWork: false,
      }),
      undefined,
      ["legal-memory", "travel-memory"],
    );
    // A Space with a run in flight is not pending-scanned, so supervision is
    // where its permanent fault surfaces. It routes through the same preflight
    // handler as the scan, which is what keeps the classification intact.
    adapter.resolveTargetBinding = vi.fn((slug: string) => {
      if (slug === "legal-memory") {
        throw Object.assign(new Error("target binding is invalid"), {
          engramFailure: LOCAL_PERMANENT_FAILURE,
        });
      }
      return targetBinding(slug);
    });
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
      notifyOperator,
    });
    const legal = startStoredRun({ coordinator, db, slug: "legal-memory" }).run;
    const travel = startStoredRun({ coordinator, db, slug: "travel-memory" }).run;

    await (coordinator as unknown as { scanAndQueue(now: number): Promise<void> }).scanAndQueue(BASE_TIME);

    expect(getEngramRun(legal.id, db)?.status).toBe("faulted");
    expect(getEngramRun(travel.id, db)?.status).toBe("failed");
    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      sleepEnabled: false,
      faultScope: "memory_space",
      faultPermanence: "permanent",
    });
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
    });
    expect(abortAll).toHaveBeenNthCalledWith(1, LOCAL_PERMANENT_FAILURE.reason, new Set([legal.sessionKey]));
    expect(abortAll).toHaveBeenNthCalledWith(
      2,
      "Engram could not safely isolate a permanent Memory Space preflight fault: target abort failed",
    );
    expect(notifyOperator).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "global_fault",
        slug: "legal-memory",
        failure: LOCAL_PERMANENT_FAILURE,
      }),
    );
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
    const travel = enqueueEngram({ slug: "travel-memory", triggerKind: "automatic", reason: "files", priority: 1 }, db);

    expect(coordinator.updateMemorySettings("legal-memory", { sleepEnabled: false })).toMatchObject({
      sleepEnabled: false,
    });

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

    await (coordinator as unknown as { scanAndQueue(now: number): Promise<void> }).scanAndQueue(BASE_TIME);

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

    enqueueEngram({ slug: "fresh-memory", triggerKind: "manual", reason: "manual", priority: 100 }, db);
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
    adapter.maintainBaseline = vi.fn(async (slug) => baselineResult(slug));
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
      startupGraceMs: 0,
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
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
    const launchRequest = vi.mocked(adapter.launch).mock.calls[0][0];
    const queueId = launchRequest.sessionKey.split(":").at(-1)!;
    expect(abortAll).toHaveBeenCalledWith(
      "The target Memory Space binding changed while its Engram run was launching.",
      new Set([launchRequest.sessionKey]),
    );
    expect(getEngramRun(`engram-launch:${queueId}`, db)).toMatchObject({
      status: "failed",
      error: "The target Memory Space binding changed while its Engram run was launching.",
    });
    expect(getEngramMemorySettings("legal-memory", db)).toMatchObject({
      cooldownUntil: BASE_TIME + 5 * 60_000,
      parkSignature: "target_binding/binding_changed_during_launch",
    });
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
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
    adapter.maintainBaseline = vi.fn(async (slug) => baselineResult(slug));
    const launchStarted = deferred<void>();
    adapter.launch = vi.fn(() => {
      launchStarted.resolve();
      return launch.promise;
    });
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      startupGraceMs: 0,
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
      abortAllEngramSessions: abortAll,
    });

    await coordinator.start();
    await launchStarted.promise;
    expect(adapter.launch).toHaveBeenCalledTimes(1);
    const launching = listEngramQueue({}, db).items[0];
    expect(launching.status).toBe("launching");

    coordinator.updateSettings({ enabled: false });
    launch.resolve({ agentRunId: "agent-run:late-disable" });
    await flushMicrotasks();

    expect(abortAll).toHaveBeenCalledTimes(2);
    expect(listEngramQueue({}, db).items).not.toContainEqual(expect.objectContaining({ id: launching.id }));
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
    adapter.maintainBaseline = vi.fn(async (slug) => baselineResult(slug));
    const launchStarted = deferred<void>();
    adapter.launch = vi.fn(() => {
      launchStarted.resolve();
      return launch.promise;
    });
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      startupGraceMs: 0,
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
      abortAllEngramSessions: abortAll,
    });

    await coordinator.start();
    await launchStarted.promise;
    const launching = listEngramQueue({}, db).items[0];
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

  it("cleanly re-queues and aborts a late launch after graceful coordinator stop without a safety cooldown", async () => {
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
    adapter.maintainBaseline = vi.fn(async (slug) => baselineResult(slug));
    const launchStarted = deferred<void>();
    adapter.launch = vi.fn(() => {
      launchStarted.resolve();
      return launch.promise;
    });
    const abortAll = vi.fn();
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      startupGraceMs: 0,
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
      abortAllEngramSessions: abortAll,
    });

    await coordinator.start();
    await launchStarted.promise;
    expect(adapter.launch).toHaveBeenCalledTimes(1);
    const launching = listEngramQueue({}, db).items[0];

    await coordinator.stop();
    expect(
      coordinator.getActiveTarget({
        agentId: "engram",
        sessionKey: launching.sessionKey ?? "",
      }),
    ).toBeNull();
    launch.resolve({ agentRunId: "agent-run:late-stop" });
    await flushMicrotasks();

    expect(abortAll).toHaveBeenCalledTimes(2);
    expect(listEngramQueue({}, db).items).not.toContainEqual(expect.objectContaining({ id: launching.id }));
    expect(listEngramQueue({}, db).items).toContainEqual(
      expect.objectContaining({ slug: "legal-memory", status: "queued" }),
    );
    expect(getEngramRun(`engram-cancel:${launching.id}`, db)?.status).toBe("cancelled");
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
    });
  });

  it("treats prepared launch recovery as one cautious failure episode", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory", "travel-memory"]);
    const preparedIds: string[] = [];
    for (const slug of ["legal-memory", "travel-memory"]) {
      const queued = enqueueEngram({ slug, triggerKind: "automatic", reason: "files", priority: 1 }, db);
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
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
    });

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
    const slugs = Array.from({ length: 205 }, (_, index) => `space-${String(index).padStart(3, "0")}`);
    seedSpaces(db, slugs);
    let lowestPriorityId = "";
    for (const [priority, slug] of slugs.entries()) {
      const item = enqueueEngram({ slug, triggerKind: "automatic", reason: "files", priority }, db);
      if (priority === 0) {
        lowestPriorityId = item.id;
      }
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

// The Memory Space scan is a job on the gateway's maintenance scheduler (#13).
// It once rode the 5s dispatch tick as a check of nextScanAt, on a bare
// setInterval, and its once-a-minute stall on mai (275-450ms over 15 Spaces on
// a loaded NAS) was reported with no name.
describe("the Memory Space scan on the maintenance scheduler", () => {
  let gateway: MaintenanceScheduler;
  const quiet = { info: () => {}, warn: () => {}, error: () => {} };
  const noWork = {
    hasWork: false,
    inboxFiles: 0,
    pendingKeys: [] as string[],
    hasZoneWork: false,
  };

  beforeEach(() => {
    __resetMaintenanceRegistrationsForTest();
    gateway = startMaintenanceScheduler({ jobs: [], acceptRegistrations: true, log: quiet });
  });

  afterEach(() => {
    void gateway.stop({ timeoutMs: 0 });
  });

  async function settle(): Promise<void> {
    for (let index = 0; index < 50; index += 1) {
      await Promise.resolve();
    }
  }

  function scanAdapter(
    slugs: readonly string[],
    inspectPending: EngramRuntimeAdapter["inspectPending"] = vi.fn(async () => noWork),
  ): EngramRuntimeAdapter {
    const adapter = createAdapter(inspectPending, undefined, slugs);
    adapter.maintainBaseline = vi.fn(async (slug) => baselineResult(slug));
    return adapter;
  }

  const scanJob = () => gateway.snapshot().jobs.find((job) => job.name === "engram-memory-scan");

  it("scans at start, then once a scan interval on the scheduler and never from the 5s tick, until stop takes it off", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const adapter = scanAdapter(["legal-memory"]);
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });

    await coordinator.start();
    await settle();
    expect(adapter.inspectPending).toHaveBeenCalledTimes(1);
    expect(scanJob()).toMatchObject({ intervalMs: 60_000 });
    expect(gateway.tasks.listTasks().tasks.find((task) => task.name === "engram-memory-scan")).toMatchObject({
      label: "Memory Space scan",
      description:
        "Checks each Memory Space for new inbox notes and files to organise, and queues a sleep run when one is due.",
      pausable: true,
    });

    // Eleven dispatch ticks go by without a scan.
    await vi.advanceTimersByTimeAsync(59_000);
    expect(adapter.inspectPending).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(adapter.inspectPending).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(adapter.inspectPending).toHaveBeenCalledTimes(3);

    await coordinator.stop();
    expect(scanJob()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(adapter.inspectPending).toHaveBeenCalledTimes(3);
  });

  it("holds the scheduler's queue for the whole scan, and names it in flight, as it does both 5s ticks", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    let answer = (): void => {};
    const adapter = scanAdapter(
      ["legal-memory"],
      vi.fn(
        () =>
          new Promise<typeof noWork>((resolve) => {
            answer = () => resolve(noWork);
          }),
      ),
    );
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });

    await coordinator.start();
    await settle();
    expect(takePeriodicTasksSinceLastRead()).toContain("engram-memory-scan");
    answer();
    await settle();
    expect(takePeriodicTasksSinceLastRead()).not.toContain("engram-memory-scan");

    await vi.advanceTimersByTimeAsync(5_000);
    expect(takePeriodicTasksSinceLastRead()).toEqual(
      expect.arrayContaining(["engram-coordinator-tick", "engram-health-tick"]),
    );

    await vi.advanceTimersByTimeAsync(55_000);
    expect(adapter.inspectPending).toHaveBeenCalledTimes(2);
    expect(gateway.snapshot().running?.name).toBe("engram-memory-scan");
    expect(takePeriodicTasksSinceLastRead()).toContain("engram-memory-scan");
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(gateway.snapshot().running).toBeNull();
    expect(scanJob()).toMatchObject({ runs: 1, lastOutcome: "ok" });
    await coordinator.stop();
  });

  it("yields a turn of the loop between two Memory Spaces once a stretch passes its slice", async () => {
    const db = createDb();
    const slugs = ["space-a", "space-b", "space-c"];
    seedSpaces(db, slugs);
    let clock = 0;
    const monotonic = vi.spyOn(performance, "now").mockImplementation(() => clock);
    const turns = vi.spyOn(globalThis, "setImmediate");
    const inspected: string[] = [];
    const adapter = scanAdapter(
      slugs,
      vi.fn(async (slug: string) => {
        inspected.push(slug);
        // Each Space holds the loop for 30ms, past the 20ms slice.
        clock += 30;
        return noWork;
      }),
    );
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });

    try {
      await coordinator.start();
      await settle();
      // The scan waits for its turn after the first Space.
      expect(inspected).toEqual(["space-a"]);
      for (let turn = 0; turn < 10 && inspected.length < slugs.length; turn += 1) {
        await vi.advanceTimersByTimeAsync(1);
        await settle();
      }
      expect(inspected).toEqual(slugs);
      // One turn between each two Spaces, since each one fills a slice.
      expect(turns).toHaveBeenCalledTimes(2);
      await coordinator.stop();
    } finally {
      turns.mockRestore();
      monotonic.mockRestore();
    }
  });

  it("control: a scan that stays inside its slice runs in one go", async () => {
    const db = createDb();
    const slugs = ["space-a", "space-b", "space-c"];
    seedSpaces(db, slugs);
    const turns = vi.spyOn(globalThis, "setImmediate");
    const adapter = scanAdapter(slugs);
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });

    try {
      await coordinator.start();
      await settle();
      expect(adapter.inspectPending).toHaveBeenCalledTimes(3);
      expect(turns).not.toHaveBeenCalled();
      await coordinator.stop();
    } finally {
      turns.mockRestore();
    }
  });

  it("moves to a new scan interval when an operator changes it, and scans straight away", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const adapter = scanAdapter(["legal-memory"]);
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    await coordinator.start();
    await settle();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(adapter.inspectPending).toHaveBeenCalledTimes(1);

    coordinator.updateSettings({ scanIntervalSeconds: 300 });
    await settle();
    expect(adapter.inspectPending).toHaveBeenCalledTimes(2);
    expect(scanJob()).toMatchObject({ intervalMs: 300_000 });
    const snapshot = await coordinator.snapshot();
    expect(snapshot.nextScanAt).toBe(Date.now() + 300_000);

    await vi.advanceTimersByTimeAsync(299_000);
    expect(adapter.inspectPending).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(adapter.inspectPending).toHaveBeenCalledTimes(3);
    await coordinator.stop();
  });

  it("lets a scheduled scan waiting for its tick go when the coordinator stops, so the job is not left in flight", async () => {
    const db = createDb();
    seedSpaces(db, ["legal-memory"]);
    const adapter = scanAdapter(["legal-memory"]);
    const coordinator = new EngramCoordinator({ db, getRuntimeAdapter: () => adapter });
    await coordinator.start();
    await settle();
    const internal = coordinator as unknown as { ticking: boolean };

    // A dispatch tick that has not ended holds the scan back.
    internal.ticking = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(gateway.snapshot().running?.name).toBe("engram-memory-scan");

    await coordinator.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(gateway.snapshot().running).toBeNull();
    expect(adapter.inspectPending).toHaveBeenCalledTimes(1);
  });
});

describe("T-1213 safety set-aside, completion nudge, and one-step permanent fault clear", () => {
  it("sets aside a safety-refused note via held_back without disabling the Space, and lets subsequent sleep continue", async () => {
    const db = createDb();
    seedSpaces(db, ["div-fold-spaces"]);
    const notifyOperator = vi.fn();
    let pendingKeys = ["inbox:safe-note.md", "inbox:security-review.md"];
    const wait = deferred<{ status: "ok" | "error" | "timeout"; error?: string }>();
    const adapter = createAdapter(
      () => ({
        hasWork: pendingKeys.length > 0,
        inboxFiles: pendingKeys.length,
        pendingKeys: [...pendingKeys],
        hasZoneWork: false,
      }),
      undefined,
      ["div-fold-spaces"],
    );
    adapter.waitForRun = () => wait.promise;
    const coordinator = new EngramCoordinator({
      db,
      now: () => BASE_TIME,
      getRuntimeAdapter: () => adapter,
      notifyOperator,
    });
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});

    const { run } = startStoredRun({
      coordinator,
      db,
      slug: "div-fold-spaces",
      snapshot: [...pendingKeys],
    });
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(queueId: string, sessionKey: string, agentRunId: string, runtime: EngramRuntimeAdapter): void;
    };
    internal.started = true;
    internal.watchRun(run.id, run.sessionKey, run.agentRunId!, adapter);

    // Engram filed safe-note.md and moved security-review.md to held-back/security-review.md.
    pendingKeys = [];
    const completion = await coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: run.sessionKey },
      toolCallId: "complete-held-back-1",
      summary: { processed: 1, remaining: 0, notes: "Held back security-review.md." },
      heldBack: [
        {
          path: "held-back/security-review.md",
          reason: "Contains vulnerability-reproduction details.",
        },
      ],
    });
    expect(completion.status).toBe("completed");
    expect(completion.heldBackNotes).toHaveLength(1);
    await coordinator.settlePersistedSleepCompletion({
      agentId: "engram",
      sessionKey: run.sessionKey,
      toolCallId: "complete-held-back-1",
    });

    wait.resolve({ status: "ok" });
    await flushMicrotasks();

    expect(getEngramRun(run.id, db)?.status).toBe("completed");
    expect(getEngramMemorySettings("div-fold-spaces", db)).toMatchObject({
      sleepEnabled: true,
      faultAt: null,
      heldBackNotes: [
        {
          name: "security-review.md",
          path: "held-back/security-review.md",
          reason: "Contains vulnerability-reproduction details.",
        },
      ],
    });
    expect(notifyOperator).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "memory_advisory",
        slug: "div-fold-spaces",
        code: "intake_safety_held_back",
        reason: expect.stringContaining("security-review.md"),
      }),
    );

    // Future notes can still be enqueued and slept normally.
    expect(() =>
      enqueueEngram({ slug: "div-fold-spaces", triggerKind: "automatic", reason: "files", priority: 30 }, db),
    ).not.toThrow();
    internal.started = false;
  });

  it("sets aside an unambiguous intake_safety failure note instead of disabling sleep for the whole Space", async () => {
    const db = createDb();
    seedSpaces(db, ["div-fold-spaces"]);
    const abortAll = vi.fn();
    const notifyOperator = vi.fn();
    const setAsideInboxItem = vi.fn().mockResolvedValue({
      name: "2026-11-28-security-prs-5-and-7-review.md",
      path: "held-back/2026-11-28-security-prs-5-and-7-review.md",
    });
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:2026-11-28-security-prs-5-and-7-review.md"],
        hasZoneWork: false,
      }),
      undefined,
      ["div-fold-spaces"],
    );
    adapter.setAsideInboxItem = setAsideInboxItem;
    const coordinator = new EngramCoordinator({
      db,
      now: () => BASE_TIME,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
      notifyOperator,
    });
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});

    const { run } = startStoredRun({
      coordinator,
      db,
      slug: "div-fold-spaces",
      snapshot: ["inbox:2026-11-28-run-result-notices.md", "inbox:2026-11-28-security-prs-5-and-7-review.md"],
    });

    await coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: run.sessionKey },
      toolCallId: "complete-safety-1",
      summary: { processed: 1, remaining: 1 },
      failure: {
        scope: "memory_space",
        permanence: "permanent",
        category: "intake_safety",
        code: "admitted_content_unsafe_to_index",
        reason: "The pending security-review note contains vulnerability-reproduction details.",
        remediation: "Rewrite without reproduction details or move out of the index.",
      },
    });
    await coordinator.settlePersistedSleepCompletion({
      agentId: "engram",
      sessionKey: run.sessionKey,
      toolCallId: "complete-safety-1",
    });

    expect(setAsideInboxItem).toHaveBeenCalledWith(
      expect.objectContaining({
        slug: "div-fold-spaces",
        inboxFileName: "2026-11-28-security-prs-5-and-7-review.md",
      }),
    );
    expect(getEngramRun(run.id, db)?.status).toBe("completed");
    expect(getEngramMemorySettings("div-fold-spaces", db)).toMatchObject({
      sleepEnabled: true,
      faultAt: null,
      heldBackNotes: [
        {
          name: "2026-11-28-security-prs-5-and-7-review.md",
          path: "held-back/2026-11-28-security-prs-5-and-7-review.md",
          reason: "The pending security-review note contains vulnerability-reproduction details.",
        },
      ],
    });
    expect(notifyOperator).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "memory_advisory",
        slug: "div-fold-spaces",
        code: "intake_safety_held_back",
      }),
    );
  });

  it("nudges a run once when it ends without calling memory_system_sleep_complete, and settles cleanly if it completes", async () => {
    const db = createDb();
    seedSpaces(db, ["div-ops"]);
    const notifyOperator = vi.fn();
    let pendingKeys = ["inbox:note.md"];
    const firstTurn = deferred<{ status: "ok" | "error" | "timeout"; error?: string }>();
    const nudgedTurn = deferred<{ status: "ok" | "error" | "timeout"; error?: string }>();
    const nudgeCompletion = vi.fn().mockResolvedValue({ agentRunId: "agent-run:nudged-1" });
    const adapter = createAdapter(
      () => ({
        hasWork: pendingKeys.length > 0,
        inboxFiles: pendingKeys.length,
        pendingKeys: [...pendingKeys],
        hasZoneWork: false,
      }),
      undefined,
      ["div-ops"],
    );
    adapter.nudgeCompletion = nudgeCompletion;

    const coordinator = new EngramCoordinator({
      db,
      now: () => BASE_TIME,
      getRuntimeAdapter: () => adapter,
      notifyOperator,
    });
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});

    const { run } = startStoredRun({
      coordinator,
      db,
      slug: "div-ops",
      snapshot: ["inbox:note.md"],
    });
    adapter.waitForRun = (agentRunId) => (agentRunId === run.agentRunId ? firstTurn.promise : nudgedTurn.promise);
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(queueId: string, sessionKey: string, agentRunId: string, runtime: EngramRuntimeAdapter): void;
    };
    internal.started = true;
    internal.watchRun(run.id, run.sessionKey, run.agentRunId!, adapter);

    // Model filed everything, then stopped without calling memory_system_sleep_complete.
    pendingKeys = [];
    firstTurn.resolve({ status: "ok" });
    await flushMicrotasks();

    expect(nudgeCompletion).toHaveBeenCalledTimes(1);
    expect(getEngramRun(run.id, db)).toMatchObject({
      status: "running",
      agentRunId: "agent-run:nudged-1",
    });

    // Nudged turn calls memory_system_sleep_complete and finishes cleanly.
    const completion = await coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: run.sessionKey },
      toolCallId: "complete-after-nudge",
      summary: { processed: 1, remaining: 0 },
    });
    expect(completion.status).toBe("completed");
    await coordinator.settlePersistedSleepCompletion({
      agentId: "engram",
      sessionKey: run.sessionKey,
      toolCallId: "complete-after-nudge",
    });
    nudgedTurn.resolve({ status: "ok" });
    await flushMicrotasks();

    expect(getEngramRun(run.id, db)?.status).toBe("completed");
    expect(getEngramMemorySettings("div-ops", db)).toMatchObject({
      sleepEnabled: true,
      cooldownUntil: null,
      faultAt: null,
    });
    expect(notifyOperator).not.toHaveBeenCalled();
    internal.started = false;
  });

  it("nudges at most once and parks the Space if the nudged turn also omits memory_system_sleep_complete", async () => {
    const db = createDb();
    seedSpaces(db, ["div-ops"]);
    const abortAll = vi.fn();
    const notifyOperator = vi.fn();
    const firstTurn = deferred<{ status: "ok" | "error" | "timeout"; error?: string }>();
    const nudgedTurn = deferred<{ status: "ok" | "error" | "timeout"; error?: string }>();
    const nudgeCompletion = vi.fn().mockResolvedValue({ agentRunId: "agent-run:nudged-2" });
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:note.md"],
        hasZoneWork: false,
      }),
      undefined,
      ["div-ops"],
    );
    adapter.nudgeCompletion = nudgeCompletion;

    const coordinator = new EngramCoordinator({
      db,
      now: () => BASE_TIME,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
      notifyOperator,
    });
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});

    const { run } = startStoredRun({
      coordinator,
      db,
      slug: "div-ops",
      snapshot: ["inbox:note.md"],
    });
    adapter.waitForRun = (agentRunId) => (agentRunId === run.agentRunId ? firstTurn.promise : nudgedTurn.promise);
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(queueId: string, sessionKey: string, agentRunId: string, runtime: EngramRuntimeAdapter): void;
    };
    internal.started = true;
    internal.watchRun(run.id, run.sessionKey, run.agentRunId!, adapter);

    firstTurn.resolve({ status: "ok" });
    await flushMicrotasks();
    expect(nudgeCompletion).toHaveBeenCalledTimes(1);

    // Second turn also finishes without calling complete -> park immediately, no second nudge.
    nudgedTurn.resolve({ status: "ok" });
    await flushMicrotasks();

    expect(nudgeCompletion).toHaveBeenCalledTimes(1);
    expect(getEngramRun(run.id, db)).toMatchObject({
      status: "failed",
      failureCode: "completion_unverified",
    });
    expect(getEngramMemorySettings("div-ops", db)).toMatchObject({
      sleepEnabled: true,
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
      faultCode: "completion_unverified",
    });
    internal.started = false;
  });

  it("re-enables and queues a permanently faulted Space in one trigger call, while still refusing an operator-disabled Space", async () => {
    const db = createDb();
    seedSpaces(db, ["div-fold-spaces", "operator-off"]);
    disableEngramMemoryAfterScanFailure(
      {
        slug: "div-fold-spaces",
        failure: {
          scope: "memory_space",
          permanence: "permanent",
          category: "contract",
          code: "memory_contract_missing",
          reason: "WRITE.md was missing.",
          remediation: "Restore WRITE.md.",
        },
        now: BASE_TIME - 60_000,
      },
      db,
    );
    updateEngramMemorySettings("operator-off", { sleepEnabled: false }, db);

    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:rewritten-note.md"],
        hasZoneWork: false,
      }),
      undefined,
      ["div-fold-spaces", "operator-off"],
    );
    adapter.maintainBaseline = vi.fn(async (slug) => baselineResult(slug));
    const coordinator = new EngramCoordinator({
      db,
      now: () => BASE_TIME,
      getRuntimeAdapter: () => adapter,
    });
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});

    // Permanent-fault-disabled Space: one trigger call re-enables and queues it.
    const triggered = await coordinator.trigger("div-fold-spaces");
    expect(triggered).toMatchObject({
      slug: "div-fold-spaces",
      status: "queued",
      reenabled: true,
    });
    expect(getEngramMemorySettings("div-fold-spaces", db)?.sleepEnabled).toBe(true);

    // Operator-disabled Space (no permanent fault): still refused.
    await expect(coordinator.trigger("operator-off")).rejects.toThrow("engram_memory_space_sleep_disabled");
    expect(getEngramMemorySettings("operator-off", db)?.sleepEnabled).toBe(false);
  });

  it("refuses one-step re-enable when the operator re-enabled and then deliberately switched sleep off before a run settled", async () => {
    const db = createDb();
    seedSpaces(db, ["div-fold-spaces"]);
    disableEngramMemoryAfterScanFailure(
      {
        slug: "div-fold-spaces",
        failure: {
          scope: "memory_space",
          permanence: "permanent",
          category: "contract",
          code: "memory_contract_missing",
          reason: "WRITE.md was missing.",
          remediation: "Restore WRITE.md.",
        },
        now: BASE_TIME - 60_000,
      },
      db,
    );
    expect(getEngramMemorySettings("div-fold-spaces", db)?.sleepDisabledByFault).toBe(true);

    // Operator turns sleep back on, then turns it off on purpose before any run clears fault_*.
    updateEngramMemorySettings("div-fold-spaces", { sleepEnabled: true }, db);
    updateEngramMemorySettings("div-fold-spaces", { sleepEnabled: false }, db);
    expect(getEngramMemorySettings("div-fold-spaces", db)).toMatchObject({
      sleepEnabled: false,
      sleepDisabledByFault: false,
      faultPermanence: "permanent",
    });

    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:note.md"],
        hasZoneWork: false,
      }),
      undefined,
      ["div-fold-spaces"],
    );
    adapter.maintainBaseline = vi.fn(async (slug) => baselineResult(slug));
    const coordinator = new EngramCoordinator({
      db,
      now: () => BASE_TIME,
      getRuntimeAdapter: () => adapter,
    });

    await expect(coordinator.trigger("div-fold-spaces")).rejects.toThrow("engram_memory_space_sleep_disabled");
    expect(getEngramMemorySettings("div-fold-spaces", db)?.sleepEnabled).toBe(false);
  });

  it("falls back to per-Space park instead of setAsideInboxItem on a legacy Space with indexedRoot='.'", async () => {
    const db = createDb();
    seedSpaces(db, ["legacy-space"]);
    const abortAll = vi.fn();
    const notifyOperator = vi.fn();
    const setAsideInboxItem = vi.fn();
    const legacyBinding: EngramTargetBinding = {
      ...targetBinding("legacy-space"),
      layout: "legacy",
      indexedRoot: ".",
    };
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:unsafe.md"],
        hasZoneWork: false,
      }),
      undefined,
      ["legacy-space"],
    );
    adapter.resolveTargetBinding = () => legacyBinding;
    adapter.setAsideInboxItem = setAsideInboxItem;
    const coordinator = new EngramCoordinator({
      db,
      now: () => BASE_TIME,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
      notifyOperator,
    });
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});

    const queued = enqueueEngram({ slug: "legacy-space", triggerKind: "automatic", reason: "files", priority: 1 }, db);
    const claimed = claimNextEngram(8, coordinator.ownerId, 5 * 60_000, Date.now(), db)!;
    prepareEngramLaunch(
      {
        queueId: claimed.id,
        sessionKey: `agent:engram:sleep:legacy-space:${queued.id}`,
        pendingSnapshot: ["inbox:unsafe.md"],
        targetBinding: legacyBinding,
        leaseOwner: coordinator.ownerId,
        leaseExpiresAt: Date.now() + 5 * 60_000,
      },
      db,
    );
    const run = markEngramRunning(
      {
        queueId: claimed.id,
        runId: claimed.id,
        agentRunId: `agent-run:${claimed.id}`,
        leaseOwner: coordinator.ownerId,
      },
      db,
    );

    await coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: run.sessionKey },
      toolCallId: "complete-legacy-safety",
      summary: { processed: 0, remaining: 1 },
      failure: {
        scope: "memory_space",
        permanence: "permanent",
        category: "intake_safety",
        code: "admitted_content_unsafe_to_index",
        reason: "Contains vulnerability-reproduction details.",
        remediation: "Rewrite or remove the note.",
      },
    });
    await coordinator.settlePersistedSleepCompletion({
      agentId: "engram",
      sessionKey: run.sessionKey,
      toolCallId: "complete-legacy-safety",
    });

    expect(setAsideInboxItem).not.toHaveBeenCalled();
    expect(getEngramMemorySettings("legacy-space", db)).toMatchObject({
      sleepEnabled: true,
      cooldownUntil: BASE_TIME + 24 * 60 * 60_000,
      heldBackNotes: [],
    });
  });

  it("does not auto-set-aside an unprocessed ordinary inbox note when the model already reported held_back notes", async () => {
    const db = createDb();
    seedSpaces(db, ["div-fold-spaces"]);
    const abortAll = vi.fn();
    const notifyOperator = vi.fn();
    const setAsideInboxItem = vi.fn();
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:ordinary.md"],
        hasZoneWork: false,
      }),
      undefined,
      ["div-fold-spaces"],
    );
    adapter.setAsideInboxItem = setAsideInboxItem;
    const coordinator = new EngramCoordinator({
      db,
      now: () => BASE_TIME,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
      notifyOperator,
    });
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});

    const { run } = startStoredRun({
      coordinator,
      db,
      slug: "div-fold-spaces",
      snapshot: ["inbox:unsafe.md", "inbox:ordinary.md"],
    });

    await coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: run.sessionKey },
      toolCallId: "complete-already-held-back",
      summary: { processed: 0, remaining: 1 },
      heldBack: [{ path: "held-back/unsafe.md", reason: "Contains exploit steps." }],
      failure: {
        scope: "memory_space",
        permanence: "permanent",
        category: "intake_safety",
        code: "admitted_content_unsafe_to_index",
        reason: "Stopped after setting aside unsafe.md.",
        remediation: "Review held-back/unsafe.md.",
      },
    });
    await coordinator.settlePersistedSleepCompletion({
      agentId: "engram",
      sessionKey: run.sessionKey,
      toolCallId: "complete-already-held-back",
    });

    expect(setAsideInboxItem).not.toHaveBeenCalled();
    expect(getEngramRun(run.id, db)?.status).toBe("partial");
    expect(getEngramMemorySettings("div-fold-spaces", db)).toMatchObject({
      sleepEnabled: true,
      heldBackNotes: [
        {
          name: "unsafe.md",
          path: "held-back/unsafe.md",
          reason: "Contains exploit steps.",
        },
      ],
    });
  });

  it("refuses manual trigger during a per-Space cooldown with the pause deadline, fault signature, and resume guidance", async () => {
    const db = createDb();
    seedSpaces(db, ["local-memory"]);
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:note.md"],
        hasZoneWork: false,
      }),
      undefined,
      ["local-memory"],
    );
    const coordinator = new EngramCoordinator({
      db,
      now: () => BASE_TIME,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: vi.fn(),
      notifyOperator: vi.fn(),
    });
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});

    const { run } = startStoredRun({
      coordinator,
      db,
      slug: "local-memory",
      snapshot: ["inbox:note.md"],
    });
    const firstAttempt = await coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: run.sessionKey },
      toolCallId: "complete-no-progress-1",
    });
    expect(firstAttempt.status).toBe("retry");
    await coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: run.sessionKey },
      toolCallId: "complete-no-progress",
    });
    await coordinator.settlePersistedSleepCompletion({
      agentId: "engram",
      sessionKey: run.sessionKey,
      toolCallId: "complete-no-progress",
    });

    const untilIso = new Date(BASE_TIME + DAY).toISOString();
    let refusedMessage = "";
    try {
      await coordinator.trigger("local-memory");
    } catch (error) {
      refusedMessage = error instanceof Error ? error.message : String(error);
    }
    expect(refusedMessage).toContain("engram_memory_space_cooldown");
    expect(refusedMessage).toContain('"local-memory"');
    expect(refusedMessage).toContain(untilIso);
    expect(refusedMessage).toContain("completion/completion_no_progress");
    expect(refusedMessage).toContain("does not lift a per-Space cooldown");
    expect(refusedMessage).toContain("Dashboard or Engram Settings");
  });

  it("refuses a fault-disabled Space that also has an active cooldown without flipping sleepEnabled back on", async () => {
    const db = createDb();
    seedSpaces(db, ["parked-and-faulted"]);
    disableEngramMemoryAfterScanFailure(
      {
        slug: "parked-and-faulted",
        failure: LOCAL_PERMANENT_FAILURE,
        now: BASE_TIME - 60_000,
      },
      db,
    );
    const cooldownUntil = BASE_TIME + DAY;
    db.prepare(
      `UPDATE engram_memory_settings
          SET cooldown_until = ?, park_signature = 'completion/completion_no_progress', parked_at = ?, consecutive_parks = 1
        WHERE slug = 'parked-and-faulted'`,
    ).run(cooldownUntil, BASE_TIME);

    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:note.md"],
        hasZoneWork: false,
      }),
      undefined,
      ["parked-and-faulted"],
    );
    const coordinator = new EngramCoordinator({
      db,
      now: () => BASE_TIME,
      getRuntimeAdapter: () => adapter,
    });

    await expect(coordinator.trigger("parked-and-faulted")).rejects.toThrow(new Date(cooldownUntil).toISOString());
    expect(getEngramMemorySettings("parked-and-faulted", db)).toMatchObject({
      sleepEnabled: false,
      sleepDisabledByFault: true,
      cooldownUntil,
    });
  });

  it("gives a run one extra chance to clear filed inbox notes before faulting, keeping operations and checkpoints open", async () => {
    const db = createDb();
    seedSpaces(db, ["dex-memory"]);
    const abortAll = vi.fn();
    const notifyOperator = vi.fn();
    let pendingKeys = ["inbox:2026-12-29-a.md", "inbox:2026-12-29-b.md"];
    const settlement = deferred<{ status: "ok" | "error" | "timeout"; error?: string }>();
    const adapter = createAdapter(
      () => ({
        hasWork: pendingKeys.length > 0,
        inboxFiles: pendingKeys.length,
        pendingKeys: [...pendingKeys],
        hasZoneWork: false,
      }),
      undefined,
      ["dex-memory"],
    );
    adapter.waitForRun = vi.fn(() => settlement.promise);
    const coordinator = new EngramCoordinator({
      db,
      now: () => BASE_TIME,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
      notifyOperator,
    });
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});

    const { run } = startStoredRun({
      coordinator,
      db,
      slug: "dex-memory",
      snapshot: [...pendingKeys],
    });
    const internal = coordinator as unknown as {
      started: boolean;
      watchRun(queueId: string, sessionKey: string, agentRunId: string, runtime: EngramRuntimeAdapter): void;
    };
    internal.started = true;
    internal.watchRun(run.id, run.sessionKey, run.agentRunId!, adapter);

    const beforeQueue = listEngramQueue({}, db).items.find((item) => item.id === run.id);
    const caller = { agentId: "engram", sessionKey: run.sessionKey };

    const first = await coordinator.completeSleep({
      caller,
      toolCallId: "complete-1",
      summary: { processed: 2, remaining: 0 },
    });

    expect(first).toMatchObject({
      slug: "dex-memory",
      status: "retry",
      pendingBefore: 2,
      pendingAfter: 2,
      remainingInboxPaths: ["memory/inbox/2026-12-29-a.md", "memory/inbox/2026-12-29-b.md"],
    });
    expect(first.message).toContain("memory/inbox/2026-12-29-a.md");
    expect(first.message).toContain("memory/inbox/2026-12-29-b.md");
    expect(first.message).toContain("memory_system_sleep_complete");
    await expect(coordinator.settlePersistedSleepCompletion({ ...caller, toolCallId: "complete-1" })).resolves.toBe(
      false,
    );

    // Run stays live, deadlines are untouched, and Arc deleted nothing itself.
    expect(pendingKeys).toEqual(["inbox:2026-12-29-a.md", "inbox:2026-12-29-b.md"]);
    expect(getEngramRun(run.id, db)?.status).toBe("running");
    expect(getEngramMemorySettings("dex-memory", db)?.cooldownUntil).toBeNull();
    expect(abortAll).not.toHaveBeenCalled();
    expect(notifyOperator).not.toHaveBeenCalled();
    const afterRetryQueue = listEngramQueue({}, db).items.find((item) => item.id === run.id);
    expect(afterRetryQueue?.leaseExpiresAt).toBe(beforeQueue?.leaseExpiresAt);
    expect(afterRetryQueue?.nextHealthCheckAt).toBe(beforeQueue?.nextHealthCheckAt);

    // The operation gate reopened: delete/move operations and checkpoints work immediately.
    const deleteLease = coordinator.beginOperation(caller);
    await expect(coordinator.assertOperationActive(deleteLease.id)).resolves.toBeUndefined();
    pendingKeys = [];
    coordinator.endOperation(deleteLease.id);
    await expect(coordinator.checkpointSleep({ caller })).resolves.toMatchObject({ status: "not_due" });

    const second = await coordinator.completeSleep({
      caller,
      toolCallId: "complete-2",
      summary: { processed: 2, remaining: 0 },
    });
    expect(second).toMatchObject({ status: "completed", pendingAfter: 0 });
    await expect(coordinator.settlePersistedSleepCompletion({ ...caller, toolCallId: "complete-2" })).resolves.toBe(
      true,
    );
    settlement.resolve({ status: "ok" });
    await flushMicrotasks();

    expect(getEngramRun(run.id, db)?.status).toBe("completed");
    expect(getEngramMemorySettings("dex-memory", db)?.cooldownUntil).toBeNull();
    expect(abortAll).not.toHaveBeenCalled();
    expect(notifyOperator).not.toHaveBeenCalled();
    internal.started = false;
  });

  it("allows only one zero-progress retry per run, formats legacy inbox paths, and faults on the second zero-progress finish", async () => {
    const db = createDb();
    seedSpaces(db, ["legacy-memory"]);
    const abortAll = vi.fn();
    const notifyOperator = vi.fn();
    const legacyBinding: EngramTargetBinding = {
      ...targetBinding("legacy-memory"),
      layout: "legacy",
      indexedRoot: ".",
    };
    const adapter = createAdapter(
      () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:note.md"],
        hasZoneWork: false,
      }),
      undefined,
      ["legacy-memory"],
    );
    adapter.resolveTargetBinding = () => legacyBinding;
    const coordinator = new EngramCoordinator({
      db,
      now: () => BASE_TIME,
      getRuntimeAdapter: () => adapter,
      abortAllEngramSessions: abortAll,
      notifyOperator,
    });
    vi.spyOn(coordinator, "kick").mockImplementation(() => {});

    const { run } = startStoredRun({
      coordinator,
      db,
      slug: "legacy-memory",
      snapshot: ["inbox:note.md"],
      binding: legacyBinding,
    });
    const caller = { agentId: "engram", sessionKey: run.sessionKey };

    const first = await coordinator.completeSleep({ caller, toolCallId: "complete-1" });
    expect(first).toMatchObject({
      status: "retry",
      remainingInboxPaths: ["inbox/note.md"],
    });
    expect(first.message).toContain("inbox/note.md");
    expect(first.message).not.toContain("memory/inbox/");

    const second = await coordinator.completeSleep({ caller, toolCallId: "complete-2" });
    expect(second).toMatchObject({
      status: "faulted",
      failure: expect.objectContaining({
        scope: "memory_space",
        permanence: "unknown",
        category: "completion",
        code: "completion_no_progress",
      }),
    });
    await expect(coordinator.settlePersistedSleepCompletion({ ...caller, toolCallId: "complete-2" })).resolves.toBe(
      true,
    );

    expect(getEngramRun(run.id, db)?.status).toBe("failed");
    expect(getEngramMemorySettings("legacy-memory", db)).toMatchObject({
      sleepEnabled: true,
      cooldownUntil: BASE_TIME + DAY,
      consecutiveParks: 1,
      parkSignature: "completion/completion_no_progress",
    });
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
    });
    expect(abortAll).toHaveBeenCalledWith(
      "Engram reported completion without a verified reduction in pending work.",
      new Set([run.sessionKey]),
    );
    expect(notifyOperator).toHaveBeenCalledWith(expect.objectContaining({ kind: "memory_cooldown" }));
  });

  it("leaves newly arrived inbox notes out of the zero-progress retry list and accepts clearing only admitted notes", async () => {
    const db = createDb();
    seedSpaces(db, ["busy-memory"]);
    let pendingKeys = ["inbox:admitted.md", "inbox:arrived-mid-run.md"];
    const adapter = createAdapter(
      () => ({
        hasWork: pendingKeys.length > 0,
        inboxFiles: pendingKeys.length,
        pendingKeys: [...pendingKeys],
        hasZoneWork: false,
      }),
      undefined,
      ["busy-memory"],
    );
    const coordinator = new EngramCoordinator({
      db,
      now: () => BASE_TIME,
      getRuntimeAdapter: () => adapter,
    });

    const { run } = startStoredRun({
      coordinator,
      db,
      slug: "busy-memory",
      snapshot: ["inbox:admitted.md"],
    });
    const caller = { agentId: "engram", sessionKey: run.sessionKey };

    const first = await coordinator.completeSleep({ caller, toolCallId: "complete-1" });
    expect(first).toMatchObject({
      status: "retry",
      remainingInboxPaths: ["memory/inbox/admitted.md"],
    });
    expect(first.message).toContain("memory/inbox/admitted.md");
    expect(first.message).not.toContain("arrived-mid-run.md");

    pendingKeys = ["inbox:arrived-mid-run.md"];
    const second = await coordinator.completeSleep({ caller, toolCallId: "complete-2" });
    expect(second).toMatchObject({
      status: "partial",
      pendingAfter: 1,
    });
  });

  it("does not retry when a run reports a failure or error, or already cleared an admitted note", async () => {
    // Each case uses its own DB because completeSleep keeps a run active in
    // engram_queue (default maxConcurrent = 2) until command settlement.
    const startCase = (slug: string, snapshot: string[], pendingKeys: string[]) => {
      const db = createDb();
      seedSpaces(db, [slug]);
      const coordinator = new EngramCoordinator({
        db,
        now: () => BASE_TIME,
        getRuntimeAdapter: () =>
          createAdapter(
            () => ({
              hasWork: pendingKeys.length > 0,
              inboxFiles: pendingKeys.filter((key) => key.startsWith("inbox:")).length,
              pendingKeys,
              hasZoneWork: pendingKeys.some((key) => key.startsWith("zone:")),
            }),
            undefined,
            [slug],
          ),
      });
      const { run } = startStoredRun({ coordinator, db, slug, snapshot });
      return { coordinator, caller: { agentId: "engram", sessionKey: run.sessionKey } };
    };

    const errored = startCase("error-space", ["inbox:error-space.md"], ["inbox:error-space.md"]);
    await expect(
      errored.coordinator.completeSleep({
        caller: errored.caller,
        toolCallId: "complete-err",
        error: "blocked",
      }),
    ).resolves.toMatchObject({ status: "faulted" });

    const failed = startCase("failure-space", ["inbox:failure-space.md"], ["inbox:failure-space.md"]);
    await expect(
      failed.coordinator.completeSleep({
        caller: failed.caller,
        toolCallId: "complete-fail",
        failure: PARKABLE_FAULT,
      }),
    ).resolves.toMatchObject({ status: "faulted", failure: PARKABLE_FAULT });

    const partial = startCase("partial-space", ["inbox:a.md", "inbox:b.md"], ["inbox:b.md"]);
    await expect(
      partial.coordinator.completeSleep({
        caller: partial.caller,
        toolCallId: "complete-partial",
      }),
    ).resolves.toMatchObject({ status: "partial", pendingAfter: 1 });

    const zoneOnly = startCase("zone-only-space", ["zone:docs:a.md"], ["zone:docs:a.md"]);
    await expect(
      zoneOnly.coordinator.completeSleep({
        caller: zoneOnly.caller,
        toolCallId: "complete-zone-only",
      }),
    ).resolves.toMatchObject({
      status: "faulted",
      failure: expect.objectContaining({ code: "completion_no_progress" }),
    });
  });

  it("does not reopen the operation gate if the run stops while zero-progress verification is in flight", async () => {
    const db = createDb();
    seedSpaces(db, ["stopped-memory"]);
    const inspection = deferred<{
      hasWork: boolean;
      inboxFiles: number;
      pendingKeys: string[];
      hasZoneWork: boolean;
    }>();
    const adapter = createAdapter(() => inspection.promise, undefined, ["stopped-memory"]);
    const coordinator = new EngramCoordinator({
      db,
      now: () => BASE_TIME,
      getRuntimeAdapter: () => adapter,
    });
    (coordinator as unknown as { started: boolean }).started = true;
    const { run } = startStoredRun({
      coordinator,
      db,
      slug: "stopped-memory",
      snapshot: ["inbox:a.md"],
    });
    const caller = { agentId: "engram", sessionKey: run.sessionKey };

    const pendingCompletion = coordinator.completeSleep({ caller, toolCallId: "complete-stopped" });
    await flushMicrotasks();

    await coordinator.stop();
    inspection.resolve({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: ["inbox:a.md"],
      hasZoneWork: false,
    });

    await expect(pendingCompletion).resolves.toMatchObject({ status: "rejected" });
    expect(() => coordinator.beginOperation(caller)).toThrow("engram_active_target_not_found");
  });

  describe("new Space initial cleanup deferral", () => {
    async function createDiskSpace(root: string, slug: string): Promise<MemorySystemRow> {
      await ensureNewMemorySpaceDirectories(root);
      await fs.writeFile(path.join(root, "README.md"), `# ${slug}\n`);
      await fs.writeFile(path.join(root, "SUMMARY.md"), newMemorySpaceSummary(`Summary for ${slug}`));
      await fs.writeFile(path.join(root, "RECALL.md"), newMemorySpaceRecallIndex());
      await fs.writeFile(path.join(root, "READ.md"), newMemorySpaceReadContract(`Summary for ${slug}`));
      await fs.writeFile(path.join(root, "WRITE.md"), newMemorySpaceWriteContract());
      await fs.writeFile(
        path.join(root, "system", "access.json"),
        JSON.stringify({ audience: "internal", owners: [] }),
      );
      await fs.writeFile(
        path.join(root, "system", "settings.json"),
        JSON.stringify({
          sleep: { threshold_files: 2, threshold_minutes: 2880, enabled: true },
          memory_write_skill: null,
          zones: newMemorySpaceZones(),
          space_kind: "agent",
          owner_agent_id: slug.replace(/-mem$/, ""),
        }),
      );
      return {
        memory_id: `memory:${slug}`,
        slug,
        system_root: root,
        workspace_path: null,
        is_legacy_engram: false,
      } as unknown as MemorySystemRow;
    }

    function adapterForDiskSpaces(rows: Map<string, MemorySystemRow>): EngramRuntimeAdapter {
      return {
        listMemorySpaces: () =>
          [...rows.keys()].map((slug) => ({
            slug,
            memoryId: `memory:${slug}`,
            bindingVersion: 1,
            title: slug,
            sleepEnabled: true,
            thresholdFiles: 2,
            thresholdMinutes: 2880,
            createdAt: new Date(BASE_TIME - 5 * 60_000).toISOString(),
          })),
        maintainBaseline: (slug) => baselineResult(slug),
        resolveTargetBinding: (slug) => targetBinding(slug),
        inspectPending: vi.fn(async (slug, _binding, options) => {
          const row = rows.get(slug);
          if (!row) {
            throw new Error(`missing_test_space:${slug}`);
          }
          const pending = await memorySystemPendingWork(row, [], options);
          return {
            hasWork: pending.hasWork,
            inboxFiles: pending.inboxFiles,
            pendingKeys: pendingWorkSnapshot(pending),
            hasZoneWork: pending.organizeOnce.length > 0,
            ...(pending.cleanupHasContent !== undefined ? { cleanupHasContent: pending.cleanupHasContent } : {}),
            inboxEntries: pending.inboxEntries.map((entry) => ({ name: entry.name, sizeBytes: entry.sizeBytes })),
          };
        }),
        launch: vi.fn().mockResolvedValue({ agentRunId: "agent-run:1" }),
        injectHealthCheck: vi.fn().mockResolvedValue({ inputId: "health:1" }),
        sessionActivityAt: vi.fn(async () => BASE_TIME),
        waitForRun: () => new Promise(() => {}),
      };
    }

    it("queues none of the three core Spaces on a fresh install, while still queuing a filled folder and supporting manual sleep", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "engram-fresh-install-"));
      try {
        const coreSlugs = ["main-mem", "coordinator-mem", "general-mem"] as const;
        const rows = new Map<string, MemorySystemRow>();
        for (const slug of coreSlugs) {
          rows.set(slug, await createDiskSpace(path.join(tmp, slug), slug));
        }

        const db = createDb();
        const adapter = adapterForDiskSpaces(rows);
        const coordinator = new EngramCoordinator({
          db,
          now: () => BASE_TIME,
          getRuntimeAdapter: () => adapter,
        });
        vi.spyOn(coordinator, "kick").mockImplementation(() => {});

        await (coordinator as unknown as { scanAndQueue(now: number): Promise<void> }).scanAndQueue(BASE_TIME);
        for (const slug of coreSlugs) {
          expect(adapter.inspectPending).toHaveBeenCalledWith(slug, undefined, expect.anything());
        }
        expect(listEngramQueue({}, db).items).toEqual([]);

        // Manual sleep still works on an empty new Space.
        const manual = await coordinator.trigger("main-mem");
        expect(manual).toMatchObject({ slug: "main-mem", status: "queued" });

        // A new Space over a folder holding something outside inbox, or with any inbox note, is queued automatically.
        const filledRoot = path.join(tmp, "adopted-mem");
        rows.set("adopted-mem", await createDiskSpace(filledRoot, "adopted-mem"));
        await fs.writeFile(path.join(filledRoot, "notes.md"), "existing user notes\n");
        const seededRoot = path.join(tmp, "seeded-mem");
        rows.set("seeded-mem", await createDiskSpace(seededRoot, "seeded-mem"));
        await fs.writeFile(path.join(seededRoot, "memory", "inbox", "seed.md"), "seeded note\n");

        await (coordinator as unknown as { scanAndQueue(now: number): Promise<void> }).scanAndQueue(BASE_TIME);
        const queued = listEngramQueue({}, db).items.map((item) => ({ slug: item.slug, reason: item.reason }));
        expect(queued).toHaveLength(3);
        expect(queued).toEqual(
          expect.arrayContaining([
            { slug: "main-mem", reason: "manual" },
            { slug: "adopted-mem", reason: "zone" },
            { slug: "seeded-mem", reason: "zone" },
          ]),
        );
      } finally {
        await fs.rm(tmp, { recursive: true, force: true });
      }
    });

    it("keeps existing behavior for a previously slept Space and runs initial cleanup on the first real sleep of an empty new Space", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "engram-first-real-sleep-"));
      try {
        const rows = new Map<string, MemorySystemRow>();
        const emptyRoot = path.join(tmp, "main-mem");
        const priorRoot = path.join(tmp, "prior-mem");
        rows.set("main-mem", await createDiskSpace(emptyRoot, "main-mem"));
        rows.set("prior-mem", await createDiskSpace(priorRoot, "prior-mem"));

        const db = createDb();
        const adapter = adapterForDiskSpaces(rows);
        const coordinator = new EngramCoordinator({
          db,
          now: () => BASE_TIME,
          getRuntimeAdapter: () => adapter,
        });
        vi.spyOn(coordinator, "kick").mockImplementation(() => {});

        // Seed both spaces, marking prior-mem as having slept before while keeping initial_cleanup_pending = 1.
        await (coordinator as unknown as { scanAndQueue(now: number): Promise<void> }).scanAndQueue(BASE_TIME);
        expect(listEngramQueue({}, db).items).toEqual([]);

        db.prepare("UPDATE engram_memory_settings SET last_sleep_at = ? WHERE slug = 'prior-mem'").run(
          new Date(BASE_TIME - 2 * 60 * 60_000).toISOString(),
        );
        await (coordinator as unknown as { scanAndQueue(now: number): Promise<void> }).scanAndQueue(BASE_TIME);
        expect(listEngramQueue({}, db).items.map((item) => ({ slug: item.slug, reason: item.reason }))).toEqual([
          { slug: "prior-mem", reason: "zone" },
        ]);

        // Add inbox notes to main-mem up to its file threshold so its first real sleep queues.
        await fs.writeFile(path.join(emptyRoot, "memory", "inbox", "one.md"), "first note\n");
        await fs.writeFile(path.join(emptyRoot, "memory", "inbox", "two.md"), "second note\n");
        await (coordinator as unknown as { scanAndQueue(now: number): Promise<void> }).scanAndQueue(BASE_TIME);
        const queuedMain = listEngramQueue({}, db).items.find((item) => item.slug === "main-mem");
        expect(queuedMain).toMatchObject({ slug: "main-mem", reason: "files" });

        // First real sleep admits cleanup:new-space alongside the inbox items and requires marker removal on completion.
        const mainPending = await adapter.inspectPending("main-mem");
        expect(mainPending.pendingKeys).toContain(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY);
        const priorClaim = claimNextEngram(8, coordinator.ownerId, 5 * 60_000, BASE_TIME, db);
        const mainClaim = claimNextEngram(8, coordinator.ownerId, 5 * 60_000, BASE_TIME, db);
        const [claimedPrior, claimedMain] =
          priorClaim?.slug === "prior-mem" ? [priorClaim, mainClaim] : [mainClaim, priorClaim];
        expect(claimedPrior?.slug).toBe("prior-mem");
        expect(claimedMain?.slug).toBe("main-mem");

        // Leaving the WRITE.md cleanup marker fails completion verification.
        const priorSessionKey = `agent:engram:sleep:prior-mem:${claimedPrior!.id}`;
        prepareEngramLaunch(
          {
            queueId: claimedPrior!.id,
            sessionKey: priorSessionKey,
            targetBinding: targetBinding("prior-mem"),
            pendingSnapshot: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY],
            leaseOwner: coordinator.ownerId,
            leaseExpiresAt: BASE_TIME + 5 * 60_000,
          },
          db,
        );
        markEngramRunning(
          {
            queueId: claimedPrior!.id,
            runId: claimedPrior!.id,
            agentRunId: "agent-run:prior-first",
            leaseOwner: coordinator.ownerId,
          },
          db,
        );
        await expect(
          coordinator.completeSleep({
            caller: { agentId: "engram", sessionKey: priorSessionKey },
            toolCallId: "complete-marker-left",
            cleanupCompleted: true,
          }),
        ).resolves.toMatchObject({
          status: "faulted",
          failure: { code: "cleanup_marker_remains" },
        });

        // Clearing inbox and removing the WRITE.md marker lets the first real sleep succeed and clear initialCleanupPending.
        const settlement = deferred<{ status: "ok" | "error" | "timeout"; error?: string }>();
        adapter.waitForRun = vi.fn(() => settlement.promise);
        const mainSessionKey = `agent:engram:sleep:main-mem:${claimedMain!.id}`;
        prepareEngramLaunch(
          {
            queueId: claimedMain!.id,
            sessionKey: mainSessionKey,
            targetBinding: targetBinding("main-mem"),
            pendingSnapshot: mainPending.pendingKeys,
            leaseOwner: coordinator.ownerId,
            leaseExpiresAt: BASE_TIME + 5 * 60_000,
          },
          db,
        );
        markEngramRunning(
          {
            queueId: claimedMain!.id,
            runId: claimedMain!.id,
            agentRunId: "agent-run:main-first",
            leaseOwner: coordinator.ownerId,
          },
          db,
        );
        const internal = coordinator as unknown as {
          started: boolean;
          watchRun(queueId: string, sessionKey: string, agentRunId: string, runtime: EngramRuntimeAdapter): void;
        };
        internal.started = true;
        internal.watchRun(claimedMain!.id, mainSessionKey, "agent-run:main-first", adapter);
        await fs.rm(path.join(emptyRoot, "memory", "inbox", "one.md"));
        await fs.rm(path.join(emptyRoot, "memory", "inbox", "two.md"));
        await fs.writeFile(path.join(emptyRoot, "WRITE.md"), "# Writing to this Memory Space\n");
        await expect(
          coordinator.completeSleep({
            caller: { agentId: "engram", sessionKey: mainSessionKey },
            toolCallId: "complete-first-real-sleep",
            cleanupCompleted: true,
          }),
        ).resolves.toMatchObject({ status: "completed" });
        await coordinator.settlePersistedSleepCompletion({
          agentId: "engram",
          sessionKey: mainSessionKey,
          toolCallId: "complete-first-real-sleep",
        });
        settlement.resolve({ status: "ok" });
        await flushMicrotasks();
        internal.started = false;

        expect(getEngramRun(claimedMain!.id, db)?.status).toBe("completed");
        expect(getEngramMemorySettings("main-mem", db)).toMatchObject({
          initialCleanupPending: false,
        });
      } finally {
        await fs.rm(tmp, { recursive: true, force: true });
      }
    });
  });
});
