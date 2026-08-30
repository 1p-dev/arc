import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  callback: vi.fn(),
  refresh: vi.fn(),
  remove: vi.fn(),
}));

// Only the four OAuth handlers are still registered here. `onboard.status` and
// its backfill became gateway methods in chunk 11 unit 3, so doubling them here
// would double nothing.
vi.mock("../../easyclaw/src/agents/auth-profiles/oauth-callback.js", () => ({
  handleOnboardOAuthCallback: auth.callback,
}));
vi.mock("../../plugin/src/onboard-auth.js", () => ({
  handleOnboardAuthRemove: auth.remove,
  handleOnboardOAuthCallback: auth.callback,
  handleOnboardOAuthRefresh: auth.refresh,
}));

import { registerOnboardRpcs } from "../../plugin/src/rpc/onboard.js";

describe("onboard provider change events", () => {
  const handlers = new Map<string, (request: any) => Promise<void>>();

  beforeEach(() => {
    handlers.clear();
    auth.callback.mockReset().mockResolvedValue({ ok: true, profileId: "anthropic:default" });
    auth.remove.mockReset().mockResolvedValue({ ok: true });
    auth.refresh.mockReset().mockResolvedValue({
      ok: true,
      profileId: "anthropic:default",
      expiresAt: "2026-07-27T12:00:00.000Z",
    });
    registerOnboardRpcs(
      {
        logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
        registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
          handlers.set(name, handler);
        },
      } as any,
      "state",
    );
  });

  it.each([
    ["onboard.auth.remove", { profileId: "anthropic:default" }],
    ["onboard.oauth.refresh", { provider: "anthropic", profileId: "anthropic:default" }],
  ])("broadcasts the credential change after %s succeeds", async (method, params) => {
    const broadcast = vi.fn();
    const respond = vi.fn();

    await handlers.get(method)!({ params, respond, context: { broadcast } });

    expect(broadcast).toHaveBeenCalledOnce();
    expect(broadcast).toHaveBeenCalledWith("config.changed", {
      reasons: ["auth:providers.changed"],
    });
    expect(respond).toHaveBeenCalledWith(true, expect.any(Object));
  });

  it("still reports the durable credential write when broadcasting fails", async () => {
    const respond = vi.fn();
    const broadcast = vi.fn(() => {
      throw new Error("listener failed");
    });

    await handlers.get("onboard.oauth.refresh")!({
      params: { provider: "anthropic", profileId: "anthropic:default" },
      respond,
      context: { broadcast },
    });

    expect(broadcast).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledWith(true, expect.any(Object));
  });

  it("returns an RPC error and does not broadcast when auth removal fails", async () => {
    const respond = vi.fn();
    const broadcast = vi.fn();
    auth.remove.mockResolvedValue({ ok: false, error: "auth profile storage is unavailable" });

    await handlers.get("onboard.auth.remove")!({
      params: { profileId: "anthropic:default" },
      respond,
      context: { broadcast },
    });

    expect(broadcast).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(false, undefined, {
      code: "onboard_auth_remove_failed",
      message: "auth profile storage is unavailable",
    });
  });

  it("registers the two remaining handlers and nothing else", () => {
    // `onboard.auth.clearCooldown` is the legacy lock-free cooldown writer and
    // was never to come back. The other two left for the gateway and must not
    // be re-registered here: a method registered on both sides is worse than
    // one registered on neither, because which one answers depends on load
    // order.
    expect(handlers.has("onboard.auth.clearCooldown")).toBe(false);
    expect(handlers.has("providers.migrateFromEnv")).toBe(false); // gateway, unit 2
    expect(handlers.has("onboard.status")).toBe(false); // gateway, unit 3
    expect(handlers.has("onboard.oauth.start")).toBe(false); // gateway, unit 4
    expect(handlers.has("onboard.oauth.callback")).toBe(false); // gateway, unit 5
    // What unit 6 will take. When this list is empty the plugin registers no
    // gateway methods at all and `registerOnboardRpcs` goes with it.
    expect([...handlers.keys()].toSorted()).toEqual([
      "onboard.auth.remove",
      "onboard.oauth.refresh",
    ]);
  });
});

describe("onboard.oauth.callback as a gateway method", () => {
  // The row this replaces used to sit in the plugin `it.each` above. The
  // behaviour did not change in unit 5 -- only which side registers it -- so the
  // pin follows the handler rather than being dropped.
  it("broadcasts the credential change after a successful connect", async () => {
    const { onboardHandlers } = await import(
      "../../easyclaw/src/gateway/server-methods/onboard.js"
    );
    auth.callback.mockResolvedValue({ ok: true, profileId: "anthropic:default" });
    const broadcast = vi.fn();
    const respond = vi.fn();

    await onboardHandlers["onboard.oauth.callback"]!({
      params: { sessionId: "session", callbackUrl: "callback" },
      respond,
      context: { broadcast, logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
    } as never);

    expect(broadcast).toHaveBeenCalledWith("config.changed", {
      reasons: ["auth:providers.changed"],
    });
    expect(respond).toHaveBeenCalledWith(true, { profileId: "anthropic:default" });
  });

  it("still reports the durable credential write when broadcasting throws", async () => {
    // The credential is already stored. A broken UI listener must not turn a
    // successful connect into a reported failure the operator then retries --
    // retrying an OAuth connect is not free, it burns the pending session.
    const { onboardHandlers } = await import(
      "../../easyclaw/src/gateway/server-methods/onboard.js"
    );
    auth.callback.mockResolvedValue({ ok: true, profileId: "anthropic:default" });
    const respond = vi.fn();

    await onboardHandlers["onboard.oauth.callback"]!({
      params: { sessionId: "session", callbackUrl: "callback" },
      respond,
      context: {
        broadcast: vi.fn(() => {
          throw new Error("listener failed");
        }),
        logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
    } as never);

    expect(respond).toHaveBeenCalledWith(true, { profileId: "anthropic:default" });
  });
});
