import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BROKERED_PENDING_TAG } from "../connections/brokered/bundle.js";
import { serializeGoogleWorkspaceOAuthBundle } from "../connections/google-workspace-oauth.js";
import { createConnectionService } from "../connections/service.js";
import { FLOWDOWN_VAULT_BINDINGS_ENV } from "../flowdown/runtime/artifact-runner.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { StaticVaultKeyProvider } from "../vault/key-provider.js";
import { VaultAccessDeniedError, VaultService } from "../vault/service.js";
import { VaultStore } from "../vault/store.js";
import type { VaultAuthorizationContext } from "../vault/types.js";
import {
  BACKFILL_FLOW_CONNECTION_GRANTS_ID,
  createBackfillFlowConnectionGrantsMigration,
} from "./2026-12-23-backfill-flow-connection-grants.js";
import {
  clearPlayerOneMigrationMarkersIntroducedAfter,
  PLAYER_ONE_MIGRATIONS,
  playerOneMigrationDeferredKey,
  playerOneMigrationMarkerKey,
  preparePlayerOneMigrations,
  runPlayerOneMigrations,
} from "./index.js";
import type { PlayerOneMigration, PlayerOneMigrationLogger } from "./types.js";

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
const ownershipStore = globalThis as Record<PropertyKey, unknown>;

const silentLog: PlayerOneMigrationLogger = { info: () => {}, warn: () => {} };

const operatorContext = (projectId: string): VaultAuthorizationContext => ({
  principalType: "operator",
  principalId: "operator-test",
  projectId,
  consumer: "vault-ui",
  purpose: "test setup",
  operator: true,
});

function insertFlowBuild(
  db: DatabaseSync,
  params: {
    id: string;
    workspaceId: string;
    flowName: string;
    executionProjectId?: string | null;
    shape?: "state-machine" | "agent" | "llm-stepped";
    artifact: Record<string, unknown>;
    status?: "built" | "failed";
    acceptedRevision?: number | null;
    artifactAvailable?: number;
    retiredAt?: string | null;
    createdAt?: string;
  },
): void {
  const createdAt = params.createdAt ?? "2026-12-20T12:00:00.000Z";
  const status = params.status ?? "built";
  db.prepare(
    `INSERT INTO flow_builds (
      id, workspaceId, flowName, flowPath, executionProjectId, shape, runtimeVersion, sourceHash,
      artifact, compileReport, acceptance, specHashes, status, createdAt,
      acceptedAt, acceptedRevision, artifactAvailable, cleanedAt, supersededAt,
      supersededBy, retiredAt, entryPointInputSchema, makerOrigin
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, '{}', ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL, 'operator')`,
  ).run(
    params.id,
    params.workspaceId,
    params.flowName,
    `/flows/${params.flowName}/FLOW.md`,
    params.executionProjectId ?? null,
    params.shape ?? "state-machine",
    JSON.stringify(params.artifact),
    status,
    createdAt,
    status === "built" ? createdAt : null,
    params.acceptedRevision ?? 1,
    params.artifactAvailable ?? 1,
    params.retiredAt ?? null,
  );
}

function readMarker(id: string): string | undefined {
  const row = getPlayerOneDb()
    .prepare("SELECT value FROM player_one_meta WHERE key = ?")
    .get(playerOneMigrationMarkerKey(id)) as { value?: unknown } | undefined;
  return typeof row?.value === "string" ? row.value : undefined;
}

function readDeferredState(id: string): string | undefined {
  const row = getPlayerOneDb()
    .prepare("SELECT value FROM player_one_meta WHERE key = ?")
    .get(playerOneMigrationDeferredKey(id)) as { value?: unknown } | undefined;
  return typeof row?.value === "string" ? row.value : undefined;
}

