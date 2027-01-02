import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { closeVaultRuntimeForTests, getVaultService, setVaultRuntimeOptionsForTests } from "../../vault/runtime.js";
import { VaultAccessDeniedError } from "../../vault/service.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import { createOcVaultTool } from "./oc-vault-tool.js";

const PROJECT_A = "proj-cancel-a";
const PROJECT_B = "proj-cancel-b";

const CONFIG = {
  agents: {
    list: [{ id: "main", default: true }, { id: "worker-a" }, { id: "worker-b" }],
  },
};

const OPERATOR_CTX: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  projectId: PROJECT_A,
  consumer: "vault-ui",
  purpose: "test setup",
  operator: true,
};

function makeTool(agentId: string, projectId: string) {
  const tool = createOcVaultTool(
    {
      agentId,
      sessionKey: `agent:${agentId}:chat-1`,
      projectId,
      config: CONFIG as never,
    },
    {
      notifyOperator: vi.fn(async () => ({ requestId: "op-req-1", deduplicated: false })),
      resolveProjectId: (value) => (value === PROJECT_A || value === PROJECT_B ? value : undefined),
    },
  );
  if (!tool) {
    throw new Error(`expected oc_vault for ${agentId}`);
  }
  return tool;
}

async function callTool(
  tool: NonNullable<ReturnType<typeof createOcVaultTool>>,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = await tool.execute("call-1", params);
  return JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
}

async function seedPendingRequest(itemTitle = "Deploy token") {
  const service = await getVaultService();
  const item = await service.createItem(OPERATOR_CTX, {
    metadata: { kind: "api-key", title: itemTitle, tags: [], aliases: [] },
    material: Buffer.from(`secret-${itemTitle}`),
  });
  const requesterTool = makeTool("worker-a", PROJECT_A);
  const raised = await callTool(requesterTool, {
    action: "access_request",
    ref: { source: "vault", provider: "player-one", id: item.id },
    access: "use",
    reason: "run deploy",
  });
  expect(raised.ok).toBe(true);
  const requestId = (raised.request as { id: string }).id;
  return { service, item, requestId, requesterTool };
}

beforeEach(() => {
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(":memory:");
  setPlayerOneDbPathForTests(":memory:");
  setVaultRuntimeOptionsForTests({
    dbPath: ":memory:",
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 9) },
      protection: "memory",
    }),
  });
});

afterEach(() => {
  vi.useRealTimers();
  closeVaultRuntimeForTests();
  closeOrchestrationDb();
  closePlayerOneDb();
});

