import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import {
  MEMORY_SPACE_BASELINE_VERSION,
  MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY,
} from "../memory-spaces/provider.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { getEngramRouteContextWindowTokens } from "./capacity.js";
import { EngramCoordinator } from "./coordinator.js";
import { assertEngramMutationAllowed } from "./mutation-policy.js";
import {
  ENGRAM_BATCH_BASE_MAX_BYTES,
  ENGRAM_BATCH_BASE_MAX_ITEMS,
  ENGRAM_BATCH_MAX_BYTES,
  ENGRAM_BATCH_MAX_ITEMS,
  resolveEngramAdmissionBudget,
  selectEngramAdmissionBatch,
} from "./policy.js";
import {
  getEngramCoordinatorSettings,
  getEngramMemorySettings,
  importLegacyEngramSettings,
  listEngramQueue,
  listEngramRuns,
} from "./store.js";
import type {
  EngramOperatorFaultNotice,
  EngramPendingInboxEntry,
  EngramPendingWork,
  EngramRuntimeAdapter,
  EngramTargetBinding,
} from "./types.js";

const BASE_TIME = Date.parse("2026-12-12T00:00:00.000Z");
const HOUR_MS = 60 * 60_000;
const openDatabases: DatabaseSync[] = [];
const coordinators: EngramCoordinator[] = [];

function createDb(): DatabaseSync {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  openDatabases.push(db);
  return db;
}

function seedSpace(
  db: DatabaseSync,
  slug: string,
  options: {
    thresholdFiles?: number;
    thresholdMinutes?: number;
    initialCleanupPending?: boolean;
  } = {},
): void {
  importLegacyEngramSettings(
    [
      {
        slug,
        title: slug,
        sleepEnabled: true,
        thresholdFiles: options.thresholdFiles ?? 15,
        thresholdMinutes: options.thresholdMinutes ?? 48 * 60,
      },
    ],
    db,
  );
  if (!options.initialCleanupPending) {
    db.prepare("UPDATE engram_memory_settings SET initial_cleanup_pending = 0 WHERE slug = ?").run(slug);
  }
}

