import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  callback: vi.fn(),
  refresh: vi.fn(),
  remove: vi.fn(),
}));

// Only the four OAuth handlers are still registered here. `onboard.status` and
// its backfill became gateway methods in chunk 11 unit 3, so doubling them here
// would double nothing.
vi.mock("../../plugin/src/onboard-auth.js", () => ({
  handleOnboardAuthRemove: auth.remove,
  handleOnboardOAuthCallback: auth.callback,
  handleOnboardOAuthRefresh: auth.refresh,
  handleOnboardOAuthStart: vi.fn(async () => ({ ok: false, error: "unused" })),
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
    ["onboard.oauth.callback", { sessionId: "session", callbackUrl: "callback" }],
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

  it("registers the four OAuth handlers and nothing else", () => {
    // `onboard.auth.clearCooldown` is the legacy lock-free cooldown writer and
    // was never to come back. The other two left for the gateway and must not
    // be re-registered here: a method registered on both sides is worse than
    // one registered on neither, because which one answers depends on load
    // order.
    expect(handlers.has("onboard.auth.clearCooldown")).toBe(false);
    expect(handlers.has("providers.migrateFromEnv")).toBe(false); // gateway, unit 2
    expect(handlers.has("onboard.status")).toBe(false); // gateway, unit 3
    expect([...handlers.keys()].toSorted()).toEqual([
      "onboard.auth.remove",
      "onboard.oauth.callback",
      "onboard.oauth.refresh",
      "onboard.oauth.start",
    ]);
  });
});
