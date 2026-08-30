import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  callback: vi.fn(),
  refresh: vi.fn(),
  remove: vi.fn(),
}));

/**
 * Every onboard method that changes a credential now lives in the gateway's
 * handler map -- unit 3 took status, 4 took start, 5 took the callback, 6 the
 * last two -- so this file doubles the gateway modules, not the plugin.
 * `registerOnboardRpcs` no longer exists to register anything.
 */
vi.mock("../../easyclaw/src/agents/auth-profiles/oauth-callback.js", () => ({
  handleOnboardOAuthCallback: auth.callback,
}));
vi.mock("../../easyclaw/src/agents/auth-profiles/auth-remove.js", () => ({
  handleOnboardAuthRemove: auth.remove,
}));
vi.mock("../../easyclaw/src/agents/auth-profiles/auth-refresh.js", () => ({
  handleOnboardOAuthRefresh: auth.refresh,
}));


describe("the onboard gateway methods that change credentials", () => {
  // The row this replaces used to sit in the plugin `it.each` above. The
  // behaviour did not change in unit 5 -- only which side registers it -- so the
  // pin follows the handler rather than being dropped.
  it.each([
    ["onboard.oauth.callback", { sessionId: "session", callbackUrl: "callback" }],
    ["onboard.auth.remove", { profileId: "anthropic:default" }],
    ["onboard.oauth.refresh", { provider: "anthropic", profileId: "anthropic:default" }],
  ])("broadcasts the credential change after %s succeeds", async (method, params) => {
    // The plugin-side version of this table is gone: unit 6 moved the last two
    // handlers, so `registerOnboardRpcs` registers nothing and no longer
    // exists. Same three methods, same assertion, now against the gateway map.
    const { onboardHandlers } = await import(
      "../../easyclaw/src/gateway/server-methods/onboard.js"
    );
    auth.callback.mockResolvedValue({ ok: true, profileId: "anthropic:default" });
    auth.remove.mockResolvedValue({ ok: true });
    auth.refresh.mockResolvedValue({
      ok: true,
      profileId: "anthropic:default",
      expiresAt: "2026-07-27T12:00:00.000Z",
    });
    const broadcast = vi.fn();
    const respond = vi.fn();

    await onboardHandlers[method]!({
      params,
      respond,
      context: { broadcast, logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
    } as never);

    expect(broadcast).toHaveBeenCalledOnce();
    expect(broadcast).toHaveBeenCalledWith("config.changed", {
      reasons: ["auth:providers.changed"],
    });
    expect(respond).toHaveBeenCalledWith(true, expect.any(Object));
  });

  it("does NOT broadcast when the handler reports failure", async () => {
    // The guard that keeps a failed removal from telling every UI that auth
    // changed, which would send them all to re-read a store that did not move.
    const { onboardHandlers } = await import(
      "../../easyclaw/src/gateway/server-methods/onboard.js"
    );
    auth.remove.mockResolvedValue({ ok: false, error: "auth profile storage is unavailable" });
    const broadcast = vi.fn();
    const respond = vi.fn();

    await onboardHandlers["onboard.auth.remove"]!({
      params: { profileId: "anthropic:default" },
      respond,
      context: { broadcast, logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
    } as never);

    expect(broadcast).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(false, undefined, {
      code: "onboard_auth_remove_failed",
      message: "auth profile storage is unavailable",
    });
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
