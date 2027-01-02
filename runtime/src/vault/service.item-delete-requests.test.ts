import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { registerVaultRequestLifecycleHandler, type VaultRequestEndedEvent } from "./request-lifecycle.js";
import { VaultAccessDeniedError, VaultItemInUseError, VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

const PROJECT_ID = "proj-delete-requests";

const OPERATOR_CTX: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  projectId: PROJECT_ID,
  consumer: "vault-ui",
  purpose: "test",
  operator: true,
};

const WORKER_CTX: VaultAuthorizationContext = {
  principalType: "agent",
  principalId: "worker-a",
  agentId: "worker-a",
  projectId: PROJECT_ID,
  sessionKey: "agent:worker-a:chat-1",
  consumer: "oc_vault",
  purpose: "test",
};

const WORKER_B_CTX: VaultAuthorizationContext = {
  principalType: "agent",
  principalId: "worker-b",
  agentId: "worker-b",
  projectId: PROJECT_ID,
  sessionKey: "agent:worker-b:chat-1",
  consumer: "oc_vault",
  purpose: "test",
};

let store: VaultStore;
let service: VaultService;
let unregisterLifecycle: (() => void) | undefined;
let endedEvents: VaultRequestEndedEvent[];
let changedItems: string[];
let openedCount: number;
let itemInUse = false;

beforeEach(async () => {
  endedEvents = [];
  changedItems = [];
  openedCount = 0;
  itemInUse = false;
  unregisterLifecycle = registerVaultRequestLifecycleHandler({
    onRequestEnded: (event) => {
      endedEvents.push(event);
    },
    onVaultOpened: () => {
      openedCount += 1;
    },
    onItemChanged: (itemId) => {
      changedItems.push(itemId);
    },
  });
  store = new VaultStore({
    dbPath: ":memory:",
    now: () => Date.now(),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 3) },
      protection: "memory",
    }),
  });
  service = new VaultService({
    store,
    referenceResolver: async (item) =>
      itemInUse
        ? [
            {
              referenceId: `ref:${item.id}`,
              kind: "native-ref",
              source: "test",
              location: "test.location",
              consumer: "test",
            },
          ]
        : [],
  });
  await service.initialize();
});

afterEach(() => {
  vi.useRealTimers();
  unregisterLifecycle?.();
  unregisterLifecycle = undefined;
  store.close();
});