function targetBinding(slug: string): EngramTargetBinding {
  return {
    memoryId: `memory:${slug}`,
    bindingVersion: 1,
    rootFingerprint: `root:${slug}:1`,
    workspaceId: `workspace:${slug}`,
    basePath: null,
    foldSourceId: `fold:${slug}`,
    foldProjectSlug: slug,
    foldProjectId: `fold-project:${slug}`,
    foldEndpointUrl: null,
    layout: "two-zone",
    indexedRoot: "memory",
    excludedRoots: [],
    zones: [
      { path: "inbox", policy: "curated" },
      { path: "library", policy: "sharded" },
      { path: "concepts", policy: "curated" },
    ],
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

type CoordinatorInternal = {
  started: boolean;
  startedAt: number | null;
  scanAndQueue(now: number): Promise<void>;
  dispatchAvailable(): Promise<void>;
};

function startCoordinatorForTest(coordinator: EngramCoordinator, startedAt: number): CoordinatorInternal {
  const internal = coordinator as unknown as CoordinatorInternal;
  internal.started = true;
  internal.startedAt = startedAt;
  return internal;
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 30; index += 1) {
    await Promise.resolve();
  }
}

type ActiveSimulatedRun = {
  slug: string;
  sessionKey: string;
  agentRunId: string;
  admittedPending: EngramPendingWork;
  waiter: ReturnType<typeof deferred<{ status: "ok" }>>;
};

function createInboxHarness(params: {
  slug: string;
  entries: EngramPendingInboxEntry[];
  thresholdFiles?: number;
  initialCleanupPending?: boolean;
}) {
  const { slug } = params;
  const inbox = new Map<string, number>(params.entries.map((entry) => [entry.name, entry.sizeBytes]));
  let cleanupMarkerRemaining = Boolean(params.initialCleanupPending);
  let runSeq = 0;
  const launches: ActiveSimulatedRun[] = [];
  const activeRuns = new Map<string, ActiveSimulatedRun>();

  const buildPending = (): EngramPendingWork => {
    const sortedEntries = [...inbox.entries()]
      .map(([name, sizeBytes]) => ({ name, sizeBytes }))
      .toSorted((left, right) => left.name.localeCompare(right.name));
    const pendingKeys = [
      ...sortedEntries.map((entry) => `inbox:${entry.name}`),
      ...(cleanupMarkerRemaining ? [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY] : []),
    ];
    return {
      hasWork: pendingKeys.length > 0,
      inboxFiles: sortedEntries.length,
      pendingKeys,
      hasZoneWork: false,
      inboxEntries: sortedEntries,
    };
  };

  const adapter: EngramRuntimeAdapter = {
    listMemorySpaces: () => [
      {
        slug,
        memoryId: `memory:${slug}`,
        bindingVersion: 1,
        title: slug,
        sleepEnabled: true,
        thresholdFiles: params.thresholdFiles ?? 15,
        thresholdMinutes: 48 * 60,
      },
    ],
    resolveTargetBinding: () => targetBinding(slug),
    maintainBaseline: async () => baselineResult(slug),
    inspectPending: async () => buildPending(),
    launch: async (request) => {
      runSeq += 1;
      const agentRunId = `agent-run:${runSeq}`;
      const run: ActiveSimulatedRun = {
        slug: request.slug,
        sessionKey: request.sessionKey,
        agentRunId,
        admittedPending: request.pending,
        waiter: deferred<{ status: "ok" }>(),
      };
      launches.push(run);
      activeRuns.set(agentRunId, run);
      return { agentRunId };
    },
    waitForRun: async (agentRunId) => {
      const run = activeRuns.get(agentRunId);
      if (!run) {
        return { status: "ok" };
      }
      return await run.waiter.promise;
    },
    injectHealthCheck: async () => ({ inputId: "health:1" }),
    sessionActivityAt: async () => null,
  };

  return {
    inbox,
    launches,
    adapter,
    clearAdmitted(run: ActiveSimulatedRun): string[] {
      const cleared: string[] = [];
      for (const key of run.admittedPending.pendingKeys) {
        if (key.startsWith("inbox:")) {
          const name = key.slice("inbox:".length);
          expect(inbox.delete(name)).toBe(true);
          cleared.push(name);
        } else if (key === MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY) {
          cleanupMarkerRemaining = false;
        }
      }
      return cleared;
    },
  };
}

async function completeSimulatedRun(params: {
  coordinator: EngramCoordinator;
  run: ActiveSimulatedRun;
  cleanupCompleted?: boolean;
}): Promise<void> {
  const { coordinator, run, cleanupCompleted } = params;
  const toolCallId = `complete:${run.agentRunId}`;
  const completion = await coordinator.completeSleep({
    caller: { agentId: "engram", sessionKey: run.sessionKey },
    toolCallId,
    summary: { processed: run.admittedPending.pendingKeys.length },
    ...(cleanupCompleted !== undefined ? { cleanupCompleted } : {}),
  });
  expect(completion.status === "completed" || completion.status === "partial").toBe(true);
  await coordinator.settlePersistedSleepCompletion({
    agentId: "engram",
    sessionKey: run.sessionKey,
    toolCallId,
  });
  run.waiter.resolve({ status: "ok" });
  await flushMicrotasks();
}

function makeInboxEntries(count: number, sizeBytesForIndex: (index: number) => number): EngramPendingInboxEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `note-${String(index + 1).padStart(4, "0")}.md`,
    sizeBytes: sizeBytesForIndex(index),
  }));
}

afterEach(async () => {
  vi.useRealTimers();
  for (const coordinator of coordinators.splice(0)) {
    await coordinator.stop();
  }
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
});

