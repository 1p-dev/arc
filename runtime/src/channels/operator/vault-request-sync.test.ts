import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOcVaultTool } from "../../agents/tools/oc-vault-tool.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../../notifications/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { registerVaultRequestLifecycleHandler } from "../../vault/request-lifecycle.js";
import {
  closeVaultRuntimeForTests,
  getOpenVaultStoreForMaintenance,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "../../vault/runtime.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  getOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
  VAULT_DECISION_CANCEL_REASONS,
} from "./registry.js";
import {
  closeVaultInboxEntry,
  reconcileVaultInboxRequests,
  registerVaultRequestStatusLookup,
} from "./vault-request-sync.js";

const PROJECT_ID = "proj-vault-sync";
const CONFIG = { agents: { list: [{ id: "main", default: true }, { id: "worker-a" }] } };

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

let unregisterLifecycle: (() => void) | undefined;
let unregisterLookup: (() => void) | undefined;

beforeEach(() => {
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(":memory:");
  setPlayerOneDbPathForTests(":memory:");
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  registerNotificationChannel(
    createWebUiNotificationChannel({ emitAlert: () => undefined, hasConnectedBrowser: () => false }),
  );
  setOperatorConfigReader(() => ({
    channels: {},
    routing: { default: ["in-app"], normal: ["in-app"], urgent: ["in-app"], low: ["in-app"] },
  }));
  setOperatorOutboundSender(async () => ({ ok: true }));
  setVaultRuntimeOptionsForTests({
    dbPath: ":memory:",
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 23) },
      protection: "memory",
    }),
  });
});

afterEach(() => {
  vi.useRealTimers();
  unregisterLifecycle?.();
  unregisterLifecycle = undefined;
  unregisterLookup?.();
  unregisterLookup = undefined;
  closeVaultRuntimeForTests();
  stopOperatorDeadlineTimer();
  closeOrchestrationDb();
  closePlayerOneDb();
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
});

