import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { MEMORY_SPACE_BASELINE_VERSION } from "../memory-spaces/provider.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { EngramCoordinator } from "./coordinator.js";
import {
  ENGRAM_CIRCUIT_DEFAULT_COOLDOWN_MS,
  claimNextEngram,
  enqueueEngram,
  getEngramCoordinatorSettings,
  getEngramMemorySettings,
  getEngramRun,
  importLegacyEngramSettings,
  listEngramQueue,
  markEngramRunning,
  prepareEngramLaunch,
} from "./store.js";
import type {
  EngramFailureClassification,
  EngramOperatorFaultNotice,
  EngramPendingWork,
  EngramRuntimeAdapter,
  EngramTargetBinding,
} from "./types.js";

const BASE_TIME = Date.parse("2026-12-11T20:00:00.000Z");
const openDatabases: DatabaseSync[] = [];
const coordinators: EngramCoordinator[] = [];

function createDb(): DatabaseSync {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  openDatabases.push(db);
  return db;
}

function seedSpaces(db: DatabaseSync, slugs: string[]): void {
  importLegacyEngramSettings(
    slugs.map((slug) => ({
      slug,
      title: slug,
      sleepEnabled: true,
      thresholdFiles: 1,
      thresholdMinutes: 60,
    })),
    db,
  );
  const markEstablished = db.prepare("UPDATE engram_memory_settings SET initial_cleanup_pending = 0 WHERE slug = ?");
  for (const slug of slugs) {
    markEstablished.run(slug);
  }
}

function targetBinding(slug: string, version = 1): EngramTargetBinding {
  return {
    memoryId: `memory:${slug}`,
    bindingVersion: version,
    rootFingerprint: `root:${slug}:${version}`,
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

function baselineResult(slug: string) {
  return {
    version: MEMORY_SPACE_BASELINE_VERSION,
    status: "healthy" as const,
    identity: {
      id: `memory:${slug}`,
      bindingVersion: 1,
      rootFingerprint: `root:${slug}:1`,
    },
    layout: "modern" as const,
    paths: {
      system: "system",
      inbox: "memory/inbox",
      library: "memory/library",
    },
    createdDirectories: [],
    code: null,
    reason: null,
  };
}

function createAdapter(slugs: string[], overrides: Partial<EngramRuntimeAdapter> = {}): EngramRuntimeAdapter {
  let runSeq = 0;
  return {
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
    resolveTargetBinding: (slug) => targetBinding(slug),
    maintainBaseline: async (slug) => baselineResult(slug),
    inspectPending: async (slug): Promise<EngramPendingWork> => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: [`inbox:${slug}.md`],
      hasZoneWork: false,
    }),
    launch: async () => {
      runSeq += 1;
      return { agentRunId: `agent-run:${runSeq}` };
    },
    waitForRun: async () => new Promise<{ status: "ok" }>(() => {}),
    injectHealthCheck: async () => ({ inputId: "health:1" }),
    sessionActivityAt: async () => null,
    ...overrides,
  };
}

