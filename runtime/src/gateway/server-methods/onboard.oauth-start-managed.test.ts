/**
 * onboard.oauth.start makes no account of Player One Trial (T-1207): its accounts come only from its own service, so
 * there is nothing to sign in to. A start naming it answers `managed_provider` before any device sign-in or OAuth
 * start is asked, while another provider still starts. Gateway tests mount no bundled extensions, so the manifest's
 * answer is stood in for here, as in providers.managed-accounts.test.ts. Both sign-in starters are replaced.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const starters = vi.hoisted(() => ({
  resolveProviderDeviceSignInWithPlugin: vi.fn(async (_params: unknown) => undefined),
  handleOnboardOAuthStart: vi.fn(async (_params: unknown) => ({
    ok: true as const,
    authUrl: "https://auth.example.test/authorize",
    sessionId: "session-1",
    flowType: "redirect",
  })),
}));

vi.mock("../../plugins/providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/providers.js")>()),
  isManagedAccountsProvider: ({ provider }: { provider: string | undefined | null }) =>
    provider?.trim().toLowerCase() === "player-one-trial",
}));
vi.mock("../../plugins/provider-runtime.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.runtime.js")>()),
  resolveProviderDeviceSignInWithPlugin: starters.resolveProviderDeviceSignInWithPlugin,
}));
vi.mock("../../agents/auth-profiles/oauth-start.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/oauth-start.js")>()),
  handleOnboardOAuthStart: starters.handleOnboardOAuthStart,
}));

const { onboardHandlers } = await import("./onboard.js");

const MANAGED = /managed for you: its accounts come only from its own service/;

async function start(params: Record<string, unknown>) {
  const respond = vi.fn();
  await onboardHandlers["onboard.oauth.start"]({
    params,
    respond: respond as never,
    context: { logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
    client: null,
    req: { type: "req", id: "req-1", method: "onboard.oauth.start" },
    isWebchatConnect: () => false,
  });
  expect(respond).toHaveBeenCalledTimes(1);
  return respond.mock.calls[0] as [boolean, Record<string, unknown> | undefined, { code: string; message: string }?];
}

describe("onboard.oauth.start for a managed provider", () => {
  beforeEach(() => {
    starters.resolveProviderDeviceSignInWithPlugin.mockClear();
    starters.handleOnboardOAuthStart.mockClear();
  });

  it("answers managed_provider for Player One Trial, in any case, before any sign-in starts", async () => {
    for (const provider of ["player-one-trial", " Player-One-Trial "]) {
      const [ok, payload, error] = await start({ provider, profileId: "player-one-trial:default" });
      expect(ok, provider).toBe(false);
      expect(payload, provider).toBeUndefined();
      expect(error?.code, provider).toBe("managed_provider");
      expect(error?.message, provider).toMatch(MANAGED);
    }
    expect(starters.resolveProviderDeviceSignInWithPlugin).not.toHaveBeenCalled();
    expect(starters.handleOnboardOAuthStart).not.toHaveBeenCalled();
  });

  it("still starts another provider's sign-in", async () => {
    const [ok, payload, error] = await start({ provider: "openai" });
    expect(error?.code).not.toBe("managed_provider");
    expect(ok).toBe(true);
    expect(payload).toEqual({
      authUrl: "https://auth.example.test/authorize",
      sessionId: "session-1",
      flowType: "redirect",
    });
    expect(starters.handleOnboardOAuthStart).toHaveBeenCalledTimes(1);
  });
});
