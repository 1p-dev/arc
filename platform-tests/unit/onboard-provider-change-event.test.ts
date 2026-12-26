import { beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE } from "../../runtime/src/gateway/method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../../runtime/src/gateway/protocol/client-info.js";

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: [ADMIN_SCOPE],
    client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
  },
};

const auth = vi.hoisted(() => ({
  callback: vi.fn(),
  refresh: vi.fn(),
  remove: vi.fn(),
}));

/**
 * Every onboard method that changes a credential now lives in the runtime's
 * handler map -- unit 3 took status, 4 took start, 5 took the callback, 6 the
 * last two -- so this file doubles the runtime modules, not the plugin.
 * `registerOnboardRpcs` no longer exists to register anything.
 */
vi.mock("../../runtime/src/agents/auth-profiles/oauth-callback.js", () => ({
  handleOnboardOAuthCallback: auth.callback,
}));
vi.mock("../../runtime/src/agents/auth-profiles/auth-remove.js", () => ({
  handleOnboardAuthRemove: auth.remove,
  readProviderConfigEntries: vi.fn(async () => ({
    entries: [],
    modelsProviderKeys: [],
    authProfileKeys: [],
    authOrderKeys: [],
  })),
  removeProviderConfigEntries: vi.fn(async () => ({
    removedEntries: [],
    skippedEntries: [],
    removedModelsProvider: false,
    failed: false,
  })),
}));
vi.mock("../../runtime/src/agents/auth-profiles/auth-refresh.js", () => ({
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
    // exists. Same three methods, same assertion, now against the runtime map.
    const { onboardHandlers } = await import("../../runtime/src/gateway/server-methods/onboard.js");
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
      client: OPERATOR_CLIENT,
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
    const { onboardHandlers } = await import("../../runtime/src/gateway/server-methods/onboard.js");
    auth.remove.mockResolvedValue({ ok: false, error: "auth profile storage is unavailable" });
    const broadcast = vi.fn();
    const respond = vi.fn();

    await onboardHandlers["onboard.auth.remove"]!({
      params: { profileId: "anthropic:default" },
      respond,
      client: OPERATOR_CLIENT,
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
    const { onboardHandlers } = await import("../../runtime/src/gateway/server-methods/onboard.js");
    auth.callback.mockResolvedValue({ ok: true, profileId: "anthropic:default", outcome: "connected" });
    const respond = vi.fn();

    await onboardHandlers["onboard.oauth.callback"]!({
      params: { sessionId: "session", callbackUrl: "callback" },
      respond,
      client: OPERATOR_CLIENT,
      context: {
        broadcast: vi.fn(() => {
          throw new Error("listener failed");
        }),
        logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
    } as never);

    expect(respond).toHaveBeenCalledWith(true, { profileId: "anthropic:default", outcome: "connected" });
  });

  it("announces the account a wrong-account reconnect wrote, and fails the reconnect in its own words", async () => {
    // The browser signed in as D1 while the operator was reconnecting D3. D1's
    // credential did change, so every UI must re-read it; D3 did not, so the
    // operator must be told the reconnect failed rather than see a success.
    const { onboardHandlers } = await import("../../runtime/src/gateway/server-methods/onboard.js");
    auth.callback.mockResolvedValue({
      ok: false,
      code: "other_account",
      wroteProfileId: "anthropic:d1",
      error: "That sign-in was for Claude (D1), which is already connected, so Claude (D3) was not reconnected.",
    });
    const broadcast = vi.fn();
    const respond = vi.fn();

    await onboardHandlers["onboard.oauth.callback"]!({
      params: { sessionId: "session", callbackUrl: "callback" },
      respond,
      client: OPERATOR_CLIENT,
      context: { broadcast, logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
    } as never);

    expect(broadcast).toHaveBeenCalledExactlyOnceWith("config.changed", { reasons: ["auth:providers.changed"] });
    expect(respond).toHaveBeenCalledWith(false, undefined, {
      code: "onboard_oauth_other_account",
      message: "That sign-in was for Claude (D1), which is already connected, so Claude (D3) was not reconnected.",
      details: { reason: "other_account" },
    });
  });

  it("does NOT broadcast a callback that failed before writing anything", async () => {
    const { onboardHandlers } = await import("../../runtime/src/gateway/server-methods/onboard.js");
    auth.callback.mockResolvedValue({
      ok: false,
      code: "session_restarted",
      error: "This sign-in expired because Arc restarted after it began. Start the sign-in again.",
    });
    const broadcast = vi.fn();
    const respond = vi.fn();

    await onboardHandlers["onboard.oauth.callback"]!({
      params: { sessionId: "session", callbackUrl: "callback" },
      respond,
      client: OPERATOR_CLIENT,
      context: { broadcast, logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
    } as never);

    expect(broadcast).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(false, undefined, {
      code: "onboard_oauth_failed",
      message: "This sign-in expired because Arc restarted after it began. Start the sign-in again.",
      details: { reason: "session_restarted" },
    });
  });

  it("hands the callback the row the UI started from, for a failure whose session is gone", async () => {
    const { onboardHandlers } = await import("../../runtime/src/gateway/server-methods/onboard.js");
    auth.callback.mockResolvedValue({ ok: false, code: "session_used", error: "used" });

    await onboardHandlers["onboard.oauth.callback"]!({
      params: { sessionId: "session", callbackUrl: "callback", profileId: "anthropic:d3" },
      respond: vi.fn(),
      client: OPERATOR_CLIENT,
      context: { broadcast: vi.fn(), logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
    } as never);

    expect(auth.callback).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: "session", callbackUrl: "callback", profileId: "anthropic:d3" }),
    );
  });

  it("answers a callback that threw with what happened and what to do, not the bare throw", async () => {
    const { onboardHandlers } = await import("../../runtime/src/gateway/server-methods/onboard.js");
    auth.callback.mockRejectedValue(new Error("vault locked"));
    const respond = vi.fn();

    await onboardHandlers["onboard.oauth.callback"]!({
      params: { sessionId: "session", callbackUrl: "callback" },
      respond,
      client: OPERATOR_CLIENT,
      context: { broadcast: vi.fn(), logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
    } as never);

    expect(respond).toHaveBeenCalledExactlyOnceWith(false, undefined, {
      code: "onboard_oauth_error",
      message: "The sign-in could not finish because of an error in Arc (vault locked). Start the sign-in again.",
      details: { reason: "internal_error" },
    });
  });
});
