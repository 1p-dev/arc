import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flowWebhookPrincipalId } from "./flow-webhook-principal.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

const operatorContext = (): VaultAuthorizationContext => ({
  principalType: "operator",
  principalId: "operator-ui",
  projectId: "project-a",
  consumer: "vault-ui",
  purpose: "operator vault management",
  operator: true,
});

describe("vault flow principal cleanup", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-flow-cleanup-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 13) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("removes grants, revokes use bindings, and cancels pending requests for a deleted flow only", async () => {
    const item = await service.createItem(operatorContext(), {
      metadata: {
        kind: "api-key",
        title: "Flow API key",
        tags: ["custom"],
        aliases: ["flow-api-key"],
      },
      material: Buffer.from("placeholder-value"),
      initialAccess: "none",
    });

    const targetFlow = "flow:ws-1:invoice-intake";
    const siblingFlow = "flow:ws-1:weekly-report";
    const targetWebhook = flowWebhookPrincipalId({
      workspaceId: "ws-1",
      flowName: "invoice-intake",
      trigger: "hook-a",
    })!;
    const siblingWebhook = flowWebhookPrincipalId({
      workspaceId: "ws-1",
      flowName: "weekly-report",
      trigger: "hook-b",
    })!;

    await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "agent",
      principalId: targetFlow,
      projectId: "project-a",
      actions: ["discover", "use"],
    });
    await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "integration",
      principalId: targetWebhook,
      projectId: "project-a",
      actions: ["use"],
    });
    await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "agent",
      principalId: siblingFlow,
      projectId: "project-a",
      actions: ["discover", "use"],
    });
    await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "integration",
      principalId: siblingWebhook,
      projectId: "project-a",
      actions: ["use"],
    });

    const targetBinding = store.addUseBinding({
      itemId: item.id,
      projectId: "project-a",
      principalType: "agent",
      principalId: targetFlow,
      consumer: targetFlow,
      purpose: "flow step",
      policy: { protocol: "command" },
      limits: { maxRequests: 10, maxConcurrentRequests: 1 },
      idleTimeoutMs: 60_000,
      absoluteTimeoutMs: 300_000,
    });
    const siblingBinding = store.addUseBinding({
      itemId: item.id,
      projectId: "project-a",
      principalType: "agent",
      principalId: siblingFlow,
      consumer: siblingFlow,
      purpose: "sibling step",
      policy: { protocol: "command" },
      limits: { maxRequests: 10, maxConcurrentRequests: 1 },
      idleTimeoutMs: 60_000,
      absoluteTimeoutMs: 300_000,
    });

    const pendingTarget = store.addAccessRequest({
      itemId: item.id,
      requester: { principalType: "agent", principalId: "main", projectId: "project-a" },
      target: { principalType: "agent", principalId: targetFlow, projectId: "project-a" },
      effect: "allow",
      actions: ["discover", "use"],
      reason: "Flow access",
      expiresAt: Date.now() + 60_000,
    });
    const pendingSibling = store.addAccessRequest({
      itemId: item.id,
      requester: { principalType: "agent", principalId: "main", projectId: "project-a" },
      target: { principalType: "agent", principalId: siblingFlow, projectId: "project-a" },
      effect: "allow",
      actions: ["discover", "use"],
      reason: "Sibling access",
      expiresAt: Date.now() + 60_000,
    });

    const removed = await service.forgetFlowPrincipals({ workspaceId: "ws-1", flowName: "invoice-intake" });
    expect(removed).toEqual({ grantsRemoved: 2, bindingsRevoked: 1, requestsCancelled: 1 });

    expect(store.listGrantsForPrincipal("agent", targetFlow)).toEqual([]);
    expect(store.listGrantsForPrincipal("integration", targetWebhook)).toEqual([]);
    expect(store.listGrantsForPrincipal("agent", siblingFlow)).toHaveLength(1);
    expect(store.listGrantsForPrincipal("integration", siblingWebhook)).toHaveLength(1);
    expect(store.getUseBinding(targetBinding.id)?.revokedAt).toBeDefined();
    expect(store.getUseBinding(siblingBinding.id)?.revokedAt).toBeUndefined();
    expect(store.getAccessRequest(pendingTarget.id)?.status).toBe("cancelled");
    expect(store.getAccessRequest(pendingSibling.id)?.status).toBe("pending");
  });

  it("removes all flow principals for a deleted workspace while leaving other workspaces intact", async () => {
    const item = await service.createItem(operatorContext(), {
      metadata: {
        kind: "api-key",
        title: "Shared API key",
        tags: [],
        aliases: ["shared-api-key"],
      },
      material: Buffer.from("placeholder-value"),
      initialAccess: "none",
    });

    const ws1Flow = "flow:ws-1:alpha";
    const ws2Flow = "flow:ws-2:alpha";
    const ws1Webhook = flowWebhookPrincipalId({ workspaceId: "ws-1", flowName: "alpha", trigger: "t1" })!;
    const ws2Webhook = flowWebhookPrincipalId({ workspaceId: "ws-2", flowName: "alpha", trigger: "t1" })!;

    for (const [principalType, principalId] of [
      ["agent", ws1Flow],
      ["integration", ws1Webhook],
      ["agent", ws2Flow],
      ["integration", ws2Webhook],
    ] as const) {
      await service.grantItem(operatorContext(), {
        itemId: item.id,
        principalType,
        principalId,
        projectId: "project-a",
        actions: principalType === "integration" ? ["use"] : ["discover", "use"],
      });
    }

    const removed = await service.forgetFlowPrincipals({ workspaceId: "ws-1" });
    expect(removed).toEqual({ grantsRemoved: 2, bindingsRevoked: 0, requestsCancelled: 0 });
    expect(store.listGrantsForPrincipal("agent", ws1Flow)).toEqual([]);
    expect(store.listGrantsForPrincipal("integration", ws1Webhook)).toEqual([]);
    expect(store.listGrantsForPrincipal("agent", ws2Flow)).toHaveLength(1);
    expect(store.listGrantsForPrincipal("integration", ws2Webhook)).toHaveLength(1);
  });

  it("cleans up grants, bindings, and active sessions even when the Vault is locked", async () => {
    const item = await service.createItem(operatorContext(), {
      metadata: {
        kind: "api-key",
        title: "Locked cleanup key",
        tags: [],
        aliases: ["locked-cleanup-key"],
      },
      material: Buffer.from("placeholder-value"),
      initialAccess: "none",
    });

    const flowPrincipal = "flow:ws-1:locked-flow";
    await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "agent",
      principalId: flowPrincipal,
      projectId: "project-a",
      actions: ["discover", "use"],
    });
    const binding = store.addUseBinding({
      itemId: item.id,
      projectId: "project-a",
      principalType: "agent",
      principalId: flowPrincipal,
      consumer: flowPrincipal,
      purpose: "locked flow step",
      policy: { protocol: "command" },
      limits: { maxRequests: 10, maxConcurrentRequests: 1 },
      idleTimeoutMs: 60_000,
      absoluteTimeoutMs: 300_000,
    });
    const opened = await service.openUseSession(
      {
        principalType: "agent",
        principalId: flowPrincipal,
        agentId: flowPrincipal,
        projectId: "project-a",
        sessionKey: "flow-run:run-locked-1",
        runtimeIdentity: "uid:1000",
        consumer: flowPrincipal,
        purpose: "locked flow step",
      },
      { bindingId: binding.id },
    );
    expect(opened.session.id).toBeTruthy();

    store.lock();

    const removed = await service.forgetFlowPrincipals({ workspaceId: "ws-1", flowName: "locked-flow" });
    expect(removed).toEqual({ grantsRemoved: 1, bindingsRevoked: 1, requestsCancelled: 0 });
    expect(store.listGrantsForPrincipal("agent", flowPrincipal)).toEqual([]);
    expect(store.getUseBinding(binding.id)?.revokedAt).toBeDefined();
    expect(await service.listUseSessions(operatorContext())).toEqual([]);
  });
});
