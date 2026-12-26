import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flowApplier } from "../../runtime/src/backup/apply-flows.js";
import type { ApplyContext } from "../../runtime/src/backup/apply-types.js";
import type { ManifestEntity } from "../../runtime/src/backup/manifest.js";
import { flowArchiveSegment } from "../../runtime/src/backup/pack.js";
import { RestoreHoldCollector } from "../../runtime/src/backup/restore-hold.js";
import { createFlowBuild } from "../../runtime/src/flowdown/builds/registry.js";
import {
  getFlowTriggerState,
  registerFlowTriggerStatesForFlow,
  setFlowTriggerState,
  unregisterFlowTriggerStatesForFlow,
} from "../../runtime/src/flowdown/store/trigger-registry.js";
import { registerFlowTriggerGateway } from "../../runtime/src/gateway/player-one-registrations/flowTriggerRuntime.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { StaticVaultKeyProvider } from "../../runtime/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "../../runtime/src/vault/runtime.js";
import { VaultStore } from "../../runtime/src/vault/store.js";
import type { VaultAuthorizationContext } from "../../runtime/src/vault/types.js";
import { workspaceCreate } from "../../runtime/src/workspaces/manager.js";

const operatorContext = (): VaultAuthorizationContext => ({
  principalType: "operator",
  principalId: "operator-ui",
  projectId: "project-a",
  consumer: "vault-ui",
  purpose: "operator vault management",
  operator: true,
});

function makeFlowEntity(entityId: string, name: string): ManifestEntity {
  const seg = flowArchiveSegment(entityId);
  return {
    type: "flow",
    id: entityId,
    name,
    path: `flows/${seg}/flow.json`,
    sha256: "",
    bytes: 0,
    deps: [],
    partNumber: 1,
  };
}

