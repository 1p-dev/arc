import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../logging/logger.js";
import {
  MEMORY_SPACE_BASELINE_VERSION,
  type MemorySpaceProvider,
  type MemorySpaceSnapshot,
} from "../memory-spaces/provider.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { EngramCoordinator } from "./coordinator.js";
import {
  enqueueEngram,
  getEngramCoordinatorSettings,
  getEngramMemorySettings,
  getEngramRun,
  importLegacyEngramSettings,
  listEngramQueue,
  listEngramRuns,
} from "./store.js";
import { targetBindingFromMemorySpaceSnapshot } from "./target-binding.js";
import type {
  EngramOperatorFaultNotice,
  EngramPendingWork,
  EngramRuntimeAdapter,
  EngramTargetBinding,
} from "./types.js";
import { createEngramWorkspaceWriteFileTool } from "./workspace-tools.js";

type WaitResult = {
  status: "ok" | "error" | "timeout";
  error?: string;
  waitExpired?: boolean;
};

type AbortSessionsFn = (reason: string, sessionKeys?: ReadonlySet<string>) => void | Promise<void>;

type CoordinatorInternals = {
  started: boolean;
  startedAt: number | null;
  dispatchAvailable(): Promise<void>;
};

const BASE_TIME = Date.parse("2026-12-29T08:00:00.000Z");
const openDatabases: DatabaseSync[] = [];
const coordinators: EngramCoordinator[] = [];
const logRecords: string[] = [];
let unregisterLog = () => {};
let logDirectory = "";

function createDb(): DatabaseSync {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(":memory:");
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
    })),
    db,
  );
  const markEstablished = db.prepare("UPDATE engram_memory_settings SET initial_cleanup_pending = 0 WHERE slug = ?");
  for (const slug of slugs) {
    markEstablished.run(slug);
  }
}

function spaceSnapshot(slug: string): MemorySpaceSnapshot {
  return {
    id: `memory:${slug}`,
    bindingVersion: 1,
    slug,
    title: slug,
    kind: "shared",
    ownerAgentId: null,
    audience: "internal",
    purpose: null,
    summary: null,
    categories: [],
    projectAssociations: [],
    globallyAvailable: false,
    createdAt: "2026-12-29T00:00:00.000Z",
    identity: {
      id: `memory:${slug}`,
      bindingVersion: 1,
      rootFingerprint: `root:${slug}:1`,
    },
    workspace: {
      id: `workspace:${slug}`,
      basePath: null,
      canonicalRoot: `/memory/${slug}`,
    },
    layout: "two-zone",
    indexedRoot: "memory",
    nestedRoots: [],
    zones: [
      { path: "inbox", policy: "curated", mount: null },
      { path: "concepts", policy: "curated", mount: null },
    ],
    contracts: {
      readme: `# ${slug}\n`,
      summary: null,
      read: "read",
      write: "write",
      notes: null,
      writeSkill: null,
    },
    fold: {
      sourceId: `fold:${slug}`,
      projectSlug: slug,
      projectId: `fold-project:${slug}`,
      endpointUrl: null,
    },
    pending: {
      hasWork: true,
      inboxPath: "memory/inbox",
      inboxFiles: 1,
      inboxEntries: [{ name: `${slug}.md`, sizeBytes: 64 }],
      organizeOnce: [],
      pendingKeys: [`inbox:${slug}.md`],
    },
  };
}

