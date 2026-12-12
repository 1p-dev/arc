import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext, GatewayRequestOptions } from "../gateway/server-methods/types.js";
import {
  __testing as serverPluginsTesting,
  setFallbackGatewayContext,
  setFallbackGatewayContextResolver,
} from "../gateway/server-plugins.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { MEMORY_SPACE_BASELINE_VERSION } from "../memory-spaces/provider.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
  type PluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { EngramCoordinator } from "./coordinator.js";
import { enqueueEngram, getEngramCoordinatorSettings, importLegacyEngramSettings, listEngramQueue } from "./store.js";
import type { EngramRuntimeAdapter, EngramTargetBinding } from "./types.js";

const openDatabases: DatabaseSync[] = [];
const coordinators: EngramCoordinator[] = [];

function createDb(): DatabaseSync {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  openDatabases.push(db);
  return db;
}

function createFallbackContext(idempotencyKey: string): GatewayRequestContext {
  const dedupe = new Map<
    string,
    { ts: number; ok: boolean; payload?: unknown; error?: { code: string; message: string } }
  >();
  dedupe.set(`agent:${idempotencyKey}`, {
    ts: Date.now(),
    ok: true,
    payload: { runId: idempotencyKey, status: "accepted" },
  });
  return {
    chatAbortControllers: new Map(),
    dedupe,
    logGateway: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
  } as unknown as GatewayRequestContext;
}

function createNodeScope(context: GatewayRequestContext): PluginRuntimeGatewayRequestScope {
  return {
    context,
    client: {
      connect: {
        role: "node",
        scopes: [],
      },
    } as unknown as GatewayRequestOptions["client"],
    isWebchatConnect: () => false,
  };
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

function baselineResult(slug: string) {
  return {
    version: MEMORY_SPACE_BASELINE_VERSION,
    status: "healthy" as const,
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
    createdDirectories: [],
    code: null,
    reason: null,
  };
}

afterEach(async () => {
  for (const coordinator of coordinators.splice(0)) {
    await coordinator.stop();
  }
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
  setFallbackGatewayContextResolver(() => undefined);
});

describe("EngramCoordinator request-scope isolation (T-1211)", () => {
  it("runs a node-kicked Engram launch outside the caller's role: node scope", async () => {
    const runId = "engram-node-kick-run-1";
    const context = createFallbackContext(runId);
    setFallbackGatewayContext(context);
    const nodeScope = createNodeScope(context);

    // Negative control: direct agent dispatch inside role: node is still refused.
    await expect(
      withPluginRuntimeGatewayRequestScope(nodeScope, () =>
        serverPluginsTesting.dispatchGatewayMethod("agent", {
          message: "sleep",
          idempotencyKey: runId,
        }),
      ),
    ).rejects.toThrow("unauthorized role: node");

    const db = createDb();
    importLegacyEngramSettings(
      [
        {
          slug: "dex-memory",
          title: "Dex Memory",
          sleepEnabled: true,
          thresholdFiles: 1,
          thresholdMinutes: 60,
        },
      ],
      db,
    );
    enqueueEngram({ slug: "dex-memory", triggerKind: "automatic", reason: "files", priority: 30 }, db);

    const seenScopes: Array<PluginRuntimeGatewayRequestScope | undefined> = [];
    const launchErrors: unknown[] = [];
    let resolveNodeLaunch!: () => void;
    const nodeLaunchSettled = new Promise<void>((resolve) => {
      resolveNodeLaunch = resolve;
    });

    const adapter: EngramRuntimeAdapter = {
      listMemorySpaces: () => [
        {
          slug: "dex-memory",
          title: "Dex Memory",
          sleepEnabled: true,
          thresholdFiles: 1,
          thresholdMinutes: 60,
        },
      ],
      resolveTargetBinding: (slug) => targetBinding(slug),
      maintainBaseline: async (slug) => baselineResult(slug),
      inspectPending: async () => ({
        hasWork: true,
        inboxFiles: 1,
        pendingKeys: ["inbox:dex.md"],
        hasZoneWork: false,
      }),
      launch: async () => {
        seenScopes.push(getPluginRuntimeGatewayRequestScope());
        try {
          // Exact gateway dispatch path used by runtime.subagent.run in runtime-adapter.ts.
          const payload = await serverPluginsTesting.dispatchGatewayMethod<{ runId: string }>("agent", {
            message: "sleep",
            idempotencyKey: runId,
          });
          return { agentRunId: payload.runId };
        } catch (error) {
          launchErrors.push(error);
          throw error;
        } finally {
          resolveNodeLaunch();
        }
      },
      waitForRun: async () => new Promise<{ status: "ok" }>(() => {}),
      injectHealthCheck: async () => ({ inputId: "health:1" }),
      sessionActivityAt: async () => null,
    };

    const coordinator = new EngramCoordinator({
      db,
      getRuntimeAdapter: () => adapter,
      startupGraceMs: 0,
      getProviderReadinessDecision: async () => ({ ready: true, provider: "test", reason: null }),
      getCapacityDecision: async () => ({ paused: false, provider: "test", reason: null }),
      abortAllEngramSessions: vi.fn(),
    });
    coordinators.push(coordinator);

    const internal = coordinator as unknown as {
      started: boolean;
      startedAt: number | null;
      tickInFlight: Promise<void> | null;
    };
    internal.started = true;
    internal.startedAt = Date.now() - 10 * 60_000;

    withPluginRuntimeGatewayRequestScope(nodeScope, () => {
      coordinator.kick();
    });

    await nodeLaunchSettled;
    if (internal.tickInFlight) {
      await internal.tickInFlight;
    }

    expect(launchErrors).toEqual([]);
    expect(seenScopes).toEqual([undefined]);
    expect(listEngramQueue({}, db).items).toContainEqual(
      expect.objectContaining({ slug: "dex-memory", status: "running", agentRunId: runId }),
    );
    expect(getEngramCoordinatorSettings(db)).toMatchObject({
      consecutiveFailures: 0,
      cooldownUntil: null,
    });
  });
});
