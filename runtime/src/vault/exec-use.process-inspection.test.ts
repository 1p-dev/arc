/**
 * The Vault half of the process-inspection guard: the request it raises must
 * reach the operator the way an item request does, in the bell, with a link to
 * the request (#753 E). Before this the row was written to the Vault and
 * nothing told anyone, while the agent was told "a request has been sent".
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../projects/store.js")>()),
  getProject: (projectId: string) => (projectId === "project-voice" ? { id: projectId, name: "Voice line" } : null),
}));

// The context's project comes from the session index; the request row carries
// its own, which is the one the operator is asked about.
vi.mock("./access.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./access.js")>()),
  createVaultAgentContext: (context: { agentId: string; sessionKey?: string }, input: Record<string, unknown>) => ({
    principalType: "agent",
    principalId: context.agentId,
    agentId: context.agentId,
    sessionKey: context.sessionKey,
    projectId: "project-voice",
    ...input,
  }),
}));

const { checkVaultExecProcessInspection } = await import("./exec-use.js");

const pendingRequest = {
  id: "cap-req-1",
  capabilityId: "capability:process-inspection",
  requester: { principalType: "agent", principalId: "worker-1", projectId: "project-voice" },
  target: { principalType: "agent", principalId: "worker-1", projectId: "project-voice" },
  reason: "Reads another process's /proc entry (environment, memory, maps or descriptors)",
  status: "pending",
  createdAt: 1,
  expiresAt: 2,
};

function service(overrides: Record<string, unknown> = {}) {
  return {
    authorizeCapability: vi.fn(async () => false),
    requestCapabilityAccess: vi.fn(async () => ({ status: "pending", request: pendingRequest })),
    ...overrides,
  };
}

const input = {
  agentId: "worker-1",
  sessionKey: "agent:worker-1:aa:chat-1",
  workspaceDir: "/workspace/worker-1",
  reason: pendingRequest.reason,
};

describe("checkVaultExecProcessInspection", () => {
  it("puts a queued request in the operator's notifications, linked to the request", async () => {
    const notifyOperator = vi.fn(async () => ({ requestId: "bell-1", deduplicated: false }));
    const vault = service();

    const result = await checkVaultExecProcessInspection(input, {
      getService: async () => vault as never,
      notifyOperator,
    });

    expect(result).toEqual({ granted: false, requested: true });
    expect(notifyOperator).toHaveBeenCalledTimes(1);
    const asked = (notifyOperator.mock.calls[0] as unknown[] | undefined)?.[0] as {
      dedupeKey?: string;
      action?: unknown;
      source?: unknown;
      question: string;
    };
    // The key the capability decision already cancels on, so deciding it on
    // the Vault page takes it out of the bell.
    expect(asked.dedupeKey).toBe("vault-capability:cap-req-1");
    expect(asked.action).toEqual({
      kind: "open_path",
      path: "/manage/vault?request=cap-req-1",
      label: "Review in Vault",
    });
    expect(asked.source).toMatchObject({ kind: "agent", agentId: "worker-1", sessionKey: "agent:worker-1:aa:chat-1" });
    expect(asked.question).toMatch(
      /is asking for Process inspection in “Voice line” \(Reads another process's \/proc entry/u,
    );
    expect(asked.question).toContain("/manage/vault?request=cap-req-1");
  });

  it("raises nothing when the agent already holds the grant", async () => {
    const notifyOperator = vi.fn(async () => ({ requestId: "bell-1", deduplicated: false }));
    const vault = service({ authorizeCapability: vi.fn(async () => true) });

    const result = await checkVaultExecProcessInspection(input, {
      getService: async () => vault as never,
      notifyOperator,
    });

    expect(result).toEqual({ granted: true, requested: false });
    expect(vault.requestCapabilityAccess).not.toHaveBeenCalled();
    expect(notifyOperator).not.toHaveBeenCalled();
  });

  it("keeps the queued request when the bell cannot be written: the Vault page still lists it", async () => {
    const vault = service();

    const result = await checkVaultExecProcessInspection(input, {
      getService: async () => vault as never,
      notifyOperator: vi.fn(async () => {
        throw new Error("operator store unavailable");
      }),
    });

    expect(result).toEqual({ granted: false, requested: true });
  });
});
