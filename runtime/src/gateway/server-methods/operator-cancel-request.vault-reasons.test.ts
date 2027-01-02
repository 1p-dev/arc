import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOcVaultManageTool } from "../../agents/tools/oc-vault-manage-tool.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  getOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
  VAULT_DECISION_CANCEL_REASONS,
} from "../../channels/operator/registry.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { closeVaultRuntimeForTests, getVaultService, setVaultRuntimeOptionsForTests } from "../../vault/runtime.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { operatorHandlers } from "./operator.js";
import type { GatewayClient } from "./types.js";

function makeClient(overrides: Partial<GatewayClient> = {}): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: ["operator.admin", "operator.write"],
      client: {
        id: GATEWAY_CLIENT_IDS.CONTROL_UI,
        mode: "webchat",
        version: "1.0.0",
        platform: "web",
      },
    },
    ...overrides,
  } as GatewayClient;
}

const WEB_UI_CLIENT = makeClient();
const ARC_APP_CLIENT = makeClient({
  connect: {
    role: "operator",
    scopes: ["operator.write"],
    client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, mode: "backend", version: "1.0.0", platform: "web" },
  },
  internal: {
    app: {
      source: "arc",
      name: "arc-live",
      title: "Live arc",
      scopeProjectId: "00000000-0000-0000-0000-000000000000",
      credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- test mark
      mintedByOwner: true,
    },
  },
} as Partial<GatewayClient>);

async function callCancel(
  params: Record<string, unknown>,
  client: GatewayClient = WEB_UI_CLIENT,
): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
  let out = { ok: false, payload: {} as Record<string, unknown> };
  await operatorHandlers["operator.cancelRequest"]({
    params,
    client,
    respond: (ok: boolean, payload: unknown) => {
      out = { ok, payload: (payload ?? {}) as Record<string, unknown> };
    },
  } as never);
  return out;
}

const PROJECT_ID = "proj-vault-reasons";
const CONFIG = { agents: { list: [{ id: "main", default: true }, { id: "worker-a" }] } };
const OPERATOR_VAULT_CONTEXT: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  projectId: PROJECT_ID,
  consumer: "vault-ui",
  purpose: "test setup",
  operator: true,
};
const WORKER_VAULT_CONTEXT: VaultAuthorizationContext = {
  principalType: "agent",
  principalId: "worker-a",
  agentId: "worker-a",
  projectId: PROJECT_ID,
  sessionKey: "agent:worker-a:main",
  runtimeIdentity: "uid:22001",
  consumer: "agent-tool",
  purpose: "test request",
};

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "operator-cancel-vault-reasons-"));
  setOrchestrationDbPathForTests(":memory:");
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
    dbPath: path.join(root, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 17) },
      protection: "memory",
    }),
  });
});

