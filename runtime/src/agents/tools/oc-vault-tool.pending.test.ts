import { describe, expect, it, vi } from "vitest";
import { VAULT_REQUEST_PENDING_TEXT } from "../../vault/approval-entries.js";
import { VaultAccessDeniedError } from "../../vault/service.js";

const requestAccess = vi.fn();
const checkItemAccess = vi.fn();

vi.mock("../../vault/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/runtime.js")>()),
  getVaultService: async () => ({ requestAccess, checkItemAccess }),
}));

vi.mock("../../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../projects/store.js")>()),
  getProject: (projectId: string) => ({ id: projectId, name: "Billing" }),
}));

const { createOcVaultTool } = await import("./oc-vault-tool.js");

/**
 * Frank, 2026-11-17: "you dont need to suggest to end your turn", "Say just
 * 'you do not need to poll'". What a pending `access_request` hands the agent
 * is true and short: the request waits for the operator, Arc resumes the
 * chat when it is decided, and it need not poll. Whether to end the turn or
 * carry on is the agent's.
 */
describe("oc_vault access_request, once it is pending", () => {
  it("tells the agent only that the request waits, the chat resumes and it need not poll", async () => {
    // The agent cannot yet use the item, so the tool files the request.
    checkItemAccess.mockRejectedValue(new VaultAccessDeniedError("no_grant"));
    requestAccess.mockResolvedValue({
      status: "pending",
      request: {
        id: "req-1",
        target: { principalType: "agent", principalId: "worker-a", projectId: "project-a" },
        effect: "allow",
        actions: ["discover", "use"],
        reason: "call the billing API",
      },
    });
    const notifyOperator = vi.fn(async () => ({ requestId: "notice-1", deduplicated: false }));
    const tool = createOcVaultTool(
      {
        agentId: "worker-a",
        sessionKey: "agent:worker-a:chat-1",
        projectId: "project-a",
        config: { agents: { list: [{ id: "worker-a" }] } },
      } as never,
      { notifyOperator, resolveProjectId: (value) => value },
    );
    expect(tool).not.toBeNull();

    const result = await tool!.execute("call-1", {
      action: "access_request",
      ref: { source: "vault", provider: "player-one", id: "item-1" },
      access: "use",
      reason: "call the billing API",
    });
    const body = JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;

    expect(body.status).toBe("pending_operator_approval");
    expect(body.next).toBe(VAULT_REQUEST_PENDING_TEXT);
    expect(body.next).toBe(
      "The request is waiting for the operator in Arc. Arc resumes this chat when it is decided. You do not need to poll.",
    );
    // No word about ending the turn, carrying on, asking again or where the
    // request sits on screen: those are the agent's to judge or unknowable.
    expect(body.next).not.toMatch(/turn|again|repeat|screen|above|below|card|callback/iu);
    // Only a request for a harness's file says what it asks for in words.
    expect(body).not.toHaveProperty("asks");
    expect(notifyOperator).toHaveBeenCalledOnce();
  });
});