describe("oc_vault access_request_cancel", () => {
  it("lets the requesting agent cancel its own pending access request and reports cancelled", async () => {
    const { service, requestId, requesterTool } = await seedPendingRequest();

    const cancelled = await callTool(requesterTool, {
      action: "access_request_cancel",
      requestId,
      reason: "no longer needed",
    });
    expect(cancelled).toMatchObject({
      ok: true,
      status: "cancelled",
      request: {
        id: requestId,
        status: "cancelled",
        decisionReason: "no longer needed",
      },
    });

    const listed = await callTool(requesterTool, {
      action: "access_request_status",
      status: "cancelled",
    });
    expect(listed.ok).toBe(true);
    expect((listed.requests as Array<{ id: string; status: string }>).map((r) => [r.id, r.status])).toEqual([
      [requestId, "cancelled"],
    ]);

    const pendingQueue = await service.listAccessRequests(OPERATOR_CTX, { status: "pending" });
    expect(pendingQueue.find((r) => r.id === requestId)).toBeUndefined();

    // Repeating cancel on an already-cancelled request stays idempotent.
    const repeat = await callTool(requesterTool, { action: "access_request_cancel", requestId });
    expect(repeat).toMatchObject({ ok: true, status: "cancelled", request: { id: requestId, status: "cancelled" } });
  });

  it("refuses another agent, another project, and unknown request ids with not_visible", async () => {
    const { service, requestId } = await seedPendingRequest();

    const otherAgent = await callTool(makeTool("worker-b", PROJECT_A), {
      action: "access_request_cancel",
      requestId,
    });
    expect(otherAgent).toMatchObject({ ok: false, error: "access_denied", reason: "not_visible" });

    const otherProject = await callTool(makeTool("worker-a", PROJECT_B), {
      action: "access_request_cancel",
      requestId,
    });
    expect(otherProject).toMatchObject({ ok: false, error: "access_denied", reason: "not_visible" });

    const unknown = await callTool(makeTool("worker-a", PROJECT_A), {
      action: "access_request_cancel",
      requestId: "00000000-0000-0000-0000-000000000000",
    });
    expect(unknown).toMatchObject({ ok: false, error: "access_denied", reason: "not_visible" });

    const stillPending = await service.listAccessRequests(OPERATOR_CTX, { status: "pending" });
    expect(stillPending.find((r) => r.id === requestId)?.status).toBe("pending");
  });

  it("does not overwrite approved, denied, or expired requests", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const approvedCase = await seedPendingRequest("Approved key");
    await approvedCase.service.decideAccessRequest(OPERATOR_CTX, approvedCase.requestId, { decision: "approve" });
    const afterApprove = await callTool(approvedCase.requesterTool, {
      action: "access_request_cancel",
      requestId: approvedCase.requestId,
    });
    expect(afterApprove).toMatchObject({
      ok: false,
      error: "invalid_request",
      reason: "request_not_pending",
      status: "approved",
      request: { id: approvedCase.requestId, status: "approved" },
    });

    const deniedCase = await seedPendingRequest("Denied key");
    await deniedCase.service.decideAccessRequest(OPERATOR_CTX, deniedCase.requestId, { decision: "deny" });
    const afterDeny = await callTool(deniedCase.requesterTool, {
      action: "access_request_cancel",
      requestId: deniedCase.requestId,
    });
    expect(afterDeny).toMatchObject({
      ok: false,
      error: "invalid_request",
      reason: "request_not_pending",
      status: "denied",
      request: { id: deniedCase.requestId, status: "denied" },
    });

    const expiredCase = await seedPendingRequest("Expired key");
    vi.setSystemTime(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const afterExpire = await callTool(expiredCase.requesterTool, {
      action: "access_request_cancel",
      requestId: expiredCase.requestId,
    });
    expect(afterExpire).toMatchObject({
      ok: false,
      error: "invalid_request",
      reason: "request_not_pending",
      status: "expired",
      request: { id: expiredCase.requestId, status: "expired" },
    });
  });

  it("returns invalid_request when requestId is missing", async () => {
    const tool = makeTool("worker-a", PROJECT_A);
    const res = await callTool(tool, { action: "access_request_cancel" });
    expect(res).toMatchObject({ ok: false, error: "invalid_request", reason: "missing_request_id" });
  });

  it("refuses sandboxed, passthrough, integration, and harness contexts at the service boundary", async () => {
    const { service, requestId } = await seedPendingRequest();

    const blockedContexts: VaultAuthorizationContext[] = [
      {
        principalType: "agent",
        principalId: "worker-a",
        agentId: "worker-a",
        projectId: PROJECT_A,
        consumer: "oc_vault",
        purpose: "cancel",
        sandboxed: true,
      },
      {
        principalType: "agent",
        principalId: "worker-a",
        agentId: "worker-a",
        projectId: PROJECT_A,
        consumer: "oc_vault",
        purpose: "cancel",
        passthrough: true,
      },
      {
        principalType: "integration",
        principalId: "worker-a",
        projectId: PROJECT_A,
        consumer: "flow",
        purpose: "cancel",
      },
      {
        principalType: "harness",
        principalId: "claude",
        projectId: PROJECT_A,
        consumer: "harness",
        purpose: "cancel",
      },
    ];

    for (const ctx of blockedContexts) {
      await expect(service.cancelAccessRequest(ctx, requestId)).rejects.toBeInstanceOf(VaultAccessDeniedError);
    }
  });
});