afterEach(() => {
  vi.useRealTimers();
  closeVaultRuntimeForTests();
  stopOperatorDeadlineTimer();
  closeOrchestrationDb();
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("operator.cancelRequest Vault decision reasons", () => {
  it.each([
    VAULT_DECISION_CANCEL_REASONS.accessApprove,
    VAULT_DECISION_CANCEL_REASONS.accessDeny,
    VAULT_DECISION_CANCEL_REASONS.accessExpired,
    VAULT_DECISION_CANCEL_REASONS.accessCancelled,
    VAULT_DECISION_CANCEL_REASONS.accessItemDeleted,
    VAULT_DECISION_CANCEL_REASONS.accessGone,
    VAULT_DECISION_CANCEL_REASONS.capabilityApprove,
    VAULT_DECISION_CANCEL_REASONS.capabilityDeny,
    VAULT_DECISION_CANCEL_REASONS.capabilityExpired,
    VAULT_DECISION_CANCEL_REASONS.capabilityCancelled,
    VAULT_DECISION_CANCEL_REASONS.capabilityGone,
    "  ACCESS_REQUEST_APPROVE  ",
    "Capability_Request_Deny\t",
  ])("refuses %j and leaves the entry pending", async (reason) => {
    const asked = await askOperator({
      question: "Waiting entry",
      source: { kind: "agent", agentId: "worker-a", sessionKey: "agent:worker-a:main" },
    });

    const res = await callCancel({ requestId: asked.requestId, reason });
    expect(res.ok).toBe(false);
    expect(res.payload).toEqual({
      error: "reserved_cancel_reason",
      message: "Vault decision reasons are recorded by the Vault only.",
    });

    const stored = getOperatorRequest(asked.requestId);
    expect(stored?.status).toBe("pending");
    expect(stored?.cancelReason).toBeUndefined();
  });

  it("allows normal reasons, omitted reasons, and an app cancel", async () => {
    const withReason = await askOperator({
      question: "Normal cancel",
      source: { kind: "agent", agentId: "worker-a", sessionKey: "agent:worker-a:main" },
    });
    const resNormal = await callCancel({ requestId: withReason.requestId, reason: "no longer needed" });
    expect(resNormal.ok).toBe(true);
    expect(getOperatorRequest(withReason.requestId)).toMatchObject({
      status: "cancelled",
      cancelReason: "no longer needed",
    });

    const withoutReason = await askOperator({
      question: "Default cancel",
      source: { kind: "agent", agentId: "worker-a", sessionKey: "agent:worker-a:main" },
    });
    const resDefault = await callCancel({ requestId: withoutReason.requestId });
    expect(resDefault.ok).toBe(true);
    expect(getOperatorRequest(withoutReason.requestId)).toMatchObject({
      status: "cancelled",
      cancelReason: "cancelled_by_operator",
    });

    const fromApp = await askOperator({
      question: "App cancel",
      source: { kind: "agent", agentId: "worker-a", sessionKey: "agent:worker-a:main" },
    });
    const resApp = await callCancel(
      { requestId: fromApp.requestId, reason: VAULT_DECISION_CANCEL_REASONS.accessApprove },
      ARC_APP_CLIENT,
    );
    expect(resApp.ok).toBe(true);
    expect(getOperatorRequest(fromApp.requestId)).toMatchObject({
      status: "cancelled",
      cancelReason: "cancelled by the operator from the Live arc app",
    });
  });

  it("still closes Vault inbox entries with Vault decision reasons when oc_vault_manage decides them", async () => {
    const service = await getVaultService();
    const manageTool = createOcVaultManageTool(
      {
        agentId: "main",
        sessionKey: "operator-ui:vault",
        senderIsOwner: true,
        operatorUi: true,
        config: CONFIG as never,
      },
      { resolveProjectId: (value) => (value === PROJECT_ID ? PROJECT_ID : undefined) },
    );
    expect(manageTool).not.toBeNull();

    // Access request: deny, then approve (on a second item so the first decision does not grant it).
    for (const [decision, expectedReason] of [
      ["deny", VAULT_DECISION_CANCEL_REASONS.accessDeny],
      ["approve", VAULT_DECISION_CANCEL_REASONS.accessApprove],
    ] as const) {
      const item = await service.createItem(OPERATOR_VAULT_CONTEXT, {
        metadata: { kind: "api-key", title: `Key for ${decision}`, tags: [], aliases: [] },
        material: Buffer.from(`secret-${decision}`),
      });
      const req = await service.requestAccess(WORKER_VAULT_CONTEXT, {
        itemId: item.id,
        actions: ["discover", "use"],
        reason: "Need key",
      });
      if (req.status !== "pending") {
        throw new Error("expected pending access request");
      }
      const inbox = await askOperator({
        question: `Access request ${req.request.id}`,
        source: { kind: "agent", agentId: "worker-a", sessionKey: "agent:worker-a:main" },
        dedupeKey: `vault-access:${req.request.id}`,
      });

      const toolRes = (await manageTool!.execute(`access-${decision}`, {
        action: "access_request_decide",
        requestId: req.request.id,
        decision,
      })) as { isError?: boolean };
      expect(toolRes.isError).not.toBe(true);
      expect(getOperatorRequest(inbox.requestId)).toMatchObject({
        status: "cancelled",
        cancelReason: expectedReason,
      });
    }

    // Capability request: deny, then approve.
    for (const [decision, expectedReason] of [
      ["deny", VAULT_DECISION_CANCEL_REASONS.capabilityDeny],
      ["approve", VAULT_DECISION_CANCEL_REASONS.capabilityApprove],
    ] as const) {
      const req = await service.requestCapabilityAccess(WORKER_VAULT_CONTEXT, {
        capabilityId: "capability:process-inspection",
        reason: "Inspect process",
      });
      if (req.status !== "pending" || !req.request) {
        throw new Error("expected pending capability request");
      }
      const inbox = await askOperator({
        question: `Capability request ${req.request.id}`,
        source: { kind: "agent", agentId: "worker-a", sessionKey: "agent:worker-a:main" },
        dedupeKey: `vault-capability:${req.request.id}`,
      });

      const toolRes = (await manageTool!.execute(`cap-${decision}`, {
        action: "capability_request_decide",
        requestId: req.request.id,
        decision,
      })) as { isError?: boolean };
      expect(toolRes.isError).not.toBe(true);
      expect(getOperatorRequest(inbox.requestId)).toMatchObject({
        status: "cancelled",
        cancelReason: expectedReason,
      });
    }
  });

  it.each(["approve", "deny"] as const)(
    "closes entries as expired when %s comes after the requests ran out",
    async (decision) => {
      // Before the Vault opens, so its clock is this one.
      vi.useFakeTimers({ toFake: ["Date"] });
      const service = await getVaultService();
      const manageTool = createOcVaultManageTool(
        {
          agentId: "main",
          sessionKey: "agent:main:main",
          senderIsOwner: true,
          operatorUi: true,
          config: CONFIG as never,
        },
        { resolveProjectId: (value) => (value === PROJECT_ID ? PROJECT_ID : undefined) },
      );
      const item = await service.createItem(OPERATOR_VAULT_CONTEXT, {
        metadata: { kind: "api-key", title: "Late key", tags: [], aliases: [] },
        material: Buffer.from("late-material"),
      });
      const access = await service.requestAccess(WORKER_VAULT_CONTEXT, {
        itemId: item.id,
        actions: ["discover", "use"],
        reason: "Need key",
      });
      const capability = await service.requestCapabilityAccess(WORKER_VAULT_CONTEXT, {
        capabilityId: "capability:process-inspection",
        reason: "Inspect process",
      });
      if (access.status !== "pending" || capability.status !== "pending" || !capability.request) {
        throw new Error("expected pending requests");
      }
      const source = { kind: "agent" as const, agentId: "worker-a", sessionKey: "agent:worker-a:main" };
      const accessEntry = await askOperator({
        question: "Access",
        source,
        dedupeKey: `vault-access:${access.request.id}`,
      });
      const capabilityEntry = await askOperator({
        question: "Capability",
        source,
        dedupeKey: `vault-capability:${capability.request.id}`,
      });

      vi.setSystemTime(Date.now() + 30 * 24 * 60 * 60 * 1000);
      await manageTool!.execute("late-access", {
        action: "access_request_decide",
        requestId: access.request.id,
        decision,
      });
      await manageTool!.execute("late-capability", {
        action: "capability_request_decide",
        requestId: capability.request.id,
        decision,
      });

      expect(getOperatorRequest(accessEntry.requestId)).toMatchObject({
        status: "cancelled",
        cancelReason: "access_request_expired",
      });
      expect(getOperatorRequest(capabilityEntry.requestId)).toMatchObject({
        status: "cancelled",
        cancelReason: "capability_request_expired",
      });
    },
  );
});
