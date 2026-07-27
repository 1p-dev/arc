import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  callback: vi.fn(),
  refresh: vi.fn(),
  remove: vi.fn(),
}));

vi.mock("../../plugin/src/onboard-auth.js", () => ({
  backfillAccountProfiles: vi.fn(async () => undefined),
  checkOnboardStatus: vi.fn(() => ({ hasCredentials: true, providers: [], sources: [] })),
  handleMigrateProviderFromEnv: vi.fn(async () => ({ ok: true })),
  handleOnboardAuthRemove: auth.remove,
  handleOnboardOAuthCallback: auth.callback,
  handleOnboardOAuthRefresh: auth.refresh,
  handleOnboardOAuthStart: vi.fn(async () => ({ ok: false, error: "unused" })),
}));

vi.mock("../../plugin/src/openclaw-paths.js", () => ({
  getCanonicalAuthDir: () => "unused",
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
});