function startRunningRun(params: {
  coordinator: EngramCoordinator;
  db: DatabaseSync;
  slug: string;
  now: number;
  priority?: number;
}) {
  const ownerId = (params.coordinator as unknown as { ownerId: string }).ownerId;
  const queued = enqueueEngram(
    { slug: params.slug, triggerKind: "automatic", reason: "files", priority: params.priority ?? 20 },
    params.db,
  );
  const claimed = claimNextEngram(8, ownerId, 60_000, params.now, params.db)!;
  expect(claimed.id).toBe(queued.id);
  const sessionKey = `agent:engram:sleep:${params.slug}:${claimed.id}`;
  prepareEngramLaunch(
    {
      queueId: claimed.id,
      sessionKey,
      targetBinding: targetBinding(params.slug),
      pendingSnapshot: [`inbox:${params.slug}.md`],
      leaseOwner: ownerId,
      leaseExpiresAt: params.now + 60_000,
    },
    params.db,
  );
  const run = markEngramRunning(
    {
      queueId: claimed.id,
      runId: claimed.id,
      agentRunId: `agent-run:${params.slug}`,
      leaseOwner: ownerId,
    },
    params.db,
  );
  return { claimed, run, sessionKey };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

afterEach(async () => {
  for (const coordinator of coordinators.splice(0)) {
    await coordinator.stop();
  }
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
  vi.useRealTimers();
});

describe("EngramCoordinator graceful stop (Part 2, T-1211)", () => {
  it("re-queues active runs at the head of the queue with no cooldown and preserves startup grace on restart", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);

    const db = createDb();
    seedSpaces(db, ["local-arc-memory", "atlas-memory", "penny-memory", "marco-memory"]);
    const abortAll = vi.fn();
    const notices: EngramOperatorFaultNotice[] = [];

    const adapter = createAdapter(["local-arc-memory", "atlas-memory", "penny-memory"]);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      startupGraceMs: 0,
      getProviderReadinessDecision: async () => ({ ready: true, provider: "test", reason: null }),
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
      abortAllEngramSessions: abortAll,
      notifyOperator: (notice) => {
        notices.push(notice);
      },
      now: () => Date.now(),
    });
    coordinators.push(coordinator);

    const internal = coordinator as unknown as { started: boolean; startedAt: number | null };
    internal.started = true;
    internal.startedAt = BASE_TIME;

    // local-arc-memory is actively sleeping; atlas-memory and penny-memory are queued behind it.
    const active = startRunningRun({
      coordinator,
      db,
      slug: "local-arc-memory",
      now: BASE_TIME,
      priority: 20,
    });
    vi.setSystemTime(BASE_TIME + 10_000);
    enqueueEngram({ slug: "atlas-memory", triggerKind: "automatic", reason: "files", priority: 30 }, db);
    vi.setSystemTime(BASE_TIME + 20_000);
    enqueueEngram({ slug: "penny-memory", triggerKind: "automatic", reason: "files", priority: 30 }, db);

    vi.setSystemTime(BASE_TIME + 5 * 60_000);
    await coordinator.stop();
    coordinators.pop();

    // No safety cooldown, no consecutive failure increment, no fault on space or operator notice.
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(notices).toEqual([]);
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
      circuitDisabledAt: null,
    });
    expect(getEngramMemorySettings("local-arc-memory", db)).toMatchObject({
      cooldownUntil: null,
      faultAt: null,
      faultReason: null,
      lastStartedAt: new Date(BASE_TIME).toISOString(),
    });
    expect(getEngramRun(active.run.id, db)?.status).toBe("cancelled");

    // Re-queued at the HEAD of the queue (ahead of higher-priority atlas-memory and penny-memory)
    // with a fresh queue ID so re-running cannot collide with engram_runs.id / idx_engram_runs_queue.
    const queueAfterStop = listEngramQueue({}, db).items;
    expect(queueAfterStop.map((item) => item.slug)).toEqual(["local-arc-memory", "atlas-memory", "penny-memory"]);
    expect(queueAfterStop[0]).toMatchObject({
      slug: "local-arc-memory",
      status: "queued",
    });
    expect(queueAfterStop[0].id).not.toBe(active.claimed.id);

    // Restart with the standard 5-minute startup grace: nothing launches during grace,
    // local-arc-memory still obeys its 60-minute per-Space start floor across restarts (M1),
    // and once the 60-minute floor passes it launches FIRST ahead of remaining queued spaces.
    const launchedSlugs: string[] = [];
    const restartedAdapter = createAdapter(["local-arc-memory", "atlas-memory", "penny-memory", "marco-memory"], {
      launch: async (request) => {
        launchedSlugs.push(request.slug);
        return { agentRunId: `restarted-run:${request.slug}` };
      },
    });
    const restarted = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => restartedAdapter,
      startupGraceMs: 5 * 60_000,
      getProviderReadinessDecision: async () => ({ ready: true, provider: "test", reason: null }),
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
      abortAllEngramSessions: vi.fn(),
      now: () => Date.now(),
    });
    coordinators.push(restarted);

    const restartInternal = restarted as unknown as {
      started: boolean;
      startedAt: number | null;
      dispatchAvailable(): Promise<void>;
    };
    restartInternal.started = true;
    restartInternal.startedAt = Date.now();

    // During startup grace: paused, nothing launches.
    vi.setSystemTime(Date.now() + 2 * 60_000);
    await restartInternal.dispatchAvailable();
    expect(launchedSlugs).toEqual([]);

    // Right after 5-minute startup grace (only 10 min since BASE_TIME): local-arc-memory is still
    // held by the 60-minute per-Space start floor, while atlas-memory and penny-memory can run.
    vi.setSystemTime(restartInternal.startedAt + 5 * 60_000 + 1_000);
    await restartInternal.dispatchAvailable();
    expect(launchedSlugs).toEqual(["atlas-memory", "penny-memory"]);
    expect(listEngramQueue({}, db).items.find((item) => item.slug === "local-arc-memory")?.status).toBe("queued");

    // Once the 60-minute start floor has elapsed (and another space is queued behind it),
    // local-arc-memory claims FIRST at the head of the queue and markEngramRunning succeeds cleanly.
    enqueueEngram({ slug: "marco-memory", triggerKind: "automatic", reason: "files", priority: 30 }, db);
    // Clear the two running slots so a fresh claim picks from queued spaces.
    db.prepare("DELETE FROM engram_queue WHERE slug IN ('atlas-memory', 'penny-memory')").run();
    vi.setSystemTime(BASE_TIME + 60 * 60_000 + 1_000);
    launchedSlugs.length = 0;
    await restartInternal.dispatchAvailable();
    expect(launchedSlugs[0]).toBe("local-arc-memory");
    const runningNow = listEngramQueue({}, db).items.find((item) => item.slug === "local-arc-memory");
    expect(runningNow?.status).toBe("running");
    expect(runningNow?.agentRunId).toBe("restarted-run:local-arc-memory");
  });
});