describe("Vault Inbox request synchronization", () => {
  it("closes the Inbox entry when the requester cancels a pending access request via oc_vault", async () => {
    const service = await getVaultService();
    const item = await service.createItem(OPERATOR_CTX, {
      metadata: { kind: "api-key", title: "Cancel sync key", tags: [], aliases: [] },
      material: Buffer.from("secret-cancel-sync"),
    });
    const tool = createOcVaultTool(
      {
        agentId: "worker-a",
        sessionKey: "agent:worker-a:chat-1",
        projectId: PROJECT_ID,
        config: CONFIG as never,
      },
      { resolveProjectId: (value) => (value === PROJECT_ID ? PROJECT_ID : undefined) },
    );
    expect(tool).not.toBeNull();

    const askedRaw = await tool!.execute("ask-1", {
      action: "access_request",
      ref: { source: "vault", provider: "player-one", id: item.id },
      access: "use",
      reason: "temporary check",
    });
    const asked = JSON.parse((askedRaw.content[0] as { text: string }).text) as {
      ok: boolean;
      request: { id: string };
      notificationRequestId: string;
    };
    expect(asked.ok).toBe(true);
    expect(getOperatorRequest(asked.notificationRequestId)?.status).toBe("pending");

    const cancelRaw = await tool!.execute("cancel-1", {
      action: "access_request_cancel",
      requestId: asked.request.id,
      reason: "no longer needed",
    });
    const cancelled = JSON.parse((cancelRaw.content[0] as { text: string }).text) as { ok: boolean; status: string };
    expect(cancelled).toMatchObject({ ok: true, status: "cancelled" });

    expect(getOperatorRequest(asked.notificationRequestId)).toMatchObject({
      status: "cancelled",
      cancelReason: VAULT_DECISION_CANCEL_REASONS.accessCancelled,
    });
  });

  it("closes the Inbox entry when the Vault item is deleted", async () => {
    unregisterLifecycle = registerVaultRequestLifecycleHandler({
      onRequestEnded: async (event) => {
        await closeVaultInboxEntry(event);
      },
    });
    const service = await getVaultService();
    const item = await service.createItem(OPERATOR_CTX, {
      metadata: { kind: "api-key", title: "Deleted sync key", tags: [], aliases: [] },
      material: Buffer.from("secret-delete-sync"),
    });
    const req = await service.requestAccess(WORKER_CTX, {
      itemId: item.id,
      actions: ["discover", "use"],
      reason: "need key",
    });
    if (req.status !== "pending") {
      throw new Error("expected pending request");
    }
    const inbox = await askOperator({
      question: "Worker asks for key",
      source: { kind: "agent", agentId: "worker-a", sessionKey: "agent:worker-a:chat-1" },
      expectReply: false,
      dedupeKey: `vault-access:${req.request.id}`,
    });

    await service.deleteItem(OPERATOR_CTX, item.id);

    expect(getOperatorRequest(inbox.requestId)).toMatchObject({
      status: "cancelled",
      cancelReason: VAULT_DECISION_CANCEL_REASONS.accessItemDeleted,
    });
  });

  it("reconciles orphaned, expired, and settled Vault Inbox entries while keeping pending and ordinary ones", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const service = await getVaultService();
    unregisterLookup = registerVaultRequestStatusLookup((ref) => {
      const store = getOpenVaultStoreForMaintenance();
      if (!store) {
        return undefined;
      }
      const row = ref.kind === "access" ? store.getAccessRequest(ref.id) : store.getCapabilityRequest(ref.id);
      return row ? row.status : "missing";
    });

    const itemA = await service.createItem(OPERATOR_CTX, {
      metadata: { kind: "api-key", title: "Live key", tags: [], aliases: [] },
      material: Buffer.from("secret-live"),
    });
    const itemB = await service.createItem(OPERATOR_CTX, {
      metadata: { kind: "api-key", title: "Expiring key", tags: [], aliases: [] },
      material: Buffer.from("secret-expire"),
    });

    const expiredAccess = await service.requestAccess(WORKER_CTX, {
      itemId: itemB.id,
      actions: ["discover", "use"],
    });
    const expiredCap = await service.requestCapabilityAccess(WORKER_CTX, {
      capabilityId: "capability:process-inspection",
      reason: "inspect",
    });
    if (expiredAccess.status !== "pending" || expiredCap.status !== "pending" || !expiredCap.request) {
      throw new Error("expected pending requests");
    }

    // Advance time past 7-day TTL so those two requests expire, then raise a fresh still-pending request.
    vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
    const liveAccess = await service.requestAccess(WORKER_CTX, {
      itemId: itemA.id,
      actions: ["discover", "use"],
    });
    if (liveAccess.status !== "pending") {
      throw new Error("expected pending live request");
    }

    const source = { kind: "agent" as const, agentId: "worker-a", sessionKey: "agent:worker-a:chat-1" };
    const orphanEntry = await askOperator({
      question: "Leftover access ask",
      source,
      expectReply: false,
      dedupeKey: "vault-access:missing-access-req-1",
    });
    const expiredAccessEntry = await askOperator({
      question: "Expired access ask",
      source,
      expectReply: false,
      dedupeKey: `vault-access:${expiredAccess.request.id}`,
    });
    const expiredCapEntry = await askOperator({
      question: "Expired capability ask",
      source,
      expectReply: false,
      dedupeKey: `vault-capability:${expiredCap.request.id}`,
    });
    const liveEntry = await askOperator({
      question: "Live access ask",
      source,
      expectReply: false,
      dedupeKey: `vault-access:${liveAccess.request.id}`,
    });
    const ordinaryEntry = await askOperator({
      question: "Ordinary operator question",
      source,
    });

    const outcome = await reconcileVaultInboxRequests();
    expect(outcome).toEqual({ closed: 3 });

    expect(getOperatorRequest(orphanEntry.requestId)).toMatchObject({
      status: "cancelled",
      cancelReason: VAULT_DECISION_CANCEL_REASONS.accessGone,
    });
    expect(getOperatorRequest(expiredAccessEntry.requestId)).toMatchObject({
      status: "cancelled",
      cancelReason: VAULT_DECISION_CANCEL_REASONS.accessExpired,
    });
    expect(getOperatorRequest(expiredCapEntry.requestId)).toMatchObject({
      status: "cancelled",
      cancelReason: VAULT_DECISION_CANCEL_REASONS.capabilityExpired,
    });
    expect(getOperatorRequest(liveEntry.requestId)?.status).toBe("pending");
    expect(getOperatorRequest(ordinaryEntry.requestId)?.status).toBe("pending");
  });

  it("leaves pending Vault Inbox entries untouched when the Vault store is unavailable or throws", async () => {
    const entry = await askOperator({
      question: "Waiting access ask",
      source: { kind: "agent", agentId: "worker-a", sessionKey: "agent:worker-a:chat-1" },
      expectReply: false,
      dedupeKey: "vault-access:still-unreadable",
    });

    // No lookup registered.
    expect(await reconcileVaultInboxRequests()).toEqual({ closed: 0 });
    expect(getOperatorRequest(entry.requestId)?.status).toBe("pending");

    // Lookup returns undefined (store not open).
    expect(await reconcileVaultInboxRequests(() => undefined)).toEqual({ closed: 0 });
    expect(getOperatorRequest(entry.requestId)?.status).toBe("pending");

    // Lookup throws.
    expect(
      await reconcileVaultInboxRequests(() => {
        throw new Error("vault locked");
      }),
    ).toEqual({ closed: 0 });
    expect(getOperatorRequest(entry.requestId)?.status).toBe("pending");
  });
});
