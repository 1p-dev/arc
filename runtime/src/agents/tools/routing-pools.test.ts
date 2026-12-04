import { describe, expect, it, vi } from "vitest";
import type { AccountPool } from "../routing/pools-store.js";
import { runRoutingPoolAction } from "./routing-pools.js";

const STUDIO: AccountPool = {
  id: "studio",
  name: "Studio Pool",
  isDefault: false,
  accountOrder: ["anthropic:studio"],
  strategy: { kind: "inherit" },
};

const CLIENT_X: AccountPool = {
  id: "client-x",
  name: "Client X",
  isDefault: false,
  accountOrder: ["openai:client-x"],
  strategy: { kind: "auto" },
};

describe("routing tool pool actions & cross-payer confirm guard", () => {
  it("assigns a pool inside project.allowedPools immediately without raising a card", async () => {
    const rpcMock = vi.fn(async () => ({ ok: true }));
    const rpc = rpcMock as unknown as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["rpc"]>;
    const askAccess = vi.fn();

    const res = await runRoutingPoolAction(
      "assign_pool",
      { poolId: "studio" },
      {
        sessionKey: "agent:main:aa:chat-1",
        rpc,
        askAccess,
        readPool: (id) => (id === "studio" ? STUDIO : undefined),
        readSessionProject: () => ({
          id: "proj-1",
          name: "Studio Project",
          allowedPools: ["default", "studio"],
          defaultPoolId: "studio",
        }),
      },
    );

    expect(res).toMatchObject({ status: "ok", scope: "session", poolId: "studio", poolName: "Studio Pool" });
    expect(rpcMock).toHaveBeenCalledWith("sessions.patch", {
      key: "agent:main:aa:chat-1",
      poolId: "studio",
      poolAssignedBy: "agent",
      initiatedBy: "agent",
    });
    expect(askAccess).not.toHaveBeenCalled();
  });

  it("raises a pool-assign confirmation card when requesting a pool outside project.allowedPools", async () => {
    const rpc = vi.fn();
    const askAccess = vi.fn(async () => ({
      ok: true as const,
      message: "Waiting for operator confirmation.",
      requestId: "req-123",
      question: "main asks to use account pool Client X (paid by Client X (client-x))...",
      alreadyAsked: false,
    }));

    const res = await runRoutingPoolAction(
      "assign_pool",
      { poolId: "client-x", coversChildren: true, reason: "Need Client X OpenAI quota for this sprint." },
      {
        sessionKey: "agent:main:aa:chat-1",
        rpc,
        askAccess,
        readPool: (id) => (id === "client-x" ? CLIENT_X : undefined),
        readSessionProject: () => ({
          id: "proj-1",
          name: "Studio Project",
          allowedPools: ["studio"],
          defaultPoolId: "studio",
        }),
      },
    );

    expect(rpc).not.toHaveBeenCalled();
    expect(askAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        requesterId: "main",
        change: {
          kind: "pool-assign",
          poolId: "client-x",
          poolName: "Client X",
          payerSummary: "Client X (client-x)",
          targetKind: "session",
          targetId: "agent:main:aa:chat-1",
          coversChildren: true,
          projectId: "proj-1",
          projectName: "Studio Project",
        },
      }),
    );
    expect(res).toMatchObject({
      status: "pending",
      requiresConfirmation: true,
      requestId: "req-123",
      poolId: "client-x",
      payerSummary: "Client X (client-x)",
      coversChildren: true,
    });
  });

  it("always raises a pool-assign confirmation card for scope='agent' even inside caller project's allowedPools (P1-2)", async () => {
    const rpc = vi.fn();
    const askAccess = vi.fn(async () => ({
      ok: true as const,
      message: "Waiting for operator confirmation.",
      requestId: "req-agent-1",
      question: "main asks to bind agent worker to Studio Pool...",
      alreadyAsked: false,
    }));

    const res = await runRoutingPoolAction(
      "assign_pool",
      { poolId: "studio", scope: "agent", agentId: "worker" },
      {
        sessionKey: "agent:main:aa:chat-1",
        rpc,
        askAccess,
        readPool: (id) => (id === "studio" ? STUDIO : undefined),
        readSessionProject: () => ({
          id: "proj-1",
          name: "Studio Project",
          allowedPools: ["default", "studio"],
          defaultPoolId: "studio",
        }),
      },
    );

    expect(rpc).not.toHaveBeenCalled();
    expect(askAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        requesterId: "main",
        change: expect.objectContaining({
          kind: "pool-assign",
          poolId: "studio",
          targetKind: "agent",
          targetId: "worker",
        }),
      }),
    );
    expect(res).toMatchObject({
      status: "pending",
      requiresConfirmation: true,
      requestId: "req-agent-1",
      poolId: "studio",
    });
  });

  it("reports the calling session's Tier 1 poolId in action='pools' (P2-3)", async () => {
    const rpcMock = vi.fn(async () => ({ pools: [STUDIO], defaultPoolId: "default" }));
    const rpc = rpcMock as unknown as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["rpc"]>;

    const res = await runRoutingPoolAction(
      "pools",
      {},
      {
        sessionKey: "agent:main:aa:chat-1",
        rpc,
        readSessionEntry: () => ({ poolId: "studio", poolAssignedBy: "operator" }),
        readSessionProject: () => ({
          id: "proj-1",
          name: "Studio Project",
          allowedPools: ["studio"],
        }),
      },
    );

    expect(res).toMatchObject({
      status: "ok",
      activePoolId: "studio",
      activePoolSource: "session_explicit",
    });
  });
});
