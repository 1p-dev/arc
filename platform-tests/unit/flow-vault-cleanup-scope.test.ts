import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { retireFlowBuilds } from "../../runtime/src/flowdown/builds/registry.js";
import {
  registerFlowTriggerStatesForFlow,
  unregisterFlowTriggerStatesForFlow,
} from "../../runtime/src/flowdown/store/trigger-registry.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { StaticVaultKeyProvider } from "../../runtime/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "../../runtime/src/vault/runtime.js";
import type { VaultAuthorizationContext } from "../../runtime/src/vault/types.js";
import { workspaceCreate, workspaceDelete, workspaceUpdate } from "../../runtime/src/workspaces/manager.js";

const operatorContext = (): VaultAuthorizationContext => ({
  principalType: "operator",
  principalId: "operator-ui",
  projectId: "project-a",
  consumer: "vault-ui",
  purpose: "operator vault management",
  operator: true,
});

function walkProductionTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      out.push(...walkProductionTsFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("flow Vault cleanup runs only on flow or workspace deletion", () => {
  let directory: string;
  let previousWorkspaceBase: string | undefined;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "flow-vault-cleanup-scope-"));
    setPlayerOneDbPathForTests(join(directory, "1p.db"));
    setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
    previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
    process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
    setVaultRuntimeOptionsForTests({
      dbPath: join(directory, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 21) },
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

  it("keeps flow Vault grants intact across workspace rename, trigger re-register, unregister, and build retire, and removes them on workspaceDelete", async () => {
    const workspace = await workspaceCreate({ name: "Operations" });
    const otherWorkspace = await workspaceCreate({ name: "Finance" });
    const service = await getVaultService();
    const item = await service.createItem(operatorContext(), {
      metadata: {
        kind: "api-key",
        title: "Flow credential",
        tags: [],
        aliases: ["flow-cred"],
      },
      material: Buffer.from("placeholder-value"),
      initialAccess: "none",
    });

    const principal = `flow:${workspace.id}:daily-sync`;
    const otherPrincipal = `flow:${otherWorkspace.id}:daily-sync`;
    await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "agent",
      principalId: principal,
      projectId: "project-a",
      actions: ["discover", "use"],
    });
    await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "agent",
      principalId: otherPrincipal,
      projectId: "project-a",
      actions: ["discover", "use"],
    });

    // Non-delete operations must leave the flow's Vault grants untouched.
    await workspaceUpdate(workspace.id, { name: "Operations Renamed", description: "Updated in place" });
    registerFlowTriggerStatesForFlow({
      workspaceId: workspace.id,
      flowName: "daily-sync",
      flowPath: join(workspace.localPath, "flows", "daily-sync", "FLOW.md"),
    });
    unregisterFlowTriggerStatesForFlow({
      workspaceId: workspace.id,
      flowName: "daily-sync",
      subscriptions: [],
    });
    retireFlowBuilds({ workspaceId: workspace.id, flowName: "daily-sync" });

    const grantsBeforeDelete = await service.listItemGrants(operatorContext(), item.id);
    expect(grantsBeforeDelete.some((grant) => grant.principalId === principal)).toBe(true);
    expect(grantsBeforeDelete.some((grant) => grant.principalId === otherPrincipal)).toBe(true);

    // Deleting the workspace removes only that workspace's flow Vault grants.
    await workspaceDelete(workspace.id);
    const grantsAfterDelete = await service.listItemGrants(operatorContext(), item.id);
    expect(grantsAfterDelete.some((grant) => grant.principalId === principal)).toBe(false);
    expect(grantsAfterDelete.some((grant) => grant.principalId === otherPrincipal)).toBe(true);
  });

  it("limits forgetFlowVaultPrincipals callers to flow deletion and workspace deletion", () => {
    const runtimeSrc = resolve(dirname(fileURLToPath(import.meta.url)), "../../runtime/src");
    const callers = walkProductionTsFiles(runtimeSrc)
      .filter((file) => readFileSync(file, "utf8").includes("forgetFlowVaultPrincipals"))
      .map((file) => relative(runtimeSrc, file).replace(/\\/g, "/"))
      .toSorted();

    expect(callers).toEqual(["flowdown/delete.ts", "vault/runtime.ts", "workspaces/manager.ts"]);
  });
});