function targetBinding(slug: string): EngramTargetBinding {
  return targetBindingFromMemorySpaceSnapshot(spaceSnapshot(slug));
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

function createHarness(params: { slugs: readonly string[]; abortAllEngramSessions?: AbortSessionsFn }) {
  const db = createDb();
  seedSpaces(db, params.slugs);
  const notices: EngramOperatorFaultNotice[] = [];
  const waitResolvers = new Map<string, (result: WaitResult) => void>();
  const launchedRunIds = new Map<string, string>();
  const defaultAbort: AbortSessionsFn = () => {};
  const abortAll = vi.fn<AbortSessionsFn>(params.abortAllEngramSessions ?? defaultAbort);

  const adapter: EngramRuntimeAdapter = {
    listMemorySpaces: () =>
      params.slugs.map((slug) => ({
        slug,
        memoryId: `memory:${slug}`,
        bindingVersion: 1,
        title: slug,
        sleepEnabled: true,
        thresholdFiles: 1,
        thresholdMinutes: 60,
      })),
    resolveTargetBinding: (slug) => targetBinding(slug),
    maintainBaseline: (slug) => baselineResult(slug),
    inspectPending: (slug): EngramPendingWork => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: [`inbox:${slug}.md`],
      hasZoneWork: false,
    }),
    launch: (request) => {
      const agentRunId = `agent-run:${request.slug}`;
      launchedRunIds.set(request.slug, agentRunId);
      return Promise.resolve({ agentRunId });
    },
    waitForRun: (agentRunId) =>
      new Promise<WaitResult>((resolve) => {
        waitResolvers.set(agentRunId, resolve);
      }),
    injectHealthCheck: () => Promise.resolve({ inputId: "health:1" }),
    sessionActivityAt: () => Promise.resolve(null),
  };

  const coordinator = new EngramCoordinator({
    db,
    getRuntimeAdapter: () => adapter,
    startupGraceMs: 0,
    getProviderReadinessDecision: () => Promise.resolve({ ready: true, provider: "test", reason: null }),
    getCapacityDecision: () => Promise.resolve({ paused: false, provider: "test", reason: null }),
    abortAllEngramSessions: abortAll,
    notifyOperator: (notice) => {
      notices.push(notice);
    },
    now: () => Date.now(),
  });
  coordinators.push(coordinator);

  const internal = coordinator as unknown as CoordinatorInternals;
  internal.started = true;
  internal.startedAt = BASE_TIME;

  return { db, coordinator, internal, notices, abortAll, waitResolvers, launchedRunIds };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

beforeAll(() => {
  logDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "engram-delete-memory-log-"));
  setLoggerOverride({ level: "info", file: path.join(logDirectory, "gateway.log") });
  unregisterLog = registerLogTransport((record) => {
    logRecords.push(JSON.stringify(record));
  });
});

afterAll(() => {
  unregisterLog();
  setLoggerOverride(null);
  resetLogger();
  fs.rmSync(logDirectory, { recursive: true, force: true });
});

beforeEach(() => {
  logRecords.length = 0;
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME);
});

afterEach(async () => {
  for (const coordinator of coordinators.splice(0)) {
    await coordinator.stop();
  }
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
  vi.useRealTimers();
});

