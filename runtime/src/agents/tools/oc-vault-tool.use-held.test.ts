import { beforeEach, describe, expect, it, vi } from "vitest";
import { VaultAccessDeniedError } from "../../vault/service.js";

const requestAccess = vi.fn();
const requestUse = vi.fn();
const checkItemAccess = vi.fn();

vi.mock("../../vault/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/runtime.js")>()),
  getVaultService: async () => ({ requestAccess, requestUse, checkItemAccess }),
}));

vi.mock("../../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../projects/store.js")>()),
  getProject: (projectId: string) => ({ id: projectId, name: "Player One" }),
}));

const { createOcVaultTool } = await import("./oc-vault-tool.js");

/**
 * A production key is held back from an agent by a block (a deny grant) between jobs and lent one
 * job at a time. Its old allow grant still stands, so `access_request` answered "already_granted" while exec refused
 * the key, and the agent retried with no way to learn why. The answer now says the use is held and how to ask for a
 * loan. Who may use the key is unchanged.
 */
const allowGrant = {
  id: "grant-allow",
  itemId: "item-1",
  principalType: "agent",
  principalId: "worker-a",
  projectId: "project-a",
  effect: "allow",
  actions: ["discover", "use", "manage", "share", "delete"],
};

function tool() {
  const created = createOcVaultTool(
    {
      agentId: "worker-a",
      sessionKey: "agent:worker-a:chat-1",
      projectId: "project-a",
      config: { agents: { list: [{ id: "worker-a" }, { id: "worker-b" }] } },
    } as never,
    { notifyOperator: vi.fn(), resolveProjectId: (value) => value },
  );
  if (!created) {
    throw new Error("expected oc_vault");
  }
  return created;
}

async function call(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await tool().execute("call-1", params);
  return JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
}

const ref = { source: "vault", provider: "player-one", id: "item-1" };

beforeEach(() => {
  requestAccess.mockReset().mockResolvedValue({ status: "already-granted", grant: allowGrant });
  requestUse.mockReset();
  checkItemAccess.mockReset();
});

describe("oc_vault when an allow grant stands but a block holds the use", () => {
  it("access_request for itself answers use_held and how to ask for a loan, not already_granted", async () => {
    // A block on the item hides it from the agent: the use check refuses.
    checkItemAccess.mockRejectedValue(new VaultAccessDeniedError("not_visible"));
    const body = await call({ action: "access_request", ref, access: "use", reason: "deploy" });
    expect(body).toMatchObject({ ok: false, status: "use_held", grant: { id: "grant-allow" } });
    expect(body.message).toContain("a block (a deny grant) on the same item holds its use");
    expect(body.message).toContain("lend it to you for this job");
  });

  it("access_request for itself answers use_held when the item is visible but use is refused", async () => {
    checkItemAccess.mockResolvedValue({ item: { id: "item-1" }, allowed: false });
    const body = await call({ action: "access_request", ref, access: "use", reason: "deploy" });
    expect(body).toMatchObject({ ok: false, status: "use_held" });
  });

  it("access_request still answers already_granted when the agent can use the item", async () => {
    checkItemAccess.mockResolvedValue({ item: { id: "item-1" }, allowed: true });
    const body = await call({ action: "access_request", ref, access: "use", reason: "deploy" });
    expect(body).toEqual({ ok: true, status: "already_granted", grant: allowGrant });
  });

  it("access_request for another agent answers already_granted: the asker's own use says nothing about theirs", async () => {
    checkItemAccess.mockRejectedValue(new VaultAccessDeniedError("not_visible"));
    requestAccess.mockResolvedValue({
      status: "already-granted",
      grant: { ...allowGrant, principalId: "worker-b" },
    });
    const body = await call({
      action: "access_request",
      ref,
      access: "use",
      principalType: "agent",
      principalId: "worker-b",
      reason: "deploy",
    });
    expect(body).toMatchObject({ ok: true, status: "already_granted" });
  });

  it("request (a use binding) answers use_held when the grant stands but the use check refuses", async () => {
    checkItemAccess.mockRejectedValue(new VaultAccessDeniedError("not_visible"));
    const body = await call({
      action: "request",
      ref,
      consumer: "deploy",
      purpose: "deploy the site",
      policy: { protocol: "command" },
    });
    expect(body).toMatchObject({ ok: false, status: "use_held" });
    expect(requestUse).not.toHaveBeenCalled();
  });
});