describe("2026-12-23-backfill-flow-connection-grants migration", () => {
  let root: string;
  let store: VaultStore;
  let vault: VaultService;
  let keyProvider: StaticVaultKeyProvider;

  const createGoogleConnection = async (params: {
    projectId: string;
    title: string;
    tags?: string[];
  }): Promise<string> => {
    const item = await vault.createItem(operatorContext(params.projectId), {
      initialAccess: "none",
      metadata: {
        kind: "oauth-bundle",
        title: params.title,
        tags: params.tags ?? ["google-workspace"],
        aliases: [],
        provenance: { sourceType: "google-workspace-oauth", provider: "google-workspace" },
      },
      material: serializeGoogleWorkspaceOAuthBundle({
        clientId: "client-id",
        clientSecret: "client-secret", // secret-scan-ok: fixture
        refreshToken: "refresh-token", // secret-scan-ok: fixture
        scopes: ["https://www.googleapis.com/auth/calendar"],
      }),
    });
    await vault.grantItem(operatorContext(params.projectId), {
      itemId: item.id,
      principalType: "integration",
      principalId: "google-workspace",
      projectId: params.projectId,
      actions: ["use"],
    });
    return item.id;
  };

  const makeConnectionService = () =>
    createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as Parameters<typeof createConnectionService>[0]["store"],
      fetch: vi.fn(
        async () =>
          new Response(JSON.stringify({ access_token: "short-lived-token", expires_in: 3600 }), { status: 200 }), // secret-scan-ok: fixture
      ) as unknown as typeof fetch,
      service: vault,
    });

  const runWithPrepare = async (migration: PlayerOneMigration) => {
    const prepared = await preparePlayerOneMigrations({ migrations: [migration], log: silentLog });
    return runPlayerOneMigrations({ migrations: [migration], log: silentLog, prepared });
  };

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "flow-connection-grants-migration-"));
    closePlayerOneDb();
    closeOrchestrationDb();
    setPlayerOneDbPathForTests(path.join(root, "1p.db"));
    setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
    claimGatewayProcessOwnership();
    getPlayerOneDb();
    getOrchestrationDb();

    keyProvider = new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 11) },
      protection: "memory",
    });
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider,
    });
    vault = new VaultService({ store });
    await vault.initialize();
  });

  afterEach(() => {
    delete ownershipStore[ownershipKey];
    store.close();
    setPlayerOneDbPathForTests(null);
    setOrchestrationDbPathForTests(null);
    closePlayerOneDb();
    closeOrchestrationDb();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("is registered in PLAYER_ONE_MIGRATIONS with prepare, deferral, and deferredState hooks", () => {
    const registered = PLAYER_ONE_MIGRATIONS.find((entry) => entry.id === BACKFILL_FLOW_CONNECTION_GRANTS_ID);
    expect(registered).toBeDefined();
    expect(registered?.introducedIn).toBe("4.2.5");
    expect(registered?.kind).toBe("boot-once");
    expect(typeof registered?.prepare).toBe("function");
    expect(typeof registered?.deferral).toBe("function");
    expect(typeof registered?.deferredState).toBe("function");
  });

  it("adopts without opening Vault on a fresh install with no flow connection bindings", async () => {
    const getVaultSpy = vi.fn(async () => vault);
    const subject = createBackfillFlowConnectionGrantsMigration({
      orchestrationDb: () => getOrchestrationDb(),
      getVaultService: getVaultSpy,
      listFlowProjectIds: () => [],
    });

    const summary = await runWithPrepare(subject);
    expect(summary.results).toHaveLength(1);
    expect(summary.results[0]?.outcome).toBe("adopted");
    expect(summary.results[0]?.verified).toBe(true);
    expect(getVaultSpy).not.toHaveBeenCalled();
    expect(readMarker(BACKFILL_FLOW_CONNECTION_GRANTS_ID)).toBeTruthy();
  });

  it("backfills existing flows on upgrade while refusing post-upgrade unapproved and renamed flows", async () => {
    const projectA = "project-alpha";
    const connectionA = await createGoogleConnection({ projectId: projectA, title: "Alpha Google" });
    const defaultConnection = await createGoogleConnection({
      projectId: DEFAULT_PROJECT_ID,
      title: "Default Google",
    });

    // State-machine build declaring connectionRef in manifest.json on disk.
    const manifestDir = path.join(root, "artifact-manifest");
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.writeFileSync(
      path.join(manifestDir, "manifest.json"),
      JSON.stringify({
        bindings: {
          credentials: [
            {
              name: "calendar",
              connectionRef: {
                source: "connection",
                provider: "player-one",
                adapter: "google-workspace",
                id: connectionA,
              },
              capability: "calendar",
              access: "readonly",
            },
          ],
        },
      }),
      "utf8",
    );

    const orchDb = getOrchestrationDb();
    insertFlowBuild(orchDb, {
      id: "flow_build_state_machine",
      workspaceId: "ws-1",
      flowName: "daily-digest",
      executionProjectId: projectA,
      shape: "state-machine",
      artifact: { command: "node", args: ["artifact.mjs"], cwd: manifestDir },
    });

    // Agent-shaped build declaring connectionRef via FLOWDOWN_VAULT_BINDINGS_JSON.
    insertFlowBuild(orchDb, {
      id: "flow_build_agent",
      workspaceId: "ws-1",
      flowName: "agent-sync",
      executionProjectId: projectA,
      shape: "agent",
      artifact: {
        command: "node",
        args: ["artifact.mjs"],
        env: {
          [FLOWDOWN_VAULT_BINDINGS_ENV]: JSON.stringify([
            {
              name: "calendar",
              connectionRef: {
                source: "connection",
                provider: "player-one",
                adapter: "google-workspace",
                id: connectionA,
              },
              capability: "calendar",
              access: "readonly",
            },
          ]),
        },
      },
    });

    // Pre-sealed legacy build with null executionProjectId falling back to DEFAULT_PROJECT_ID.
    insertFlowBuild(orchDb, {
      id: "flow_build_legacy_null_project",
      workspaceId: "ws-1",
      flowName: "legacy-brief",
      executionProjectId: null,
      shape: "state-machine",
      artifact: {
        command: "node",
        args: ["artifact.mjs"],
        env: {
          [FLOWDOWN_VAULT_BINDINGS_ENV]: JSON.stringify([
            {
              name: "calendar",
              connectionRef: {
                source: "connection",
                provider: "player-one",
                adapter: "google-workspace",
                id: defaultConnection,
              },
              capability: "calendar",
              access: "readonly",
            },
          ]),
        },
      },
    });

    const connections = makeConnectionService();
    const refA = {
      source: "connection" as const,
      provider: "player-one" as const,
      adapter: "google-workspace",
      id: connectionA,
    };
    const refDefault = {
      source: "connection" as const,
      provider: "player-one" as const,
      adapter: "google-workspace",
      id: defaultConnection,
    };

    // Before the upgrade migration, never-run existing flows have no explicit Vault grant.
    await expect(
      connections.runtime.prepareUse({
        connectionRef: refA,
        capability: "calendar",
        access: "readonly",
        caller: { agentId: "flow:ws-1:daily-digest", projectId: projectA, sessionKey: "flow-run:pre-1" },
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);

    const subject = createBackfillFlowConnectionGrantsMigration({
      orchestrationDb: () => getOrchestrationDb(),
      getVaultService: async () => vault,
      listFlowProjectIds: () => [],
    });

    // Verify is false before running.
    const preparedBefore = await subject.prepare!({ log: silentLog });
    expect(subject.verify({ db: getPlayerOneDb(), log: silentLog, prepared: preparedBefore })).toBe(false);

    // First boot runs the migration and backfills all three existing builds.
    const first = await runWithPrepare(subject);
    expect(first.results[0]?.outcome).toBe("ran");
    expect(first.results[0]?.verified).toBe(true);
    expect(readMarker(BACKFILL_FLOW_CONNECTION_GRANTS_ID)).toBeTruthy();

    // Every existing flow now opens its connected account through the real ConnectionService + VaultService.
    await expect(
      connections.runtime.prepareUse({
        connectionRef: refA,
        capability: "calendar",
        access: "readonly",
        caller: { agentId: "flow:ws-1:daily-digest", projectId: projectA, sessionKey: "flow-run:post-1" },
      }),
    ).resolves.toMatchObject({ status: "ready" });
    await expect(
      connections.runtime.prepareUse({
        connectionRef: refA,
        capability: "calendar",
        access: "readonly",
        caller: { agentId: "flow:ws-1:agent-sync", projectId: projectA, sessionKey: "flow-run:post-2" },
      }),
    ).resolves.toMatchObject({ status: "ready" });
    await expect(
      connections.runtime.prepareUse({
        connectionRef: refDefault,
        capability: "calendar",
        access: "readonly",
        caller: { agentId: "flow:ws-1:legacy-brief", projectId: DEFAULT_PROJECT_ID, sessionKey: "flow-run:post-3" },
      }),
    ).resolves.toMatchObject({ status: "ready" });

    // Running run() a second time is idempotent and writes no duplicate grant rows.
    const grantCountAfterFirst = store.listGrants(connectionA).length;
    subject.run({ db: getPlayerOneDb(), log: silentLog, prepared: preparedBefore });
    expect(store.listGrants(connectionA).length).toBe(grantCountAfterFirst);
    expect(subject.verify({ db: getPlayerOneDb(), log: silentLog, prepared: preparedBefore })).toBe(true);

    // Second boot sees the marker and skips cleanly.
    const second = await runWithPrepare(subject);
    expect(second.results[0]?.outcome).toBe("already-marked");

    // A brand-new flow built after upgrade (no operator approval) is refused on both prepareUse and request.
    insertFlowBuild(orchDb, {
      id: "flow_build_new_after_upgrade",
      workspaceId: "ws-1",
      flowName: "brand-new-flow",
      executionProjectId: projectA,
      artifact: {
        command: "node",
        args: ["artifact.mjs"],
        env: {
          [FLOWDOWN_VAULT_BINDINGS_ENV]: JSON.stringify([
            { name: "calendar", connectionRef: refA, capability: "calendar", access: "readonly" },
          ]),
        },
      },
    });
    const unapprovedCaller = {
      agentId: "flow:ws-1:brand-new-flow",
      projectId: projectA,
      sessionKey: "flow-run:unapproved-1",
    };
    await expect(
      connections.runtime.prepareUse({
        connectionRef: refA,
        capability: "calendar",
        access: "readonly",
        caller: unapprovedCaller,
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
    await expect(
      connections.runtime.request({
        connectionRef: refA,
        capability: "calendar",
        access: "readonly",
        method: "GET",
        path: "/calendar/v3/users/me/calendarList",
        caller: unapprovedCaller,
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
    expect(store.listGrants(connectionA).filter((grant) => grant.principalId === "flow:ws-1:brand-new-flow")).toEqual(
      [],
    );

    // A renamed/forked flow uses a new flow principal and does not inherit the old flow's grant.
    await expect(
      connections.runtime.prepareUse({
        connectionRef: refA,
        capability: "calendar",
        access: "readonly",
        caller: {
          agentId: "flow:ws-1:daily-digest-renamed",
          projectId: projectA,
          sessionKey: "flow-run:renamed-1",
        },
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
    expect(
      store.listGrants(connectionA).filter((grant) => grant.principalId === "flow:ws-1:daily-digest-renamed"),
    ).toEqual([]);
  });

  it("defers without marking done when Vault is locked at boot and succeeds once unlocked", async () => {
    const projectA = "project-alpha";
    const connectionA = await createGoogleConnection({ projectId: projectA, title: "Alpha Google" });
    insertFlowBuild(getOrchestrationDb(), {
      id: "flow_build_locked_test",
      workspaceId: "ws-1",
      flowName: "locked-flow",
      executionProjectId: projectA,
      artifact: {
        command: "node",
        args: ["artifact.mjs"],
        env: {
          [FLOWDOWN_VAULT_BINDINGS_ENV]: JSON.stringify([
            {
              name: "calendar",
              connectionRef: {
                source: "connection",
                provider: "player-one",
                adapter: "google-workspace",
                id: connectionA,
              },
              capability: "calendar",
              access: "readonly",
            },
          ]),
        },
      },
    });

    // Simulate a boot where Vault is locked (no key provider loaded yet).
    const lockedStore = new VaultStore({ dbPath: path.join(root, "vault.db") });
    const lockedVault = new VaultService({ store: lockedStore });
    try {
      const deferredMigration = createBackfillFlowConnectionGrantsMigration({
        orchestrationDb: () => getOrchestrationDb(),
        getVaultService: async () => lockedVault,
        listFlowProjectIds: () => [],
      });

      const first = await runWithPrepare(deferredMigration);
      expect(first.results[0]?.outcome).toBe("deferred");
      expect(first.results[0]?.deferredBecause).toMatch(/locked/i);
      expect(readMarker(BACKFILL_FLOW_CONNECTION_GRANTS_ID)).toBeUndefined();
    } finally {
      lockedStore.close();
    }

    // Next boot with Vault unlocked runs and completes the backfill.
    const unlockedMigration = createBackfillFlowConnectionGrantsMigration({
      orchestrationDb: () => getOrchestrationDb(),
      getVaultService: async () => vault,
      listFlowProjectIds: () => [],
    });
    const second = await runWithPrepare(unlockedMigration);
    expect(second.results[0]?.outcome).toBe("ran");
    expect(second.results[0]?.verified).toBe(true);
    expect(readMarker(BACKFILL_FLOW_CONNECTION_GRANTS_ID)).toBeTruthy();
    expect(store.listGrants(connectionA).some((grant) => grant.principalId === "flow:ws-1:locked-flow")).toBe(true);
  });

  it("skips cross-project, non-connection, pending, explicitly denied, retired, and superseded bindings", async () => {
    const projectA = "project-alpha";
    const projectB = "project-beta";
    const connectionA = await createGoogleConnection({ projectId: projectA, title: "Alpha Google" });
    const connectionB = await createGoogleConnection({ projectId: projectB, title: "Beta Google" });
    const pendingConnection = await createGoogleConnection({
      projectId: projectA,
      title: "Pending Google",
      tags: ["google-workspace", BROKERED_PENDING_TAG],
    });
    const apiKeyItem = await vault.createItem(operatorContext(projectA), {
      initialAccess: "none",
      metadata: { kind: "api-key", title: "Plain API key", tags: [], aliases: [] },
      material: Buffer.from("plain-api-key-value"), // secret-scan-ok: fixture
    });

    // Operator explicitly denied this flow on connectionA.
    await vault.grantItem(operatorContext(projectA), {
      itemId: connectionA,
      principalType: "agent",
      principalId: "flow:ws-1:denied-flow",
      projectId: projectA,
      effect: "deny",
      actions: ["use"],
    });

    const orchDb = getOrchestrationDb();
    const bindingEnv = (itemId: string) => ({
      [FLOWDOWN_VAULT_BINDINGS_ENV]: JSON.stringify([
        {
          name: "calendar",
          connectionRef: {
            source: "connection",
            provider: "player-one",
            adapter: "google-workspace",
            id: itemId,
          },
          capability: "calendar",
          access: "readonly",
        },
      ]),
    });

    // Cross-project reference: flow in projectA pointing at connection in projectB.
    insertFlowBuild(orchDb, {
      id: "build_cross_project",
      workspaceId: "ws-1",
      flowName: "cross-project-flow",
      executionProjectId: projectA,
      artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv(connectionB) },
    });
    // Non-connection secret item referenced as connectionRef.
    insertFlowBuild(orchDb, {
      id: "build_non_connection",
      workspaceId: "ws-1",
      flowName: "non-connection-flow",
      executionProjectId: projectA,
      artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv(apiKeyItem.id) },
    });
    // Pending brokered connection not yet completed.
    insertFlowBuild(orchDb, {
      id: "build_pending_connection",
      workspaceId: "ws-1",
      flowName: "pending-connection-flow",
      executionProjectId: projectA,
      artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv(pendingConnection) },
    });
    // Explicitly denied flow.
    insertFlowBuild(orchDb, {
      id: "build_denied_flow",
      workspaceId: "ws-1",
      flowName: "denied-flow",
      executionProjectId: projectA,
      artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv(connectionA) },
    });
    // Retired (deleted) flow.
    insertFlowBuild(orchDb, {
      id: "build_retired_flow",
      workspaceId: "ws-1",
      flowName: "retired-flow",
      executionProjectId: projectA,
      retiredAt: "2026-12-21T00:00:00.000Z",
      artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv(connectionA) },
    });
    // Superseded revision 1 used connectionA; latest revision 2 dropped it.
    insertFlowBuild(orchDb, {
      id: "build_superseded_v1",
      workspaceId: "ws-1",
      flowName: "dropped-connection-flow",
      executionProjectId: projectA,
      acceptedRevision: 1,
      artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv(connectionA) },
    });
    insertFlowBuild(orchDb, {
      id: "build_superseded_v2",
      workspaceId: "ws-1",
      flowName: "dropped-connection-flow",
      executionProjectId: projectA,
      acceptedRevision: 2,
      artifact: { command: "node", args: ["artifact.mjs"] },
    });

    const subject = createBackfillFlowConnectionGrantsMigration({
      orchestrationDb: () => getOrchestrationDb(),
      getVaultService: async () => vault,
      listFlowProjectIds: () => [],
    });

    const summary = await runWithPrepare(subject);
    expect(summary.results[0]?.outcome).toBe("adopted");
    expect(summary.results[0]?.verified).toBe(true);

    const flowAllowGrants = (itemId: string) =>
      store.listGrants(itemId).filter((grant) => grant.effect === "allow" && grant.principalId?.startsWith("flow:"));

    expect(flowAllowGrants(connectionA)).toEqual([]);
    expect(flowAllowGrants(connectionB)).toEqual([]);
    expect(flowAllowGrants(pendingConnection)).toEqual([]);
    expect(flowAllowGrants(apiKeyItem.id)).toEqual([]);
  });

  it("preserves flows already granted under their own name and pre-existing project-wide grants with no duplicate writes", async () => {
    const projectA = "project-alpha";
    const connectionA = await createGoogleConnection({ projectId: projectA, title: "Alpha Google" });
    const legacyProjectConnection = await createGoogleConnection({
      projectId: projectA,
      title: "Legacy Project Shared Google",
    });

    // Flow already granted under its own name before upgrade.
    await vault.grantItem(operatorContext(projectA), {
      itemId: connectionA,
      principalType: "agent",
      principalId: "flow:ws-1:already-granted-flow",
      projectId: projectA,
      actions: ["discover", "use"],
    });
    // Pre-existing project-wide grant on another connection stays untouched.
    await vault.grantItem(operatorContext(projectA), {
      itemId: legacyProjectConnection,
      principalType: "project",
      principalId: projectA,
      projectId: projectA,
      actions: ["discover", "use"],
    });

    const orchDb = getOrchestrationDb();
    insertFlowBuild(orchDb, {
      id: "build_already_granted_self",
      workspaceId: "ws-1",
      flowName: "already-granted-flow",
      executionProjectId: projectA,
      artifact: {
        command: "node",
        args: ["artifact.mjs"],
        env: {
          [FLOWDOWN_VAULT_BINDINGS_ENV]: JSON.stringify([
            {
              name: "calendar",
              connectionRef: {
                source: "connection",
                provider: "player-one",
                adapter: "google-workspace",
                id: connectionA,
              },
              capability: "calendar",
              access: "readonly",
            },
          ]),
        },
      },
    });
    insertFlowBuild(orchDb, {
      id: "build_project_shared",
      workspaceId: "ws-1",
      flowName: "project-shared-flow",
      executionProjectId: projectA,
      artifact: {
        command: "node",
        args: ["artifact.mjs"],
        env: {
          [FLOWDOWN_VAULT_BINDINGS_ENV]: JSON.stringify([
            {
              name: "calendar",
              connectionRef: {
                source: "connection",
                provider: "player-one",
                adapter: "google-workspace",
                id: legacyProjectConnection,
              },
              capability: "calendar",
              access: "readonly",
            },
          ]),
        },
      },
    });

    const beforeCount = store
      .listGrants(connectionA)
      .filter((grant) => grant.principalId === "flow:ws-1:already-granted-flow").length;
    expect(beforeCount).toBe(1);

    const subject = createBackfillFlowConnectionGrantsMigration({
      orchestrationDb: () => getOrchestrationDb(),
      getVaultService: async () => vault,
      listFlowProjectIds: () => [],
    });
    const summary = await runWithPrepare(subject);
    expect(summary.results[0]?.outcome).toBe("ran");
    expect(summary.results[0]?.verified).toBe(true);

    // No duplicate row written for the already-granted flow.
    expect(
      store.listGrants(connectionA).filter((grant) => grant.principalId === "flow:ws-1:already-granted-flow").length,
    ).toBe(1);
    // Project-wide grant remains intact alongside the flow's own grant.
    expect(
      store
        .listGrants(legacyProjectConnection)
        .some((grant) => grant.principalType === "project" && grant.principalId === projectA),
    ).toBe(true);

    const connections = makeConnectionService();
    await expect(
      connections.runtime.prepareUse({
        connectionRef: { source: "connection", provider: "player-one", adapter: "google-workspace", id: connectionA },
        capability: "calendar",
        access: "readonly",
        caller: { agentId: "flow:ws-1:already-granted-flow", projectId: projectA, sessionKey: "flow-run:self-1" },
      }),
    ).resolves.toMatchObject({ status: "ready" });
    await expect(
      connections.runtime.prepareUse({
        connectionRef: {
          source: "connection",
          provider: "player-one",
          adapter: "google-workspace",
          id: legacyProjectConnection,
        },
        capability: "calendar",
        access: "readonly",
        caller: { agentId: "flow:ws-1:project-shared-flow", projectId: projectA, sessionKey: "flow-run:proj-1" },
      }),
    ).resolves.toMatchObject({ status: "ready" });
  });

  it("does not widen sealed executionProjectId to visibility-linked projects, preserves expiring grants, and skips cleaned builds", async () => {
    const projectA = "project-alpha";
    const projectB = "project-beta";
    const connectionA = await createGoogleConnection({ projectId: projectA, title: "Alpha Google" });
    const connectionB = await createGoogleConnection({ projectId: projectB, title: "Beta Google" });

    // Existing time-limited flow grant on connectionA must NOT be promoted to permanent.
    const fixedNow = Date.parse("2026-12-24T00:00:00.000Z");
    const expiresAt = fixedNow + 86_400_000;
    await vault.grantItem(operatorContext(projectA), {
      itemId: connectionA,
      principalType: "agent",
      principalId: "flow:ws-1:expiring-flow",
      projectId: projectA,
      actions: ["discover", "use"],
      expiresAt,
    });

    const orchDb = getOrchestrationDb();
    const bindingEnv = (itemId: string) => ({
      [FLOWDOWN_VAULT_BINDINGS_ENV]: JSON.stringify([
        {
          name: "calendar",
          connectionRef: {
            source: "connection",
            provider: "player-one",
            adapter: "google-workspace",
            id: itemId,
          },
          capability: "calendar",
          access: "readonly",
        },
      ]),
    });

    // Build sealed to projectA, merely visible in projectB, referencing connectionB: must get NO grant.
    insertFlowBuild(orchDb, {
      id: "build_sealed_a_ref_b",
      workspaceId: "ws-1",
      flowName: "sealed-a-flow",
      executionProjectId: projectA,
      artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv(connectionB) },
    });
    // Build with an existing unexpired time-limited grant on connectionA.
    insertFlowBuild(orchDb, {
      id: "build_expiring_grant",
      workspaceId: "ws-1",
      flowName: "expiring-flow",
      executionProjectId: projectA,
      artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv(connectionA) },
    });
    // Cleaned/unavailable artifact must be skipped.
    insertFlowBuild(orchDb, {
      id: "build_cleaned_unavailable",
      workspaceId: "ws-1",
      flowName: "cleaned-flow",
      executionProjectId: projectA,
      artifactAvailable: 0,
      artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv(connectionA) },
    });

    const subject = createBackfillFlowConnectionGrantsMigration({
      orchestrationDb: () => getOrchestrationDb(),
      getVaultService: async () => vault,
      listFlowProjectIds: () => [projectA, projectB],
      checkExecutionProjectBinding: () => ({ ok: true }),
      now: () => fixedNow,
    });

    const summary = await runWithPrepare(subject);
    expect(summary.results[0]?.outcome).toBe("adopted");
    expect(summary.results[0]?.verified).toBe(true);

    // No cross-project grant on connectionB.
    expect(store.listGrants(connectionB).filter((g) => g.principalId?.startsWith("flow:"))).toEqual([]);
    // Expiring grant preserved with original expiresAt and no duplicate permanent grant added.
    const expiringGrants = store.listGrants(connectionA).filter((g) => g.principalId === "flow:ws-1:expiring-flow");
    expect(expiringGrants).toHaveLength(1);
    expect(expiringGrants[0]?.expiresAt).toBe(expiresAt);
    // Cleaned build received no grant.
    expect(store.listGrants(connectionA).filter((g) => g.principalId === "flow:ws-1:cleaned-flow")).toEqual([]);
  });

  it("freezes the boot-time candidate set across locked-Vault deferral, restarts, and unlock", async () => {
    const projectA = "project-alpha";
    const projectB = "project-beta";
    const connectionA = await createGoogleConnection({ projectId: projectA, title: "Alpha Google" });
    const connectionB = await createGoogleConnection({ projectId: projectB, title: "Beta Google" });

    const bindingEnv = (itemIds: readonly string[]) => ({
      [FLOWDOWN_VAULT_BINDINGS_ENV]: JSON.stringify(
        itemIds.map((itemId, index) => ({
          name: `calendar_${index}`,
          connectionRef: {
            source: "connection",
            provider: "player-one",
            adapter: "google-workspace",
            id: itemId,
          },
          capability: "calendar",
          access: "readonly",
        })),
      ),
    });

    const orchDb = getOrchestrationDb();
    insertFlowBuild(orchDb, {
      id: "build_pre_keep",
      workspaceId: "ws-1",
      flowName: "pre-upgrade-flow",
      executionProjectId: projectA,
      artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv([connectionA]) },
    });
    insertFlowBuild(orchDb, {
      id: "build_pre_legacy",
      workspaceId: "ws-1",
      flowName: "legacy-null-flow",
      executionProjectId: null,
      artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv([connectionA, connectionB]) },
    });
    insertFlowBuild(orchDb, {
      id: "build_pre_retire",
      workspaceId: "ws-1",
      flowName: "retired-while-locked",
      executionProjectId: projectA,
      artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv([connectionA]) },
    });
    insertFlowBuild(orchDb, {
      id: "build_pre_rebuild_v1",
      workspaceId: "ws-1",
      flowName: "rebuilt-while-locked",
      executionProjectId: projectA,
      acceptedRevision: 1,
      artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv([connectionA]) },
    });

    let linkedProjects = [projectA];
    const lockedStore = new VaultStore({ dbPath: path.join(root, "vault.db") });
    const lockedVault = new VaultService({ store: lockedStore });
    let boot1Snapshot: string | undefined;
    try {
      // Boot 1 with Vault locked captures the pre-upgrade candidate snapshot once.
      const boot1Migration = createBackfillFlowConnectionGrantsMigration({
        orchestrationDb: () => getOrchestrationDb(),
        getVaultService: async () => lockedVault,
        listFlowProjectIds: () => linkedProjects,
      });
      const first = await runWithPrepare(boot1Migration);
      expect(first.results[0]?.outcome).toBe("deferred");
      expect(readMarker(BACKFILL_FLOW_CONNECTION_GRANTS_ID)).toBeUndefined();
      boot1Snapshot = readDeferredState(BACKFILL_FLOW_CONNECTION_GRANTS_ID);
      expect(boot1Snapshot).toBeTruthy();

      // Mutate flow state while Vault remains locked:
      // 1) New flow and renamed copy created after startup.
      insertFlowBuild(orchDb, {
        id: "build_post_added",
        workspaceId: "ws-1",
        flowName: "added-while-locked",
        executionProjectId: projectA,
        artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv([connectionA]) },
      });
      insertFlowBuild(orchDb, {
        id: "build_post_copy",
        workspaceId: "ws-1",
        flowName: "pre-upgrade-flow-copy",
        executionProjectId: projectA,
        artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv([connectionA]) },
      });
      // 2) Pre-upgrade flow retired and recreated under the same name.
      orchDb
        .prepare("UPDATE flow_builds SET retiredAt = ? WHERE id = ?")
        .run("2026-12-29T12:00:00.000Z", "build_pre_retire");
      insertFlowBuild(orchDb, {
        id: "build_post_recreated",
        workspaceId: "ws-1",
        flowName: "retired-while-locked",
        executionProjectId: projectA,
        acceptedRevision: 2,
        artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv([connectionA]) },
      });
      // 3) Pre-upgrade flow superseded by a newer build while locked.
      orchDb
        .prepare("UPDATE flow_builds SET supersededAt = ?, supersededBy = ? WHERE id = ?")
        .run("2026-12-29T12:01:00.000Z", "build_post_rebuild_v2", "build_pre_rebuild_v1");
      insertFlowBuild(orchDb, {
        id: "build_post_rebuild_v2",
        workspaceId: "ws-1",
        flowName: "rebuilt-while-locked",
        executionProjectId: projectA,
        acceptedRevision: 2,
        artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv([connectionA]) },
      });
      // 4) Additional project link added to the legacy null-project flow while locked.
      linkedProjects = [projectA, projectB];

      // Boot 2 while Vault is still locked keeps Boot 1's frozen snapshot untouched.
      const boot2LockedMigration = createBackfillFlowConnectionGrantsMigration({
        orchestrationDb: () => getOrchestrationDb(),
        getVaultService: async () => lockedVault,
        listFlowProjectIds: () => linkedProjects,
      });
      const second = await runWithPrepare(boot2LockedMigration);
      expect(second.results[0]?.outcome).toBe("deferred");
      expect(readDeferredState(BACKFILL_FLOW_CONNECTION_GRANTS_ID)).toBe(boot1Snapshot);
    } finally {
      lockedStore.close();
    }

    // Unlocking Vault runs only against surviving frozen Boot 1 candidates and clears deferred state.
    const unlockedMigration = createBackfillFlowConnectionGrantsMigration({
      orchestrationDb: () => getOrchestrationDb(),
      getVaultService: async () => vault,
      listFlowProjectIds: () => linkedProjects,
    });
    const third = await runWithPrepare(unlockedMigration);
    expect(third.results[0]?.outcome).toBe("ran");
    expect(third.results[0]?.verified).toBe(true);
    expect(readMarker(BACKFILL_FLOW_CONNECTION_GRANTS_ID)).toBeTruthy();
    expect(readDeferredState(BACKFILL_FLOW_CONNECTION_GRANTS_ID)).toBeUndefined();

    const grantedPrincipalsOnA = store
      .listGrants(connectionA)
      .flatMap((grant) =>
        grant.effect === "allow" && typeof grant.principalId === "string" && grant.principalId.startsWith("flow:")
          ? [grant.principalId]
          : [],
      )
      .toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    expect(grantedPrincipalsOnA).toEqual(["flow:ws-1:legacy-null-flow", "flow:ws-1:pre-upgrade-flow"]);

    // Frozen project scope for legacy-null-flow was not widened to projectB while locked.
    const grantedPrincipalsOnB = store
      .listGrants(connectionB)
      .filter((grant) => grant.effect === "allow" && grant.principalId?.startsWith("flow:"));
    expect(grantedPrincipalsOnB).toEqual([]);
  });

  it("adopts without granting when all frozen builds retire while locked, and fails closed on corrupt deferred state", async () => {
    const projectA = "project-alpha";
    const connectionA = await createGoogleConnection({ projectId: projectA, title: "Alpha Google" });
    const bindingEnv = {
      [FLOWDOWN_VAULT_BINDINGS_ENV]: JSON.stringify([
        {
          name: "calendar",
          connectionRef: {
            source: "connection",
            provider: "player-one",
            adapter: "google-workspace",
            id: connectionA,
          },
          capability: "calendar",
          access: "readonly",
        },
      ]),
    };

    const orchDb = getOrchestrationDb();
    insertFlowBuild(orchDb, {
      id: "build_only_pre",
      workspaceId: "ws-1",
      flowName: "only-pre-flow",
      executionProjectId: projectA,
      artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv },
    });

    const lockedStore = new VaultStore({ dbPath: path.join(root, "vault.db") });
    const lockedVault = new VaultService({ store: lockedStore });
    try {
      const lockedMigration = createBackfillFlowConnectionGrantsMigration({
        orchestrationDb: () => getOrchestrationDb(),
        getVaultService: async () => lockedVault,
        listFlowProjectIds: () => [projectA],
      });
      const deferred = await runWithPrepare(lockedMigration);
      expect(deferred.results[0]?.outcome).toBe("deferred");
      expect(readDeferredState(BACKFILL_FLOW_CONNECTION_GRANTS_ID)).toBeTruthy();
    } finally {
      lockedStore.close();
    }

    // Retire the only pre-upgrade build and add a post-deferral build while locked.
    orchDb
      .prepare("UPDATE flow_builds SET retiredAt = ? WHERE id = ?")
      .run("2026-12-29T12:00:00.000Z", "build_only_pre");
    insertFlowBuild(orchDb, {
      id: "build_post_only",
      workspaceId: "ws-1",
      flowName: "post-deferral-flow",
      executionProjectId: projectA,
      artifact: { command: "node", args: ["artifact.mjs"], env: bindingEnv },
    });

    const unlockedMigration = createBackfillFlowConnectionGrantsMigration({
      orchestrationDb: () => getOrchestrationDb(),
      getVaultService: async () => vault,
      listFlowProjectIds: () => [projectA],
    });
    const adopted = await runWithPrepare(unlockedMigration);
    expect(adopted.results[0]?.outcome).toBe("adopted");
    expect(readMarker(BACKFILL_FLOW_CONNECTION_GRANTS_ID)).toBeTruthy();
    expect(readDeferredState(BACKFILL_FLOW_CONNECTION_GRANTS_ID)).toBeUndefined();
    expect(store.listGrants(connectionA).filter((grant) => grant.principalId?.startsWith("flow:"))).toEqual([]);

    // Separate migration id with unreadable deferred state fails closed without rescanning live builds.
    const corruptId = "2026-12-23-backfill-flow-connection-grants-corrupt";
    getPlayerOneDb()
      .prepare("INSERT INTO player_one_meta (key, value) VALUES (?, ?)")
      .run(playerOneMigrationDeferredKey(corruptId), "{corrupt");
    const corruptMigration = createBackfillFlowConnectionGrantsMigration(
      {
        orchestrationDb: () => getOrchestrationDb(),
        getVaultService: async () => vault,
        listFlowProjectIds: () => [projectA],
      },
      corruptId,
    );
    const failed = await runWithPrepare(corruptMigration);
    expect(failed.results[0]?.outcome).toBe("failed");
    expect(readMarker(corruptId)).toBeUndefined();
    expect(store.listGrants(connectionA).filter((grant) => grant.principalId?.startsWith("flow:"))).toEqual([]);
  });

  it("re-runs after a full restore from a 4.2.1 backup when boot-restore clears markers introduced after the backup release", async () => {
    const projectA = "project-alpha";
    const subject = createBackfillFlowConnectionGrantsMigration({
      orchestrationDb: () => getOrchestrationDb(),
      getVaultService: async () => vault,
      listFlowProjectIds: () => [projectA],
    });

    // Step 1: Fresh target starts with no flow builds and adopts the migration marker.
    const initial = await runWithPrepare(subject);
    expect(initial.results[0]?.outcome).toBe("adopted");
    expect(readMarker(BACKFILL_FLOW_CONNECTION_GRANTS_ID)).toBeDefined();

    // Seed a stale deferred-state row too so we confirm restore clears both keys.
    getPlayerOneDb()
      .prepare("INSERT INTO player_one_meta (key, value) VALUES (?, ?)")
      .run(playerOneMigrationDeferredKey(BACKFILL_FLOW_CONNECTION_GRANTS_ID), '{"version":1,"candidates":[]}');

    // Step 2: A 4.2.1 backup is restored with an existing flow binding and its Vault item.
    const connectionA = await createGoogleConnection({ projectId: projectA, title: "Restored Workspace" });
    insertFlowBuild(getOrchestrationDb(), {
      id: "build_restored_421",
      workspaceId: "ws-restore",
      flowName: "restored-digest",
      executionProjectId: projectA,
      artifact: {
        command: "node",
        args: ["artifact.mjs"],
        env: {
          [FLOWDOWN_VAULT_BINDINGS_ENV]: JSON.stringify([
            {
              name: "calendar",
              connectionRef: {
                source: "connection",
                provider: "player-one",
                adapter: "google-workspace",
                id: connectionA,
              },
              capability: "calendar",
              access: "readonly",
            },
          ]),
        },
      },
    });

    // Boot-restore clears markers and deferred state introduced after the backup's release (4.2.1).
    const clearedFrom421 = clearPlayerOneMigrationMarkersIntroducedAfter(getPlayerOneDb(), "4.2.1", [subject]);
    expect(clearedFrom421).toEqual([BACKFILL_FLOW_CONNECTION_GRANTS_ID]);
    expect(readMarker(BACKFILL_FLOW_CONNECTION_GRANTS_ID)).toBeUndefined();
    expect(readDeferredState(BACKFILL_FLOW_CONNECTION_GRANTS_ID)).toBeUndefined();

    const afterRestore = await runWithPrepare(subject);
    expect(afterRestore.results[0]?.outcome).toBe("ran");
    expect(afterRestore.results[0]?.verified).toBe(true);
    expect(
      store
        .listGrants(connectionA)
        .some(
          (grant) =>
            grant.principalType === "agent" &&
            grant.principalId === "flow:ws-restore:restored-digest" &&
            grant.projectId === projectA &&
            grant.effect === "allow" &&
            grant.actions.includes("discover") &&
            grant.actions.includes("use"),
        ),
    ).toBe(true);

    // Backups taken at or after 4.2.5 already carry explicit grants and keep their marker intact.
    const clearedFrom425 = clearPlayerOneMigrationMarkersIntroducedAfter(getPlayerOneDb(), "4.2.5", [subject]);
    expect(clearedFrom425).toEqual([]);
  });
});
