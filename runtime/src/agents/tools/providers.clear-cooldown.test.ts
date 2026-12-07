import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearSharedRouterClearApprovalsForTest,
  consumeSharedRouterClearApproval,
} from "../../gateway/server-methods/shared-router-clear-approval.js";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  raiseTakeOnApprovalCard: vi.fn(),
}));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async <T>(fn: (client: { request: typeof mocks.request }) => Promise<T>) =>
    await fn({ request: mocks.request }),
}));

vi.mock("./policy/take-on-card.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy/take-on-card.js")>()),
  raiseTakeOnApprovalCard: mocks.raiseTakeOnApprovalCard,
}));

import { createProvidersTool } from "./providers.js";

describe("providers tool clear_cooldown shared-router approval", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSharedRouterClearApprovalsForTest();
  });

  afterEach(() => {
    clearSharedRouterClearApprovalsForTest();
  });

  it("never forwards an agent-supplied confirmSharedRouter boolean and raises an operator approval card that mints a scoped one-shot token on yes", async () => {
    mocks.request
      .mockResolvedValueOnce({
        ok: true,
        cleared: ["anthropic:via:cliproxy:a1"],
        routerHolds: [
          {
            profileId: "anthropic:via:cliproxy:a1",
            routerStillHolding: true,
            requiresConfirm: true,
            note: "Confirm shared router clear.",
          },
        ],
      })
      .mockResolvedValueOnce({
        ok: true,
        cleared: ["anthropic:via:cliproxy:a1"],
      });
    mocks.raiseTakeOnApprovalCard.mockResolvedValue("yes");

    const tool = createProvidersTool({ agentId: "main", sessionKey: "agent:main:webchat:1" });
    const result = (await tool.execute("call-1", {
      action: "clear_cooldown",
      profileId: "anthropic:via:cliproxy:a1",
      confirmSharedRouter: true,
    })) as Record<string, unknown>;

    expect(result.status).toBe("ok");
    expect(mocks.request).toHaveBeenCalledTimes(2);
    // First call MUST NOT forward the spoofed confirmSharedRouter boolean.
    expect(mocks.request.mock.calls[0]).toEqual(["cooldowns.clear", { profileId: "anthropic:via:cliproxy:a1" }]);
    expect(mocks.raiseTakeOnApprovalCard).toHaveBeenCalledTimes(1);

    // Second call carries a server-issued one-shot token scoped strictly to the approved profileId.
    const secondPayload = mocks.request.mock.calls[1]?.[1] as {
      profileId?: string;
      sharedRouterApprovalToken?: string;
      confirmSharedRouter?: unknown;
    };
    expect(secondPayload.profileId).toBe("anthropic:via:cliproxy:a1");
    expect(secondPayload.confirmSharedRouter).toBeUndefined();
    expect(typeof secondPayload.sharedRouterApprovalToken).toBe("string");
    const approved = consumeSharedRouterClearApproval(secondPayload.sharedRouterApprovalToken!);
    expect(approved ? [...approved] : null).toEqual(["anthropic:via:cliproxy:a1"]);
    // One-shot: second redemption attempt fails.
    expect(consumeSharedRouterClearApproval(secondPayload.sharedRouterApprovalToken!)).toBeNull();
  });

  it("does not retry with approval when the operator declines the card", async () => {
    mocks.request.mockResolvedValueOnce({
      ok: true,
      cleared: ["anthropic:via:cliproxy:a1"],
      routerHolds: [
        {
          profileId: "anthropic:via:cliproxy:a1",
          routerStillHolding: true,
          requiresConfirm: true,
          note: "Confirm shared router clear.",
        },
      ],
    });
    mocks.raiseTakeOnApprovalCard.mockResolvedValue("no");

    const tool = createProvidersTool({ agentId: "main", sessionKey: "agent:main:webchat:1" });
    const result = (await tool.execute("call-2", {
      action: "clear_cooldown",
      profileId: "anthropic:via:cliproxy:a1",
      confirmSharedRouter: true,
    })) as Record<string, unknown>;

    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      status: "ok",
      profileId: "anthropic:via:cliproxy:a1",
      approvalRequired: true,
      approvalOutcome: "no",
    });
  });

  it("reports plainly when an adapter has no router cooldown-clear hook", async () => {
    mocks.request.mockResolvedValueOnce({
      ok: true,
      cleared: ["anthropic:via:other:a1"],
      routerHolds: [
        {
          profileId: "anthropic:via:other:a1",
          routerStillHolding: false,
          upstreamNotChecked: true,
          note: "Arc cleared its own cooldowns, but OtherRouter has no router cooldown-clear hook, so upstream router state was not checked.",
        },
      ],
    });

    const tool = createProvidersTool({ agentId: "main", sessionKey: "agent:main:webchat:1" });
    const result = (await tool.execute("call-3", {
      action: "clear_cooldown",
      profileId: "anthropic:via:other:a1",
    })) as Record<string, unknown>;

    expect(mocks.raiseTakeOnApprovalCard).not.toHaveBeenCalled();
    expect(String(result.note)).toContain("no cooldown-clear hook");
    expect(String(result.note)).toContain("not checked");
  });

  it("raises the operator approval card for a local (127.0.0.1) router and only executes after Allow", async () => {
    mocks.request
      .mockResolvedValueOnce({
        ok: true,
        cleared: ["google-antigravity:via:cliproxy:a2"],
        routerHolds: [
          {
            profileId: "google-antigravity:via:cliproxy:a2",
            routerStillHolding: true,
            requiresConfirm: true,
            note: "Arc cleared its own cooldowns, but clearing cooldown on CLIProxyAPI requires operator approval (briefly disables and re-enables the account on the router).",
          },
        ],
      })
      .mockResolvedValueOnce({
        ok: true,
        cleared: ["google-antigravity:via:cliproxy:a2"],
      });
    mocks.raiseTakeOnApprovalCard.mockResolvedValue("yes");

    const tool = createProvidersTool({ agentId: "main", sessionKey: "agent:main:webchat:1" });
    const result = (await tool.execute("call-local", {
      action: "clear_cooldown",
      profileId: "google-antigravity:via:cliproxy:a2",
    })) as Record<string, unknown>;

    expect(result.status).toBe("ok");
    expect(mocks.raiseTakeOnApprovalCard).toHaveBeenCalledTimes(1);
    expect(mocks.request).toHaveBeenCalledTimes(2);
    const retryPayload = mocks.request.mock.calls[1]?.[1] as { sharedRouterApprovalToken?: string };
    expect(typeof retryPayload.sharedRouterApprovalToken).toBe("string");
    const approved = consumeSharedRouterClearApproval(retryPayload.sharedRouterApprovalToken!);
    expect(approved ? [...approved] : null).toEqual(["google-antigravity:via:cliproxy:a2"]);
  });
});
