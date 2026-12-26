import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentTurnUseScope, effectiveTurnUseContext, runInTurnUseScope } from "../agents/turn-use-scope.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { MEMORY_SPACE_BASELINE_VERSION } from "../memory-spaces/provider.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import type { TurnUseContext } from "../sessions/turn-use-context.js";
import { EngramCoordinator } from "./coordinator.js";
import { enqueueEngram, importLegacyEngramSettings } from "./store.js";
import type { EngramLegacyMemorySpace, EngramRuntimeAdapter } from "./types.js";

const SPACE: EngramLegacyMemorySpace = {
  slug: "north-memory",
  title: "North Memory",
  sleepEnabled: true,
  thresholdFiles: 1,
  thresholdMinutes: 60,
};

let db: DatabaseSync | undefined;
let coordinator: EngramCoordinator | undefined;

afterEach(async () => {
  await coordinator?.stop();
  coordinator = undefined;
  db?.close();
  db = undefined;
});

/** A coordinator with one sleep due, whose launch hands `onLaunch` the scope it runs in. */
function coordinatorWithDueSleep(onLaunch: () => void): EngramCoordinator {
  const { DatabaseSync } = requireNodeSqlite();
  db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  importLegacyEngramSettings([SPACE], db);
  enqueueEngram({ slug: SPACE.slug, triggerKind: "automatic", reason: "files", priority: 30 }, db);
  const adapter: EngramRuntimeAdapter = {
    listMemorySpaces: () => [SPACE],
    resolveTargetBinding: (slug) => ({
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
    }),
    maintainBaseline: async (slug) => ({
      version: MEMORY_SPACE_BASELINE_VERSION,
      status: "healthy" as const,
      identity: { id: `memory:${slug}`, bindingVersion: 1, rootFingerprint: `root:${slug}` },
      layout: "modern" as const,
      paths: { system: "system", inbox: "memory/inbox", library: "memory/library" },
      createdDirectories: [],
      code: null,
      reason: null,
    }),
    inspectPending: async () => ({
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: ["inbox:note.md"],
      hasZoneWork: false,
    }),
    launch: async () => {
      onLaunch();
      return { agentRunId: "sleep-run-1" };
    },
    waitForRun: async () => new Promise<{ status: "ok" }>(() => {}),
    injectHealthCheck: async () => ({ inputId: "health:1" }),
    sessionActivityAt: async () => null,
  };
  const created = new EngramCoordinator({
    db,
    getRuntimeAdapter: () => adapter,
    startupGraceMs: 0,
    getProviderReadinessDecision: async () => ({ ready: true, provider: "test", reason: null }),
    getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
    abortAllEngramSessions: vi.fn(),
  });
  const internal = created as unknown as { started: boolean; startedAt: number | null };
  internal.started = true;
  internal.startedAt = Date.now() - 10 * 60_000;
  return created;
}

describe("EngramCoordinator turn-scope isolation", () => {
  it.each([
    { kickedFrom: "default", sleepPool: "g1" },
    { kickedFrom: "g1", sleepPool: "default" },
  ])(
    "pays a sleep's side calls from its own pool ($sleepPool) when a turn on $kickedFrom kicks it",
    async ({ kickedFrom, sleepPool }) => {
      const kicker: TurnUseContext = { unattended: false, outside: true, poolId: kickedFrom };
      const sleep: TurnUseContext = { unattended: true, outside: false, poolId: sleepPool };
      const seen = await new Promise<{ launchedIn?: TurnUseContext; sideCall: TurnUseContext }>((resolve) => {
        coordinator = coordinatorWithDueSleep(() => {
          resolve({
            launchedIn: currentTurnUseScope(),
            // The run enters its own turn, and a side call that names none reads the scope.
            sideCall: runInTurnUseScope(sleep, () => effectiveTurnUseContext(undefined)),
          });
        });
        const started = coordinator;
        runInTurnUseScope(kicker, () => started.kick());
      });

      expect(seen.launchedIn).toBeUndefined();
      expect(seen.sideCall).toEqual(sleep);
    },
  );
});