describe("EngramCoordinator.deleteMemory", () => {
  it("cancels a running sleep without pausing sibling spaces or raising a fault alert", async () => {
    let settingsAtAbort: ReturnType<typeof getEngramMemorySettings> | undefined;
    let queueSlugsAtAbort: string[] = [];

    const { db, coordinator, internal, notices, abortAll, waitResolvers, launchedRunIds } = createHarness({
      slugs: ["alpha", "beta"],
      abortAllEngramSessions: async (_reason, sessionKeys) => {
        if (!sessionKeys) {
          return;
        }
        settingsAtAbort = getEngramMemorySettings("alpha", db);
        queueSlugsAtAbort = listEngramQueue({}, db).items.map((item) => item.slug);
        const alphaRunId = launchedRunIds.get("alpha");
        if (alphaRunId) {
          waitResolvers.get(alphaRunId)?.({ status: "timeout", waitExpired: false });
        }
        await Promise.resolve();
      },
    });

    enqueueEngram({ slug: "alpha", triggerKind: "automatic", reason: "files", priority: 30 }, db);
    enqueueEngram({ slug: "beta", triggerKind: "automatic", reason: "files", priority: 20 }, db);
    await internal.dispatchAvailable();

    const queue = listEngramQueue({}, db).items;
    const alphaItem = queue.find((item) => item.slug === "alpha");
    const betaItem = queue.find((item) => item.slug === "beta");
    expect(alphaItem?.status).toBe("running");
    expect(betaItem?.status).toBe("running");
    if (!alphaItem?.sessionKey || !betaItem) {
      throw new Error("expected running queue items for alpha and beta");
    }

    const lease = coordinator.beginOperation({ agentId: "engram", sessionKey: alphaItem.sessionKey });
    const result = await coordinator.deleteMemory("alpha");
    await flushMicrotasks();

    expect(result).toEqual({
      slug: "alpha",
      memorySettingsDeleted: true,
      queueItemSettled: true,
      cancelledRunId: alphaItem.id,
    });
    expect(settingsAtAbort).toBeNull();
    expect(queueSlugsAtAbort).toEqual(["beta"]);
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(abortAll).toHaveBeenCalledWith("The Memory Space was deleted.", new Set([alphaItem.sessionKey]));
    expect(getEngramMemorySettings("alpha", db)).toBeNull();
    expect(getEngramRun(alphaItem.id, db)).toMatchObject({
      status: "cancelled",
      finishedAt: BASE_TIME,
    });
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
      circuitDisabledAt: null,
    });
    expect(listEngramQueue({}, db).items.map((item) => ({ slug: item.slug, status: item.status }))).toEqual([
      { slug: "beta", status: "running" },
    ]);
    expect(getEngramRun(betaItem.id, db)?.status).toBe("running");
    expect(getEngramMemorySettings("beta", db)).not.toBeNull();
    expect(notices).toEqual([]);
    await expect(coordinator.assertOperationActive(lease.id)).rejects.toThrow("engram_operation_lease_revoked");
  });

  it("logs a warning and still removes the space when aborting its running session fails", async () => {
    const { db, coordinator, internal, notices, abortAll, waitResolvers, launchedRunIds } = createHarness({
      slugs: ["alpha", "beta"],
      abortAllEngramSessions: (_reason, sessionKeys) => {
        if (!sessionKeys) {
          return;
        }
        const alphaRunId = launchedRunIds.get("alpha");
        if (alphaRunId) {
          waitResolvers.get(alphaRunId)?.({ status: "error", error: "aborted" });
        }
        return Promise.reject(new Error("abort transport unavailable"));
      },
    });

    enqueueEngram({ slug: "alpha", triggerKind: "automatic", reason: "files", priority: 30 }, db);
    enqueueEngram({ slug: "beta", triggerKind: "automatic", reason: "files", priority: 20 }, db);
    await internal.dispatchAvailable();

    const alphaItem = listEngramQueue({}, db).items.find((item) => item.slug === "alpha");
    const betaItem = listEngramQueue({}, db).items.find((item) => item.slug === "beta");
    if (!alphaItem?.sessionKey || !betaItem) {
      throw new Error("expected running queue items for alpha and beta");
    }

    const result = await coordinator.deleteMemory("alpha");
    await flushMicrotasks();

    expect(result).toEqual({
      slug: "alpha",
      memorySettingsDeleted: true,
      queueItemSettled: true,
      cancelledRunId: alphaItem.id,
    });
    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(getEngramMemorySettings("alpha", db)).toBeNull();
    expect(getEngramRun(alphaItem.id, db)?.status).toBe("cancelled");
    expect(getEngramRun(betaItem.id, db)?.status).toBe("running");
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
      circuitDisabledAt: null,
    });
    expect(notices).toEqual([]);
    expect(
      logRecords.some(
        (line) =>
          line.includes("failed to abort deleted Memory Space sessions for alpha") &&
          line.includes("abort transport unavailable"),
      ),
    ).toBe(true);
  });

  it("still aborts the live session and revokes its lease when removing the database rows fails", async () => {
    const { db, coordinator, internal, abortAll } = createHarness({
      slugs: ["alpha"],
    });

    enqueueEngram({ slug: "alpha", triggerKind: "automatic", reason: "files", priority: 30 }, db);
    await internal.dispatchAvailable();

    const alphaItem = listEngramQueue({}, db).items.find((item) => item.slug === "alpha");
    if (!alphaItem?.sessionKey) {
      throw new Error("expected running queue item for alpha");
    }
    const lease = coordinator.beginOperation({ agentId: "engram", sessionKey: alphaItem.sessionKey });
    db.prepare("DELETE FROM engram_runs WHERE queue_id = ?").run(alphaItem.id);

    await expect(coordinator.deleteMemory("alpha")).rejects.toThrow("engram_active_run_missing");

    expect(abortAll).toHaveBeenCalledTimes(1);
    expect(abortAll).toHaveBeenCalledWith("The Memory Space was deleted.", new Set([alphaItem.sessionKey]));
    expect(getEngramMemorySettings("alpha", db)).not.toBeNull();
    await expect(coordinator.assertOperationActive(lease.id)).rejects.toThrow("engram_operation_lease_revoked");

    // Clean up the intentionally broken queue row before coordinator.stop() runs in afterEach.
    db.prepare("DELETE FROM engram_queue WHERE id = ?").run(alphaItem.id);
  });

  it("removes idle and queued spaces without aborting any session", async () => {
    const { db, coordinator, notices, abortAll } = createHarness({
      slugs: ["idle-space", "queued-space", "other-space"],
    });

    const queued = enqueueEngram({ slug: "queued-space", triggerKind: "automatic", reason: "files", priority: 20 }, db);

    const idleResult = await coordinator.deleteMemory("idle-space");
    const queuedResult = await coordinator.deleteMemory("queued-space");

    expect(idleResult).toEqual({
      slug: "idle-space",
      memorySettingsDeleted: true,
      queueItemSettled: false,
      cancelledRunId: null,
    });
    expect(queuedResult).toMatchObject({
      slug: "queued-space",
      memorySettingsDeleted: true,
      queueItemSettled: true,
    });
    expect(queuedResult.cancelledRunId).toBe(`engram-cancel:${queued.id}`);
    expect(abortAll).not.toHaveBeenCalled();
    expect(getEngramMemorySettings("idle-space", db)).toBeNull();
    expect(getEngramMemorySettings("queued-space", db)).toBeNull();
    expect(getEngramMemorySettings("other-space", db)).not.toBeNull();
    expect(listEngramQueue({}, db).items).toEqual([]);
    expect(listEngramRuns({ slug: "queued-space" }, db).items).toMatchObject([
      {
        id: `engram-cancel:${queued.id}`,
        queueId: queued.id,
        slug: "queued-space",
        status: "cancelled",
      },
    ]);
    expect(notices).toEqual([]);
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
      circuitDisabledAt: null,
    });
  });

  it("refuses a write that was waiting on its snapshot read when the space is removed", async () => {
    const { db, coordinator, internal, notices } = createHarness({
      slugs: ["alpha"],
    });

    enqueueEngram({ slug: "alpha", triggerKind: "automatic", reason: "files", priority: 30 }, db);
    await internal.dispatchAvailable();

    const alphaItem = listEngramQueue({}, db).items.find((item) => item.slug === "alpha");
    if (!alphaItem?.sessionKey) {
      throw new Error("expected running queue item for alpha");
    }

    const alphaSnapshot = spaceSnapshot("alpha");
    const committedWrites: string[] = [];
    let holdSnapshotInBeforeCommit = false;
    let snapshotEnteredResolve: (() => void) | undefined;
    const snapshotEntered = new Promise<void>((resolve) => {
      snapshotEnteredResolve = resolve;
    });
    let releaseSnapshot: ((value: MemorySpaceSnapshot) => void) | undefined;

    const unused = () => {
      throw new Error("unexpected provider call");
    };
    const provider: MemorySpaceProvider = {
      listSpaces: unused,
      getSnapshot: () => {
        if (holdSnapshotInBeforeCommit) {
          snapshotEnteredResolve?.();
          return new Promise<MemorySpaceSnapshot>((resolve) => {
            releaseSnapshot = resolve;
          });
        }
        return Promise.resolve(alphaSnapshot);
      },
      inspectPending: unused,
      searchContext: unused,
      files: {
        list: unused,
        search: unused,
        read: unused,
        write: async (input) => {
          holdSnapshotInBeforeCommit = true;
          try {
            await input.beforeCommit?.();
          } finally {
            holdSnapshotInBeforeCommit = false;
          }
          committedWrites.push(input.path);
          return { path: input.path, size: input.content.length };
        },
        edit: unused,
        move: unused,
        delete: unused,
        createDirectory: unused,
        deleteDirectory: unused,
      },
    };

    const writeTool = createEngramWorkspaceWriteFileTool(
      { agentId: "engram", sessionKey: alphaItem.sessionKey },
      {
        getCoordinator: () => coordinator,
        getProvider: () => provider,
        notifyFold: () => Promise.resolve(),
      },
    );

    const writePromise = writeTool.execute("write-1", {
      path: "memory/concepts/note.md",
      content: "must not land",
    });
    await snapshotEntered;

    const deletion = await coordinator.deleteMemory("alpha");
    if (!releaseSnapshot) {
      throw new Error("expected held beforeCommit snapshot read");
    }
    releaseSnapshot(alphaSnapshot);

    const writeResult = await writePromise;
    await flushMicrotasks();

    expect(deletion).toEqual({
      slug: "alpha",
      memorySettingsDeleted: true,
      queueItemSettled: true,
      cancelledRunId: alphaItem.id,
    });
    expect(writeResult.details).toEqual({
      error: "engram_target_unavailable",
      message: "engram_operation_lease_revoked",
    });
    expect(committedWrites).toEqual([]);
    expect(getEngramMemorySettings("alpha", db)).toBeNull();
    expect(getEngramRun(alphaItem.id, db)?.status).toBe("cancelled");
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
      circuitDisabledAt: null,
    });
    expect(notices).toEqual([]);
  });
});