describe("Engram bounded batch admission (T-1212)", () => {
  it("drains a 500-item inbox across multiple partial runs within count and byte caps without re-admitting or parking", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const db = createDb();
    const slug = "large-inbox-memory";
    seedSpace(db, slug, { thresholdFiles: 15 });

    const entries = makeInboxEntries(500, () => 2 * 1024);
    const harness = createInboxHarness({ slug, entries, thresholdFiles: 15 });
    const notices: EngramOperatorFaultNotice[] = [];
    const coordinator = new EngramCoordinator({
      db,
      now: () => Date.now(),
      startupGraceMs: 0,
      getRuntimeAdapter: () => harness.adapter,
      getCapacityDecision: async () => ({ paused: false, provider: "anthropic", reason: null }),
      getProviderReadinessDecision: async () => ({
        ready: true,
        provider: "anthropic",
        reason: null,
      }),
      getContextWindowTokens: () => 1_000_000,
      notifyOperator: (notice) => {
        notices.push(notice);
      },
    });
    coordinators.push(coordinator);

    const internal = startCoordinatorForTest(coordinator, BASE_TIME);
    await internal.scanAndQueue(Date.now());
    await internal.dispatchAvailable();
    await flushMicrotasks();

    const admittedEver = new Set<string>();
    const clearedEver = new Set<string>();
    let batchCount = 0;

    while (harness.launches.length > batchCount) {
      const run = harness.launches[batchCount];
      batchCount += 1;

      const admittedInboxKeys = run.admittedPending.pendingKeys.filter((key) => key.startsWith("inbox:"));
      const admittedBytes = (run.admittedPending.inboxEntries ?? []).reduce((sum, item) => sum + item.sizeBytes, 0);
      expect(admittedInboxKeys.length).toBeGreaterThan(0);
      expect(admittedInboxKeys.length).toBeLessThanOrEqual(ENGRAM_BATCH_MAX_ITEMS);
      expect(admittedBytes).toBeLessThanOrEqual(ENGRAM_BATCH_MAX_BYTES);

      // Cleared items from earlier batches must never be re-admitted.
      for (const key of admittedInboxKeys) {
        expect(admittedEver.has(key)).toBe(false);
        admittedEver.add(key);
      }

      const cleared = harness.clearAdmitted(run);
      for (const name of cleared) {
        clearedEver.add(name);
      }

      vi.setSystemTime(Date.now() + 2 * 60_000);
      await completeSimulatedRun({ coordinator, run });

      const memoryAfter = getEngramMemorySettings(slug, db)!;
      expect(memoryAfter.cooldownUntil).toBeNull();
      expect(memoryAfter.parkSignature).toBeNull();
      expect(memoryAfter.consecutiveParks).toBe(0);
      expect(getEngramCoordinatorSettings(db).consecutiveFailures).toBe(0);

      if (harness.inbox.size > 0) {
        // Advance past the 60-minute start floor so the next queued batch starts.
        vi.setSystemTime(Date.now() + HOUR_MS);
        await internal.dispatchAvailable();
        await flushMicrotasks();
      }
    }

    expect(batchCount).toBe(Math.ceil(500 / ENGRAM_BATCH_MAX_ITEMS));
    expect(harness.inbox.size).toBe(0);
    expect(clearedEver.size).toBe(500);
    expect(notices).toEqual([]);

    const runs = listEngramRuns({ slug, limit: 20 }, db).items;
    expect(runs).toHaveLength(batchCount);
    // Newest first: final run is completed; every earlier batch settled partial.
    expect(runs[0].status).toBe("completed");
    expect(runs[0].pendingAfter).toBe(0);
    for (const earlier of runs.slice(1)) {
      expect(earlier.status).toBe("partial");
      expect((earlier.pendingAfter ?? 0) > 0).toBe(true);
    }
    expect(listEngramQueue({}, db).items).toEqual([]);
  });

  it("caps a 200k run at the item cap and re-queues a tail smaller than thresholdFiles behind the 60-minute floor", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const db = createDb();
    const slug = "item-capped-tail-memory";
    // thresholdFiles is 15; batch 1 admits 25 (at 200k), leaving a tail of 3 (< 15).
    seedSpace(db, slug, { thresholdFiles: 15 });

    const tailEntries = makeInboxEntries(28, () => 2 * 1024);
    const harness = createInboxHarness({ slug, entries: tailEntries, thresholdFiles: 15 });
    const coordinator = new EngramCoordinator({
      db,
      now: () => Date.now(),
      startupGraceMs: 0,
      getRuntimeAdapter: () => harness.adapter,
      getCapacityDecision: async () => ({ paused: false, provider: "anthropic", reason: null }),
      getProviderReadinessDecision: async () => ({
        ready: true,
        provider: "anthropic",
        reason: null,
      }),
      getContextWindowTokens: () => 200_000,
    });
    coordinators.push(coordinator);

    const internal = startCoordinatorForTest(coordinator, BASE_TIME);
    await internal.scanAndQueue(Date.now());
    await internal.dispatchAvailable();
    await flushMicrotasks();

    expect(harness.launches).toHaveLength(1);
    const batch1 = harness.launches[0];
    expect(batch1.admittedPending.pendingKeys).toHaveLength(ENGRAM_BATCH_BASE_MAX_ITEMS);
    expect(batch1.admittedPending.totalPendingInboxFiles).toBe(28);
    harness.clearAdmitted(batch1);
    expect(harness.inbox.size).toBe(3);

    vi.setSystemTime(BASE_TIME + 5 * 60_000);
    await completeSimulatedRun({ coordinator, run: batch1 });

    // Tail of 3 (< thresholdFiles = 15) must still be queued, respecting the 60-min floor from batch 1's start.
    const queuedAfterBatch1 = listEngramQueue({}, db).items;
    expect(queuedAfterBatch1).toHaveLength(1);
    expect(queuedAfterBatch1[0].slug).toBe(slug);
    expect(queuedAfterBatch1[0].status).toBe("queued");
    expect(queuedAfterBatch1[0].notBeforeAt).toBe(BASE_TIME + HOUR_MS);

    // 30 minutes after start: still inside the 60-minute start floor, so batch 2 must NOT start.
    vi.setSystemTime(BASE_TIME + 30 * 60_000);
    await internal.dispatchAvailable();
    await flushMicrotasks();
    expect(harness.launches).toHaveLength(1);

    // 60 minutes after start: floor has elapsed, batch 2 starts and drains the final 3 items.
    vi.setSystemTime(BASE_TIME + HOUR_MS);
    await internal.dispatchAvailable();
    await flushMicrotasks();
    expect(harness.launches).toHaveLength(2);
    const batch2 = harness.launches[1];
    expect(batch2.admittedPending.pendingKeys).toHaveLength(3);
    harness.clearAdmitted(batch2);

    vi.setSystemTime(BASE_TIME + HOUR_MS + 60_000);
    await completeSimulatedRun({ coordinator, run: batch2 });

    expect(harness.inbox.size).toBe(0);
    expect(listEngramQueue({}, db).items).toEqual([]);
    const runs = listEngramRuns({ slug, limit: 10 }, db).items;
    expect(runs.map((run) => run.status)).toEqual(["completed", "partial"]);
    expect(getEngramMemorySettings(slug, db)!.consecutiveParks).toBe(0);
  });

  it("bounds a batch by bytes when files are large and always admits at least one oversized file", () => {
    const budget200k = resolveEngramAdmissionBudget(200_000);
    expect(budget200k.maxItems).toBe(ENGRAM_BATCH_BASE_MAX_ITEMS);
    expect(budget200k.maxBytes).toBe(ENGRAM_BATCH_BASE_MAX_BYTES);

    // 20 files x 32 KiB = 640 KiB -> 128 KiB byte cap admits only 4 files (< 25 item cap).
    const largeEntries = makeInboxEntries(20, () => 32 * 1024);
    const byteBounded = selectEngramAdmissionBatch(
      {
        hasWork: true,
        inboxFiles: largeEntries.length,
        pendingKeys: largeEntries.map((entry) => `inbox:${entry.name}`),
        hasZoneWork: false,
        inboxEntries: largeEntries,
      },
      budget200k,
    );
    expect(byteBounded.truncated).toBe(true);
    expect(byteBounded.admittedOrdinaryItems).toBe(4);
    expect(byteBounded.admittedBytes).toBe(128 * 1024);

    // Single 512 KiB file exceeds 128 KiB byte cap -> still admitted alone so the Space never wedges.
    const hugeEntries: EngramPendingInboxEntry[] = [
      { name: "001-huge.md", sizeBytes: 512 * 1024 },
      { name: "002-small.md", sizeBytes: 1024 },
    ];
    const hugeBatch = selectEngramAdmissionBatch(
      {
        hasWork: true,
        inboxFiles: hugeEntries.length,
        pendingKeys: [
          ...hugeEntries.map((entry) => `inbox:${entry.name}`),
          MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY,
        ],
        hasZoneWork: false,
        inboxEntries: hugeEntries,
      },
      budget200k,
    );
    expect(hugeBatch.truncated).toBe(true);
    expect(hugeBatch.pending.pendingKeys).toEqual(["inbox:001-huge.md", MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY]);
  });

  it("respects a smaller fallback model's context window when sizing the admitted batch", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const db = createDb();
    const slug = "fallback-window-memory";
    seedSpace(db, slug, { thresholdFiles: 15 });

    const effectiveWindow = getEngramRouteContextWindowTokens({
      loadConfig: () => ({}) as never,
      resolveRoute: () => ({
        primary: { provider: "anthropic", model: "claude-opus-5-5" },
        fallbacks: ["anthropic/claude-sonnet-4-5"],
        source: "default",
      }),
      resolveContextTokensForModel: ({ model }) => (model === "claude-opus-5-5" ? 1_000_000 : 200_000),
    });
    expect(effectiveWindow).toBe(200_000);

    const entries = makeInboxEntries(80, () => 1024);
    const harness = createInboxHarness({ slug, entries, thresholdFiles: 15 });
    const coordinator = new EngramCoordinator({
      db,
      now: () => Date.now(),
      startupGraceMs: 0,
      getRuntimeAdapter: () => harness.adapter,
      getCapacityDecision: async () => ({ paused: false, provider: "anthropic", reason: null }),
      getProviderReadinessDecision: async () => ({
        ready: true,
        provider: "anthropic",
        reason: null,
      }),
      getContextWindowTokens: () => effectiveWindow,
    });
    coordinators.push(coordinator);

    const internal = startCoordinatorForTest(coordinator, BASE_TIME);
    await internal.scanAndQueue(Date.now());
    await internal.dispatchAvailable();
    await flushMicrotasks();

    expect(harness.launches).toHaveLength(1);
    // 1M primary would allow 75 items, but the 200k fallback clamps the batch to 25.
    expect(harness.launches[0].admittedPending.pendingKeys).toHaveLength(ENGRAM_BATCH_BASE_MAX_ITEMS);
  });

  it("caps a coordinator run by estimated bytes when large inbox files stay below the item cap", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const db = createDb();
    const slug = "byte-cap-coordinator-memory";
    seedSpace(db, slug, { thresholdFiles: 1 });

    // 10 files x 32 KiB = 320 KiB -> on 200k (maxItems=25, maxBytes=128 KiB), byte cap limits batch 1 to 4 items.
    const entries = makeInboxEntries(10, () => 32 * 1024);
    const harness = createInboxHarness({ slug, entries, thresholdFiles: 1 });
    const coordinator = new EngramCoordinator({
      db,
      now: () => Date.now(),
      startupGraceMs: 0,
      getRuntimeAdapter: () => harness.adapter,
      getCapacityDecision: async () => ({ paused: false, provider: "anthropic", reason: null }),
      getProviderReadinessDecision: async () => ({
        ready: true,
        provider: "anthropic",
        reason: null,
      }),
      getContextWindowTokens: () => 200_000,
    });
    coordinators.push(coordinator);

    const internal = startCoordinatorForTest(coordinator, BASE_TIME);
    await internal.scanAndQueue(Date.now());
    await internal.dispatchAvailable();
    await flushMicrotasks();

    expect(harness.launches).toHaveLength(1);
    expect(harness.launches[0].admittedPending.pendingKeys).toHaveLength(4);
    const batchBytes = (harness.launches[0].admittedPending.inboxEntries ?? []).reduce(
      (sum, entry) => sum + entry.sizeBytes,
      0,
    );
    expect(batchBytes).toBe(ENGRAM_BATCH_BASE_MAX_BYTES);
  });

  it("forbids mutating unadmitted or new inbox files, moving into the inbox, or bypassing via case variants", () => {
    const bindingWithWildcard: EngramTargetBinding = {
      ...targetBinding("large-inbox-memory"),
      zones: [
        { path: "*", policy: "curated" },
        { path: "inbox", policy: "curated" },
        { path: "library", policy: "sharded" },
        { path: "concepts", policy: "curated" },
      ],
    };
    const activeTarget = {
      slug: "large-inbox-memory",
      sessionKey: "agent:engram:sleep:large-inbox-memory:queue-1",
      targetBinding: bindingWithWildcard,
      pendingSnapshot: ["inbox:admitted.md"],
    };

    // Admitted inbox item may be written, edited, deleted, or moved out to library.
    expect(() =>
      assertEngramMutationAllowed(activeTarget, {
        kind: "write",
        path: "memory/inbox/admitted.md",
      }),
    ).not.toThrow();
    expect(() =>
      assertEngramMutationAllowed(activeTarget, {
        kind: "edit",
        path: "memory/inbox/admitted.md",
      }),
    ).not.toThrow();
    expect(() =>
      assertEngramMutationAllowed(activeTarget, {
        kind: "delete",
        path: "memory/inbox/admitted.md",
      }),
    ).not.toThrow();
    expect(() =>
      assertEngramMutationAllowed(activeTarget, {
        kind: "move",
        path: "memory/inbox/admitted.md",
        destinationPath: "memory/library/inbox/001/admitted.md",
      }),
    ).not.toThrow();

    // Deferred/unadmitted inbox item cannot be written, edited, deleted, or moved.
    for (const kind of ["write", "edit", "delete"] as const) {
      expect(() =>
        assertEngramMutationAllowed(activeTarget, {
          kind,
          path: "memory/inbox/deferred.md",
        }),
      ).toThrow("engram_mutation_outside_sleep_policy:memory/inbox/deferred.md");
    }
    expect(() =>
      assertEngramMutationAllowed(activeTarget, {
        kind: "write",
        path: "memory/inbox/new-item.md",
      }),
    ).toThrow("engram_mutation_outside_sleep_policy:memory/inbox/new-item.md");
    expect(() =>
      assertEngramMutationAllowed(activeTarget, {
        kind: "move",
        path: "memory/inbox/deferred.md",
        destinationPath: "memory/library/inbox/001/deferred.md",
      }),
    ).toThrow("engram_mutation_outside_sleep_policy:memory/inbox/deferred.md");

    // Moving another file into the inbox (which could clobber a deferred item) is also refused.
    expect(() =>
      assertEngramMutationAllowed(activeTarget, {
        kind: "move",
        path: "memory/concepts/note.md",
        destinationPath: "memory/inbox/deferred.md",
      }),
    ).toThrow("engram_mutation_outside_sleep_policy:memory/inbox/deferred.md");

    // Case variants of inbox/ (or admitted filename) must fail closed even under a curated '*' zone.
    for (const kind of ["write", "edit", "delete"] as const) {
      expect(() =>
        assertEngramMutationAllowed(activeTarget, {
          kind,
          path: "memory/Inbox/deferred.md",
        }),
      ).toThrow("engram_mutation_outside_sleep_policy:memory/Inbox/deferred.md");
      expect(() =>
        assertEngramMutationAllowed(activeTarget, {
          kind,
          path: "memory/Inbox/admitted.md",
        }),
      ).toThrow("engram_mutation_outside_sleep_policy:memory/Inbox/admitted.md");
      expect(() =>
        assertEngramMutationAllowed(activeTarget, {
          kind,
          path: "memory/inbox/ADMITTED.md",
        }),
      ).toThrow("engram_mutation_outside_sleep_policy:memory/inbox/ADMITTED.md");
    }
    expect(() =>
      assertEngramMutationAllowed(activeTarget, {
        kind: "move",
        path: "memory/INBOX/deferred.md",
        destinationPath: "memory/concepts/x.md",
      }),
    ).toThrow("engram_mutation_outside_sleep_policy:memory/INBOX/deferred.md");
    expect(() =>
      assertEngramMutationAllowed(activeTarget, {
        kind: "move",
        path: "memory/concepts/note.md",
        destinationPath: "memory/INBOX/new.md",
      }),
    ).toThrow("engram_mutation_outside_sleep_policy:memory/INBOX/new.md");
    expect(() =>
      assertEngramMutationAllowed(activeTarget, {
        kind: "delete-directory",
        path: "memory/Inbox",
      }),
    ).toThrow("engram_mutation_outside_sleep_policy:memory/Inbox");
  });
});
