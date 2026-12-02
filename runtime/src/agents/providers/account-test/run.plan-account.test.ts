import { describe, expect, it, vi } from "vitest";
import { ADDRESS_CHECK_METHOD } from "./address.js";
import { runAccountTest, type AccountTestDeps, type ChatTestAnswer } from "./run.js";

// Trust review of arc #774 (A-1201-11), P1-1: Test on a Player One AI plan account never runs the router capability
// probe, which sends the account's key to `/v1/models`. The chat test still runs; another account's probe still does.

function deps(routerProbe: AccountTestDeps["routerProbe"]): AccountTestDeps {
  return {
    chatModel: () => ({ provider: "player-one-provider", model: "cheap" }),
    chatTest: vi.fn(
      async (params: { account?: string }): Promise<ChatTestAnswer> => ({
        provider: "player-one-provider",
        model: "player-one-provider/cheap",
        profileId: params.account ?? "",
        status: "ok",
        latencyMs: 10,
      }),
    ),
    ownTest: () => undefined,
    connection: vi.fn(),
    address: vi.fn(async () => ({ ok: true as const, method: ADDRESS_CHECK_METHOD })),
    routerProbe,
    now: () => 1_000,
    deadlineMs: 200,
  };
}

const report = { checkedAt: 1, wires: {}, notices: [] } as never;

describe("Test on a Player One AI plan account", () => {
  it("runs the chat test and no router probe", async () => {
    const routerProbe = vi.fn(async () => report);
    const result = await runAccountTest(
      { provider: "player-one-provider", account: "player-one-provider:plan-trial" },
      deps(routerProbe),
    );
    expect(result.ok).toBe(true);
    expect(routerProbe).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty("routerCapabilities");
  });

  it("still probes an account the operator connected by hand", async () => {
    const routerProbe = vi.fn(async () => report);
    await runAccountTest(
      { provider: "player-one-provider", account: "player-one-provider:default" },
      deps(routerProbe),
    );
    expect(routerProbe).toHaveBeenCalledWith("player-one-provider", "player-one-provider:default");
  });
});