describe("EngramCoordinator scoped cooldowns and pre-run retries (Part 3, T-1211)", () => {
  it("parks only the refused Space with a short 5m->30m retry backoff and retries after 5m", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);

    const db = createDb();
    seedSpaces(db, ["dex-memory", "sibling-memory"]);
    const abortAll = vi.fn();
    const notices: EngramOperatorFaultNotice[] = [];
    let launchCalls = 0;

    const adapter = createAdapter(["dex-memory", "sibling-memory"], {
      launch: async (request) => {
        if (request.slug === "dex-memory") {
          launchCalls += 1;
          throw new Error("unauthorized role: node");
        }
        return { agentRunId: `agent-run:${request.slug}` };
      },
    });
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      startupGraceMs: 0,
      getProviderReadinessDecision: async () => ({ ready: true, provider: "test", reason: null }),
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
      abortAllEngramSessions: abortAll,
      notifyOperator: (notice) => {
        notices.push(notice);
      },
      now: () => Date.now(),
    });
    coordinators.push(coordinator);

    const internal = coordinator as unknown as {
      started: boolean;
      startedAt: number | null;
      dispatchAvailable(): Promise<void>;
    };
    internal.started = true;
    internal.startedAt = BASE_TIME;

    // Sibling is running when dex-memory's launch is refused.
    const sibling = startRunningRun({ coordinator, db, slug: "sibling-memory", now: BASE_TIME });
    enqueueEngram({ slug: "dex-memory", triggerKind: "automatic", reason: "files", priority: 30 }, db);

    await internal.dispatchAvailable();
    expect(launchCalls).toBe(1);

    // Sibling keeps running; global circuit is untouched; dex-memory waits 5 minutes.
    expect(getEngramRun(sibling.run.id, db)?.status).toBe("running");
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
    });
    expect(getEngramMemorySettings("dex-memory", db)).toMatchObject({
      cooldownUntil: BASE_TIME + 5 * 60_000,
      consecutiveParks: 1,
      parkSignature: "launch/launch_refused",
      lastStartedAt: null,
    });
    expect(notices.at(-1)?.kind).toBe("memory_cooldown");

    // Verify short backoff schedule for parks 1..4 (5m -> 10m -> 20m -> 30m),
    // then switch to the standard 1d -> 2d -> 4d -> 7d backoff from park 5 onward (M2)
    // so a persistent single-Space refusal cannot flood notices every 30 minutes forever.
    const expectedDelays = [
      10 * 60_000,
      20 * 60_000,
      30 * 60_000,
      ENGRAM_CIRCUIT_DEFAULT_COOLDOWN_MS,
      2 * ENGRAM_CIRCUIT_DEFAULT_COOLDOWN_MS,
      4 * ENGRAM_CIRCUIT_DEFAULT_COOLDOWN_MS,
      7 * ENGRAM_CIRCUIT_DEFAULT_COOLDOWN_MS,
    ];
    for (const expectedDelay of expectedDelays) {
      const parkedUntil = getEngramMemorySettings("dex-memory", db)!.cooldownUntil!;
      vi.setSystemTime(parkedUntil + 1_000);
      enqueueEngram({ slug: "dex-memory", triggerKind: "automatic", reason: "files", priority: 30 }, db);
      await internal.dispatchAvailable();
      expect(getEngramMemorySettings("dex-memory", db)?.cooldownUntil).toBe(Date.now() + expectedDelay);
      expect(getEngramCoordinatorSettings(db).cooldownUntil).toBeNull();
    }
    expect(launchCalls).toBe(8);
  });

  it("escalates to the global safety cooldown when 4 distinct Spaces hit the same pre-run refusal", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);

    const slugs = ["dex-memory", "atlas-memory", "penny-memory", "nina-memory", "running-sibling"];
    const db = createDb();
    seedSpaces(db, slugs);
    const abortAll = vi.fn();
    const notices: EngramOperatorFaultNotice[] = [];

    const adapter = createAdapter(slugs, {
      launch: async (request) => {
        if (request.slug !== "running-sibling") {
          throw new Error("unauthorized role: node");
        }
        return { agentRunId: "agent-run:sibling" };
      },
    });
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      startupGraceMs: 0,
      getProviderReadinessDecision: async () => ({ ready: true, provider: "test", reason: null }),
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
      abortAllEngramSessions: abortAll,
      notifyOperator: (notice) => {
        notices.push(notice);
      },
      now: () => Date.now(),
    });
    coordinators.push(coordinator);

    const internal = coordinator as unknown as {
      started: boolean;
      startedAt: number | null;
      dispatchAvailable(): Promise<void>;
    };
    internal.started = true;
    internal.startedAt = BASE_TIME;

    const sibling = startRunningRun({ coordinator, db, slug: "running-sibling", now: BASE_TIME });

    // First 3 Spaces park individually for 5 minutes; global circuit stays clear.
    for (const slug of ["dex-memory", "atlas-memory", "penny-memory"]) {
      enqueueEngram({ slug, triggerKind: "automatic", reason: "files", priority: 30 }, db);
      await internal.dispatchAvailable();
      expect(getEngramCoordinatorSettings(db)).toMatchObject({
        consecutiveFailures: 0,
        cooldownUntil: null,
      });
      expect(getEngramRun(sibling.run.id, db)?.status).toBe("running");
    }

    // 4th Space with the same pre-run refusal trips the systemic global pause.
    enqueueEngram({ slug: "nina-memory", triggerKind: "automatic", reason: "files", priority: 30 }, db);
    await internal.dispatchAvailable();

    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + ENGRAM_CIRCUIT_DEFAULT_COOLDOWN_MS,
    });
    expect(getEngramRun(sibling.run.id, db)?.status).toBe("cancelled");
    expect(notices.at(-1)).toMatchObject({
      kind: "systemic_fault",
      basis: "same_failure",
      signature: "launch/launch_refused",
    });
  });

  it("parks only the Space on the 1d->7d backoff for run-caused suspicious completion outputs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);

    const db = createDb();
    seedSpaces(db, ["noisy-memory", "healthy-sibling"]);
    const abortAll = vi.fn();
    const notices: EngramOperatorFaultNotice[] = [];

    const adapter = createAdapter(["noisy-memory", "healthy-sibling"]);
    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      startupGraceMs: 0,
      getProviderReadinessDecision: async () => ({ ready: true, provider: "test", reason: null }),
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
      abortAllEngramSessions: abortAll,
      notifyOperator: (notice) => {
        notices.push(notice);
      },
      now: () => Date.now(),
    });
    coordinators.push(coordinator);

    const internal = coordinator as unknown as { started: boolean; startedAt: number | null };
    internal.started = true;
    internal.startedAt = BASE_TIME;

    const first = startRunningRun({ coordinator, db, slug: "noisy-memory", now: BASE_TIME });
    const sibling = startRunningRun({ coordinator, db, slug: "healthy-sibling", now: BASE_TIME });

    // First zero-progress completion gives the run one extra chance; second faults and parks ONLY noisy-memory for 24h.
    const firstAttempt = await coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: first.sessionKey },
      toolCallId: "complete-no-progress-retry",
    });
    expect(firstAttempt.status).toBe("retry");
    const completion = await coordinator.completeSleep({
      caller: { agentId: "engram", sessionKey: first.sessionKey },
      toolCallId: "complete-no-progress",
    });
    expect(completion.status).toBe("faulted");
    await coordinator.settlePersistedSleepCompletion({
      agentId: "engram",
      sessionKey: first.sessionKey,
      toolCallId: "complete-no-progress",
    });
    await flushMicrotasks();

    expect(getEngramRun(first.run.id, db)?.status).toBe("failed");
    expect(getEngramRun(sibling.run.id, db)?.status).toBe("running");
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
    });
    expect(getEngramMemorySettings("noisy-memory", db)).toMatchObject({
      cooldownUntil: BASE_TIME + ENGRAM_CIRCUIT_DEFAULT_COOLDOWN_MS,
      consecutiveParks: 1,
      parkSignature: "completion/completion_no_progress",
    });
    expect(notices.at(-1)?.kind).toBe("memory_cooldown");
    expect(abortAll).toHaveBeenCalledWith(
      "Engram reported completion without a verified reduction in pending work.",
      new Set([first.sessionKey]),
    );
  });

  it("keeps true system/runtime-wide faults and failed mid-launch aborts on the global cooldown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);

    // Case 1: launch error explicitly classified as scope: "system" stays global.
    const db1 = createDb();
    seedSpaces(db1, ["dex-memory", "sibling-memory"]);
    const systemFailure: EngramFailureClassification = {
      scope: "system",
      permanence: "transient",
      category: "runtime",
      code: "provider_down",
      reason: "Model provider transport failed globally.",
      remediation: "Check provider health.",
    };
    const adapter1 = createAdapter(["dex-memory", "sibling-memory"], {
      launch: async () => {
        const err = new Error("provider down") as Error & { engramFailure?: EngramFailureClassification };
        err.engramFailure = systemFailure;
        throw err;
      },
    });
    const coordinator1 = new EngramCoordinator({
      db: db1,
      getRuntimeAdapter: () => adapter1,
      startupGraceMs: 0,
      getProviderReadinessDecision: async () => ({ ready: true, provider: "test", reason: null }),
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
      abortAllEngramSessions: vi.fn(),
      now: () => Date.now(),
    });
    coordinators.push(coordinator1);
    const internal1 = coordinator1 as unknown as {
      started: boolean;
      startedAt: number | null;
      dispatchAvailable(): Promise<void>;
    };
    internal1.started = true;
    internal1.startedAt = BASE_TIME;

    const sibling1 = startRunningRun({ coordinator: coordinator1, db: db1, slug: "sibling-memory", now: BASE_TIME });
    enqueueEngram({ slug: "dex-memory", triggerKind: "automatic", reason: "files", priority: 30 }, db1);
    await internal1.dispatchAvailable();

    expect(getEngramRun(sibling1.run.id, db1)?.status).toBe("cancelled");
    expect(getEngramCoordinatorSettings(db1)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + ENGRAM_CIRCUIT_DEFAULT_COOLDOWN_MS,
    });

    // Case 2: mid-launch binding change whose target-local abort fails escalates to global.
    const db2 = createDb();
    seedSpaces(db2, ["dex-memory", "sibling-memory"]);
    const adapter2 = createAdapter(["dex-memory", "sibling-memory"], {
      resolveTargetBinding: vi
        .fn()
        .mockReturnValueOnce(targetBinding("dex-memory", 1))
        .mockReturnValue(targetBinding("dex-memory", 2)),
    });
    const abortAll2 = vi.fn(async (_reason: string, sessionKeys?: ReadonlySet<string>) => {
      if (sessionKeys) {
        throw new Error("abort transport unavailable");
      }
    });
    const coordinator2 = new EngramCoordinator({
      db: db2,
      getRuntimeAdapter: () => adapter2,
      startupGraceMs: 0,
      getProviderReadinessDecision: async () => ({ ready: true, provider: "test", reason: null }),
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
      abortAllEngramSessions: abortAll2,
      now: () => Date.now(),
    });
    coordinators.push(coordinator2);
    const internal2 = coordinator2 as unknown as {
      started: boolean;
      startedAt: number | null;
      dispatchAvailable(): Promise<void>;
    };
    internal2.started = true;
    internal2.startedAt = BASE_TIME;

    const sibling2 = startRunningRun({ coordinator: coordinator2, db: db2, slug: "sibling-memory", now: BASE_TIME });
    enqueueEngram({ slug: "dex-memory", triggerKind: "automatic", reason: "files", priority: 30 }, db2);
    await internal2.dispatchAvailable();

    expect(getEngramRun(sibling2.run.id, db2)?.status).toBe("cancelled");
    expect(getEngramCoordinatorSettings(db2)).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: BASE_TIME + ENGRAM_CIRCUIT_DEFAULT_COOLDOWN_MS,
    });
  });
});