describe("paused trigger preservation and overwrite flow import approvals", () => {
  let directory: string;
  let previousWorkspaceBase: string | undefined;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "flow-trigger-preserve-"));
    setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
    setPlayerOneDbPathForTests(join(directory, "1p.db"));
    previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
    process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
    setVaultRuntimeOptionsForTests({
      dbPath: join(directory, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 23) },
        protection: "memory",
      }),
    });
  });

  afterEach(() => {
    closeVaultRuntimeForTests();
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    if (previousWorkspaceBase === undefined) delete process.env.WORKSPACE_BASE_PATH;
    else process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
    rmSync(directory, { recursive: true, force: true });
  });

  it("keeps disabled and unregistered schedule triggers disabled and retains Vault grants across rebuild/re-register", async () => {
    const workspace = await workspaceCreate({ name: "ScheduleWs" });
    const flowDir = join(workspace.localPath, "flows", "morning-digest");
    mkdirSync(flowDir, { recursive: true });
    const flowPath = join(flowDir, "FLOW.md");
    writeFileSync(
      flowPath,
      [
        "# Flow: morning-digest",
        "",
        "## Trigger",
        "Every day at 09:00 UTC (`0 9 * * *`).",
        "",
        "## Steps",
        "1. Send summary.",
        "",
      ].join("\n"),
    );

    const service = await getVaultService();
    const item = await service.createItem(operatorContext(), {
      metadata: { kind: "api-key", title: "Digest key", tags: [], aliases: ["digest-key"] },
      material: Buffer.from("placeholder-value"),
      initialAccess: "none",
    });
    const flowPrincipal = `flow:${workspace.id}:morning-digest`;
    await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "agent",
      principalId: flowPrincipal,
      projectId: "project-a",
      actions: ["discover", "use"],
    });

    const acceptedBuild = createFlowBuild({
      workspaceId: workspace.id,
      flowName: "morning-digest",
      flowPath,
      artifact: { command: "node", args: ["run.mjs"] },
      compileReport: {
        triggerSubscriptions: [{ type: "cron", schedule: "0 9 * * *" }],
      },
    });

    const initial = registerFlowTriggerStatesForFlow({
      workspaceId: workspace.id,
      flowName: "morning-digest",
      flowPath,
      acceptedBuild,
    });
    expect(initial).toHaveLength(1);
    expect(initial[0]?.state).toBe("active");

    setFlowTriggerState({ subscription: initial[0]!, state: "disabled" });
    expect(getFlowTriggerState(initial[0]!.id)?.state).toBe("disabled");

    // Re-registering without an explicit state (as flow_patch / rebuild does) keeps paused state and approvals.
    const afterPatch = registerFlowTriggerStatesForFlow({
      workspaceId: workspace.id,
      flowName: "morning-digest",
      flowPath,
      acceptedBuild,
    });
    expect(afterPatch[0]?.state).toBe("disabled");

    const methods = new Map<
      string,
      (args: { params: Record<string, unknown>; respond: (ok: boolean, payload: unknown) => void }) => Promise<void>
    >();
    registerFlowTriggerGateway({
      config: {},
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
      on: () => undefined,
      registerGatewayMethod: (name: string, handler: any) => {
        methods.set(name, handler);
      },
    } as any);

    const reregister = methods.get("flowdown.triggers.reregisterFlow");
    expect(reregister).toBeDefined();
    let responsePayload: { ok: boolean; payload: any } | undefined;
    await reregister!({
      params: { workspaceId: workspace.id, flowName: "morning-digest" },
      respond: (ok, payload) => {
        responsePayload = { ok, payload };
      },
    });
    expect(responsePayload?.ok).toBe(true);
    expect(getFlowTriggerState(initial[0]!.id)?.state).toBe("disabled");

    // Unregistering and then calling reregisterFlow without state also revives inert (disabled).
    unregisterFlowTriggerStatesForFlow({
      workspaceId: workspace.id,
      flowName: "morning-digest",
      subscriptions: initial,
    });
    await reregister!({
      params: { workspaceId: workspace.id, flowName: "morning-digest" },
      respond: (ok, payload) => {
        responsePayload = { ok, payload };
      },
    });
    expect(responsePayload?.ok).toBe(true);
    expect(getFlowTriggerState(initial[0]!.id)?.state).toBe("disabled");

    const grants = await service.listItemGrants(operatorContext(), item.id);
    expect(grants.some((grant) => grant.principalId === flowPrincipal)).toBe(true);
  });

  it("revokes Vault grants on every selective overwrite import (same or different code, with or without secrets) and keeps them on whole-instance restore", async () => {
    const workspace = await workspaceCreate({ name: "ImportWs" });
    const flowDir = join(workspace.localPath, "flows", "invoice-sync");
    mkdirSync(flowDir, { recursive: true });
    const sourceText = "# Flow: invoice-sync\n\n## Steps\n1. Run.\n";
    writeFileSync(join(flowDir, "FLOW.md"), sourceText);

    const service = await getVaultService();
    const item = await service.createItem(operatorContext(), {
      metadata: { kind: "api-key", title: "Billing API key", tags: [], aliases: ["billing-key"] },
      material: Buffer.from("placeholder-value"),
      initialAccess: "none",
    });

    const targetPrincipal = `flow:${workspace.id}:invoice-sync`;
    const siblingPrincipal = `flow:${workspace.id}:other-flow`;
    const grantTarget = () =>
      service.grantItem(operatorContext(), {
        itemId: item.id,
        principalType: "agent",
        principalId: targetPrincipal,
        projectId: "project-a",
        actions: ["discover", "use"],
      });
    await grantTarget();
    await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "agent",
      principalId: siblingPrincipal,
      projectId: "project-a",
      actions: ["discover", "use"],
    });

    getOrchestrationDb()
      .prepare(
        `INSERT INTO flow_builds (id, workspaceId, flowName, flowPath, status, acceptedRevision, artifact, createdAt)
         VALUES (?, ?, ?, ?, 'built', 1, '{}', '2026-01-01T00:00:00.000Z')`,
      )
      .run("build-1", workspace.id, "invoice-sync", join(flowDir, "FLOW.md"));

    const entityId = `${workspace.id}::invoice-sync`;
    const seg = flowArchiveSegment(entityId);
    const stagingDir = join(directory, "staging");
    mkdirSync(join(stagingDir, "flows", seg, "source"), { recursive: true });
    writeFileSync(
      join(stagingDir, "flows", seg, "flow.json"),
      JSON.stringify({
        flowDirRel: "flows/invoice-sync",
        flowPathRel: "flows/invoice-sync/FLOW.md",
      }),
    );
    writeFileSync(join(stagingDir, "flows", seg, "source", "FLOW.md"), sourceText);

    // Whole-Arc restore/move (ctx.hold present) keeps existing Vault approvals.
    const fullRestoreCtx: ApplyContext = {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: true,
      hold: new RestoreHoldCollector(),
      applying: new Set(["instance:self", `flow:${entityId}`]),
    };
    await expect(flowApplier.apply(makeFlowEntity(entityId, "invoice-sync"), fullRestoreCtx)).resolves.toBe(true);
    let grants = await service.listItemGrants(operatorContext(), item.id);
    expect(grants.some((grant) => grant.principalId === targetPrincipal)).toBe(true);

    // Selective overwrite import revokes approvals even when code is identical and includeSecrets is true.
    const selectiveWithSecretsCtx: ApplyContext = {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: true,
    };
    await expect(flowApplier.apply(makeFlowEntity(entityId, "invoice-sync"), selectiveWithSecretsCtx)).resolves.toBe(
      true,
    );
    grants = await service.listItemGrants(operatorContext(), item.id);
    expect(grants.some((grant) => grant.principalId === targetPrincipal)).toBe(false);
    expect(grants.some((grant) => grant.principalId === siblingPrincipal)).toBe(true);

    // Re-grant (both flow principal and a webhook trigger principal), then close Vault runtime
    // and reopen WITHOUT a key provider (locked Vault): selective overwrite still revokes both.
    const webhookPrincipal = `flow-webhook:${workspace.id}:invoice-sync:hook`;
    await grantTarget();
    await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "integration",
      principalId: webhookPrincipal,
      projectId: "project-a",
      actions: ["use"],
    });
    closeVaultRuntimeForTests();
    const vaultDbPath = join(directory, "vault.db");
    setVaultRuntimeOptionsForTests({ dbPath: vaultDbPath, env: {} });

    const selectiveLockedCtx: ApplyContext = {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: false,
    };
    await expect(flowApplier.apply(makeFlowEntity(entityId, "invoice-sync"), selectiveLockedCtx)).resolves.toBe(true);

    const inspectStore = new VaultStore({ dbPath: vaultDbPath });
    try {
      expect(inspectStore.listGrantsForPrincipal("agent", targetPrincipal)).toEqual([]);
      expect(inspectStore.listGrantsForPrincipal("integration", webhookPrincipal)).toEqual([]);
      expect(inspectStore.listGrantsForPrincipal("agent", siblingPrincipal)).toHaveLength(1);
    } finally {
      inspectStore.close();
    }
  });
});