describe("VaultService item deletion and request lifecycle hooks", () => {
  it("notifies onVaultOpened when initialized", () => {
    expect(openedCount).toBe(1);
  });

  it("removes pending access requests when their item is deleted and notifies lifecycle handlers", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const item = await service.createItem(OPERATOR_CTX, {
      metadata: { kind: "api-key", title: "Disposable key", tags: [], aliases: [] },
      material: Buffer.from("secret-1"),
    });
    const first = await service.requestAccess(WORKER_CTX, {
      itemId: item.id,
      actions: ["discover", "use"],
      reason: "first ask",
    });
    expect(first.status).toBe("pending");
    if (first.status !== "pending") {
      throw new Error("expected pending request");
    }

    // Expire the first request, then raise a second still-pending request from another agent.
    vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
    const second = await service.requestAccess(WORKER_B_CTX, {
      itemId: item.id,
      actions: ["discover", "use"],
      reason: "second ask",
    });
    expect(second.status).toBe("pending");
    if (second.status !== "pending") {
      throw new Error("expected pending request");
    }

    await service.deleteItem(OPERATOR_CTX, item.id);

    expect(store.getAccessRequest(first.request.id)).toBeUndefined();
    expect(store.getAccessRequest(second.request.id)).toBeUndefined();
    expect(await service.listAccessRequests(OPERATOR_CTX)).toEqual([]);
    expect(await service.listOwnAccessRequests(WORKER_B_CTX)).toEqual([]);

    expect(endedEvents).toEqual(
      expect.arrayContaining([
        { kind: "access", requestId: first.request.id, status: "expired" },
        { kind: "access", requestId: second.request.id, status: "deleted" },
      ]),
    );
  });

  it("leaves pending requests intact and emits nothing when deleteItem is refused", async () => {
    const item = await service.createItem(OPERATOR_CTX, {
      metadata: { kind: "api-key", title: "In-use key", tags: [], aliases: [] },
      material: Buffer.from("secret-2"),
    });
    const req = await service.requestAccess(WORKER_CTX, {
      itemId: item.id,
      actions: ["discover", "use"],
      reason: "need key",
    });
    if (req.status !== "pending") {
      throw new Error("expected pending request");
    }

    // Unauthorized caller cannot delete.
    await expect(service.deleteItem(WORKER_CTX, item.id)).rejects.toBeInstanceOf(VaultAccessDeniedError);
    expect(endedEvents).toEqual([]);
    expect(store.getAccessRequest(req.request.id)?.status).toBe("pending");

    // In-use item cannot delete without force.
    itemInUse = true;
    await expect(service.deleteItem(OPERATOR_CTX, item.id)).rejects.toBeInstanceOf(VaultItemInUseError);
    expect(endedEvents).toEqual([]);
    expect(store.getAccessRequest(req.request.id)?.status).toBe("pending");
  });

  it("notifies lifecycle handlers when decideAccessRequest or decideCapabilityRequest settles or finds expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const item = await service.createItem(OPERATOR_CTX, {
      metadata: { kind: "api-key", title: "Decision key", tags: [], aliases: [] },
      material: Buffer.from("secret-3"),
    });
    const access = await service.requestAccess(WORKER_CTX, {
      itemId: item.id,
      actions: ["discover", "use"],
    });
    const cap = await service.requestCapabilityAccess(WORKER_CTX, {
      capabilityId: "capability:process-inspection",
      reason: "inspect",
    });
    if (access.status !== "pending" || cap.status !== "pending" || !cap.request) {
      throw new Error("expected pending requests");
    }

    await service.decideAccessRequest(OPERATOR_CTX, access.request.id, { decision: "deny" });
    await service.decideCapabilityRequest(OPERATOR_CTX, { requestId: cap.request.id, decision: "deny" });

    expect(endedEvents).toEqual([
      { kind: "access", requestId: access.request.id, status: "denied" },
      { kind: "capability", requestId: cap.request.id, status: "denied" },
    ]);

    endedEvents.length = 0;
    const lateAccess = await service.requestAccess(WORKER_B_CTX, {
      itemId: item.id,
      actions: ["discover", "use"],
    });
    const lateCap = await service.requestCapabilityAccess(WORKER_B_CTX, {
      capabilityId: "capability:process-inspection",
      reason: "inspect late",
    });
    if (lateAccess.status !== "pending" || lateCap.status !== "pending" || !lateCap.request) {
      throw new Error("expected pending late requests");
    }

    vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
    await service.decideAccessRequest(OPERATOR_CTX, lateAccess.request.id, { decision: "approve" });
    await service.decideCapabilityRequest(OPERATOR_CTX, { requestId: lateCap.request.id, decision: "approve" });

    expect(endedEvents).toEqual([
      { kind: "access", requestId: lateAccess.request.id, status: "expired" },
      { kind: "capability", requestId: lateCap.request.id, status: "expired" },
    ]);
  });

  it("notifies lifecycle handlers when forgetFlowPrincipals cancels pending requests", async () => {
    const item = await service.createItem(OPERATOR_CTX, {
      metadata: { kind: "api-key", title: "Flow key", tags: [], aliases: [] },
      material: Buffer.from("secret-flow"),
    });
    const added = store.addAccessRequest({
      itemId: item.id,
      requester: { principalType: "agent", principalId: "worker-a", projectId: PROJECT_ID },
      target: {
        principalType: "integration",
        principalId: "flow-webhook:ws-1:demo-flow:hook",
        projectId: PROJECT_ID,
      },
      actions: ["use"],
      expiresAt: Date.now() + 60_000,
    });

    const outcome = await service.forgetFlowPrincipals({ workspaceId: "ws-1", flowName: "demo-flow" });
    expect(outcome.requestsCancelled).toBe(1);
    expect(endedEvents).toEqual([{ kind: "access", requestId: added.id, status: "cancelled" }]);
  });

  it("reports item changes after replace, integration replace, enable/disable, and delete, swallowing handler errors", async () => {
    const item = await service.createItem(OPERATOR_CTX, {
      metadata: { kind: "api-key", title: "Provider key", tags: [], aliases: [] },
      material: Buffer.from("value-one"),
    });
    await service.grantItem(OPERATOR_CTX, {
      itemId: item.id,
      principalType: "integration",
      principalId: "provider:demo",
      actions: ["use"],
    });
    expect(changedItems).toEqual([]);

    await service.replaceItem(OPERATOR_CTX, item.id, {
      metadata: item.metadata,
      material: Buffer.from("value-two"),
    });
    await service.replaceForIntegration(
      {
        principalType: "integration",
        principalId: "provider:demo",
        projectId: PROJECT_ID,
        consumer: "provider:demo",
        purpose: "oauth refresh",
      },
      item.id,
      Buffer.from("value-three"),
    );
    await service.setItemEnabled(OPERATOR_CTX, item.id, false);
    await service.setItemEnabled(OPERATOR_CTX, item.id, true);
    await service.deleteItem(OPERATOR_CTX, item.id);

    expect(changedItems).toEqual([item.id, item.id, item.id, item.id, item.id]);

    // A throwing onItemChanged handler must never break a committed Vault write.
    unregisterLifecycle?.();
    unregisterLifecycle = registerVaultRequestLifecycleHandler({
      onRequestEnded: () => {},
      onItemChanged: () => {
        throw new Error("handler boom");
      },
    });
    const second = await service.createItem(OPERATOR_CTX, {
      metadata: { kind: "api-key", title: "Second key", tags: [], aliases: [] },
      material: Buffer.from("initial-value"),
    });
    const replaced = await service.replaceItem(OPERATOR_CTX, second.id, {
      metadata: second.metadata,
      material: Buffer.from("updated-value"),
    });
    expect(replaced.currentVersion).toBe(2);
  });
});
