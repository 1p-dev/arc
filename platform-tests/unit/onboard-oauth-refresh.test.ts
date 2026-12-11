import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useVitestBundledPlugins } from "../helpers/vitest-bundled-plugins.js";

useVitestBundledPlugins(["anthropic", "anthropic-subscription", "openai-codex"]);

const coreAuth = vi.hoisted(() => ({
  loadAuthProfileStore: vi.fn(),
  upsertAuthProfileAccount: vi.fn(),
  writeOAuthDiagnosticEvent: vi.fn(),
}));
const providerRefresh = vi.hoisted(() => ({ refreshProviderOAuthProfile: vi.fn() }));

vi.mock("player-one/plugin-sdk/provider-auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...coreAuth,
}));
// The account write moved into the runtime in chunk 11 unit 3, and the runtime
// module calls `upsertAuthProfileAccount` from `profiles.ts` directly rather
// than through `provider-auth`. Doubled only on the seam above, the spy these
// tests assert on would never be called and the real store writer would run.
vi.mock("../../runtime/src/agents/auth-profiles/profiles.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  upsertAuthProfileAccount: coreAuth.upsertAuthProfileAccount,
}));
vi.mock("player-one/plugin-sdk/provider-oauth-refresh", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...providerRefresh,
}));
// The handler moved into the runtime in chunk 11 unit 6 and imports these
// directly rather than through the seams above: `provider-refresh.ts` for the
// exchange, `store.ts` for the profile lookup. Doubled only on the seams these
// spies would never be called and the real refresh would run.
vi.mock("../../runtime/src/agents/auth-profiles/provider-refresh.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  refreshProviderOAuthProfile: providerRefresh.refreshProviderOAuthProfile,
}));
vi.mock("../../runtime/src/agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadAuthProfileStore: coreAuth.loadAuthProfileStore,
}));
vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  withLoopbackGateway: vi.fn(),
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: vi.fn(),
  shouldFallbackToLoopbackSubagent: vi.fn(() => false),
  createLoopbackGatewaySubagentBackend: vi.fn(),
}));

import { handleOnboardOAuthRefresh } from "../../runtime/src/agents/auth-profiles/auth-refresh.js";

type OAuthCredential = {
  type: "oauth";
  provider: string;
  access: string;
  refresh: string;
  expires: number;
  idToken?: string;
};

const OPENAI_AUTH = "https://api.openai.com/auth";
const OPENAI_PROFILE = "https://api.openai.com/profile";

function credential(provider: string, name: string): OAuthCredential {
  return {
    type: "oauth",
    provider,
    access: `${name}-access-private`,
    refresh: `${name}-refresh-private`,
    expires: Date.now() + 60 * 60_000,
  };
}

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function logger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

describe("handleOnboardOAuthRefresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    coreAuth.loadAuthProfileStore.mockReturnValue({ version: 1, profiles: {} });
    coreAuth.upsertAuthProfileAccount.mockResolvedValue({ version: 1, profiles: {} });
  });

  it("sends exact manual intent to the gateway and uses only fresh Codex claims", async () => {
    const staleIdToken = makeJwt({
      email: "codex@example.test",
      [OPENAI_AUTH]: { chatgpt_plan_type: "plus", chatgpt_account_id: "account-1" },
    });
    const freshAccess = makeJwt({
      [OPENAI_PROFILE]: { email: "codex@example.test" },
      [OPENAI_AUTH]: { chatgpt_plan_type: "pro", chatgpt_account_id: "account-1" },
    });
    coreAuth.loadAuthProfileStore.mockReturnValue({
      version: 1,
      profiles: {
        "openai-codex:default": credential("openai-codex", "default"),
        "openai-codex:second": {
          ...credential("openai-codex", "second"),
          idToken: staleIdToken, // secret-scan-ok: synthetic JWT fixture
        },
      },
    });
    const refreshed = {
      ...credential("openai-codex", "second"),
      access: freshAccess,
      refresh: "rotated-refresh-private",
      expires: Date.now() + 60 * 60_000,
    };
    providerRefresh.refreshProviderOAuthProfile.mockResolvedValue({
      status: "updated",
      store: { version: 1, profiles: { "openai-codex:second": refreshed } },
      credential: refreshed,
    });

    const result = await handleOnboardOAuthRefresh({
      provider: "openai-codex",
      profileId: "openai-codex:second",
      stateDir: "/unused",
      log: logger(),
    });

    expect(result).toEqual({
      ok: true,
      profileId: "openai-codex:second",
      expiresAt: new Date(refreshed.expires).toISOString(),
    });
    expect(coreAuth.loadAuthProfileStore).toHaveBeenCalledWith({
      mode: "canonical-no-external-sync",
    });
    expect(providerRefresh.refreshProviderOAuthProfile).toHaveBeenCalledWith({
      profileId: "openai-codex:second",
      provider: "openai-codex",
      source: "manual_refresh",
      force: true,
    });
    expect(coreAuth.upsertAuthProfileAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: "openai-codex:second",
        expectedOAuthCredential: {
          access: freshAccess,
          expires: refreshed.expires,
        },
        account: expect.objectContaining({
          planLabel: "ChatGPT Pro",
          accountId: "account-1",
          tokenFingerprint: createHash("sha256").update(freshAccess).digest("hex").slice(0, 16),
        }),
      }),
    );
    expect(coreAuth.writeOAuthDiagnosticEvent).not.toHaveBeenCalled();
  });

  it("uses the gateway's fresh id token for Codex metadata", async () => {
    const current = credential("openai-codex", "default");
    const freshIdToken = makeJwt({
      email: "fresh@example.com",
      [OPENAI_AUTH]: { chatgpt_plan_type: "team", chatgpt_account_id: "account-fresh" },
    });
    const refreshed = {
      ...current,
      access: "opaque-fresh-access-private",
      refresh: "fresh-refresh-private",
      expires: Date.now() + 60 * 60_000,
    };
    coreAuth.loadAuthProfileStore.mockReturnValue({
      version: 1,
      profiles: { "openai-codex:default": current },
    });
    providerRefresh.refreshProviderOAuthProfile.mockResolvedValue({
      status: "updated",
      store: { version: 1, profiles: { "openai-codex:default": refreshed } },
      credential: refreshed,
      freshIdToken,
    });

    await handleOnboardOAuthRefresh({
      provider: "openai-codex",
      profileId: "openai-codex:default",
      stateDir: "/unused",
      log: logger(),
    });

    expect(coreAuth.upsertAuthProfileAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        account: expect.objectContaining({
          email: "fresh@example.com",
          planLabel: "ChatGPT Team",
          accountId: "account-fresh",
        }),
      }),
    );
  });

  it("refreshes Anthropic metadata with the gateway-returned credential only", async () => {
    const current = credential("anthropic", "default");
    const refreshed = {
      ...current,
      access: "anthropic-fresh-access-private",
      refresh: "anthropic-fresh-refresh-private",
      expires: Date.now() + 60 * 60_000,
    };
    coreAuth.loadAuthProfileStore.mockReturnValue({
      version: 1,
      profiles: { "anthropic:default": current },
    });
    providerRefresh.refreshProviderOAuthProfile.mockResolvedValue({
      status: "updated",
      store: { version: 1, profiles: { "anthropic:default": refreshed } },
      credential: refreshed,
    });
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        account: {
          email: "max@example.com",
          full_name: "Max User",
          has_claude_max: true,
          uuid: "anthropic-user",
        },
        organization: {
          name: "Example",
          rate_limit_tier: "default_claude_max_20x",
          organization_type: "claude_max",
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await handleOnboardOAuthRefresh({
      provider: "anthropic",
      profileId: "anthropic:default",
      stateDir: "/unused",
      log: logger(),
    });

    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.anthropic.com/api/oauth/profile",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer anthropic-fresh-access-private",
        }),
      }),
    );
    expect(coreAuth.upsertAuthProfileAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: "anthropic:default",
        expectedOAuthCredential: {
          access: "anthropic-fresh-access-private",
          expires: refreshed.expires,
        },
        account: expect.objectContaining({
          planLabel: "Claude Max 20x",
          rateTier: "default_claude_max_20x",
        }),
      }),
    );
  });

  it("keeps the credential refresh successful when optional metadata recollection fails", async () => {
    const current = credential("anthropic", "default");
    const refreshed = {
      ...current,
      access: "fresh-access-private",
      refresh: "fresh-refresh-private",
      expires: Date.now() + 60 * 60_000,
    };
    coreAuth.loadAuthProfileStore.mockReturnValue({
      version: 1,
      profiles: { "anthropic:default": current },
    });
    providerRefresh.refreshProviderOAuthProfile.mockResolvedValue({
      status: "updated",
      store: { version: 1, profiles: { "anthropic:default": refreshed } },
      credential: refreshed,
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 })));

    await expect(
      handleOnboardOAuthRefresh({
        provider: "anthropic",
        profileId: "anthropic:default",
        stateDir: "/unused",
        log: logger(),
      }),
    ).resolves.toEqual({
      ok: true,
      profileId: "anthropic:default",
      expiresAt: new Date(refreshed.expires).toISOString(),
    });
    expect(coreAuth.upsertAuthProfileAccount).not.toHaveBeenCalled();
  });

  it("requires an exact profile when more than one account is connected", async () => {
    coreAuth.loadAuthProfileStore.mockReturnValue({
      version: 1,
      profiles: {
        "openai-codex:default": credential("openai-codex", "default"),
        "openai-codex:second": credential("openai-codex", "second"),
      },
    });

    await expect(
      handleOnboardOAuthRefresh({
        provider: "openai-codex",
        stateDir: "/unused",
        log: logger(),
      }),
    ).resolves.toEqual({
      ok: false,
      error: "Multiple OAuth credentials found for openai-codex; profileId is required",
    });
    expect(providerRefresh.refreshProviderOAuthProfile).not.toHaveBeenCalled();
  });

  it("keeps provider-only compatibility when exactly one account exists", async () => {
    const current = credential("openai-codex", "second");
    coreAuth.loadAuthProfileStore.mockReturnValue({
      version: 1,
      profiles: { "openai-codex:second": current },
    });
    providerRefresh.refreshProviderOAuthProfile.mockResolvedValue({
      status: "updated",
      store: { version: 1, profiles: { "openai-codex:second": current } },
      credential: current,
    });

    await handleOnboardOAuthRefresh({
      provider: "openai-codex",
      stateDir: "/unused",
      log: logger(),
    });

    expect(providerRefresh.refreshProviderOAuthProfile).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "openai-codex:second" }),
    );
  });

  it.each([
    [
      { status: "provider_mismatch" as const },
      "OAuth credential anthropic:default no longer belongs to openai-codex",
    ],
    [
      { status: "profile_not_found" as const },
      "OAuth credential anthropic:default no longer exists",
    ],
    [
      { status: "terminal_suppressed" as const, attemptCount: 1, failedAt: 1 },
      "OAuth refresh requires reconnecting this provider account",
    ],
    [
      { status: "retry_deferred" as const, attemptCount: 1, retryAt: 2 },
      "OAuth refresh is temporarily delayed; retry shortly",
    ],
    [{ status: "store_unavailable" as const }, "Failed to write refreshed credential safely"],
  ])("maps gateway result $0 without provider exchange logic", async (gatewayResult, error) => {
    coreAuth.loadAuthProfileStore.mockReturnValue({
      version: 1,
      profiles: { "anthropic:default": credential("anthropic", "default") },
    });
    providerRefresh.refreshProviderOAuthProfile.mockResolvedValue(gatewayResult);

    await expect(
      handleOnboardOAuthRefresh({
        provider: "openai-codex",
        profileId: "anthropic:default",
        stateDir: "/unused",
        log: logger(),
      }),
    ).resolves.toEqual({ ok: false, error });
  });

  it("returns the gateway's redacted exchange failure message verbatim", async () => {
    coreAuth.loadAuthProfileStore.mockReturnValue({
      version: 1,
      profiles: { "openai-codex:default": credential("openai-codex", "default") },
    });
    providerRefresh.refreshProviderOAuthProfile.mockResolvedValue({
      status: "exchange_failed",
      diagnostic: { code: "invalid_grant", httpStatus: 400 },
      message: "OAuth refresh was rejected by the provider (HTTP 400, code invalid_grant)",
    });
    const log = logger();

    await expect(
      handleOnboardOAuthRefresh({
        provider: "openai-codex",
        profileId: "openai-codex:default",
        stateDir: "/unused",
        log,
      }),
    ).resolves.toEqual({
      ok: false,
      error: "OAuth refresh was rejected by the provider (HTTP 400, code invalid_grant)",
    });
    expect(JSON.stringify(log.error.mock.calls)).not.toContain("OAuth refresh was rejected");
    expect(coreAuth.writeOAuthDiagnosticEvent).not.toHaveBeenCalled();
  });

  it("keeps refresh HTTP protocol and post-persist side effects out of the request handler", () => {
    // Reads the file from disk, so it followed the handler into the runtime in
    // chunk 11 unit 6: a path in a string is invisible to the import census and
    // to the type-checker, and would have gone on slicing a file that no longer
    // exists. The assertion is unchanged -- the request handler resolves WHICH
    // profile was meant and nothing more; the exchange and the post-persist
    // side effects belong to provider-refresh.ts and oauth-refresh-post-persist.ts.
    const source = fs.readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../runtime/src/agents/auth-profiles/auth-refresh.ts",
      ),
      "utf8",
    );
    const handler = source.slice(source.indexOf("export async function handleOnboardOAuthRefresh"));
    // Vacuity guard: a slice from indexOf(-1) would be the whole file, and a
    // slice of a renamed export would be empty -- both would sail through the
    // `not.toContain` assertions below.
    expect(handler).not.toHaveLength(0);
    expect(handler.length).toBeLessThan(source.length);

    expect(handler).toContain("refreshProviderOAuthProfile");
    expect(handler).not.toContain("fetch(");
    expect(handler).not.toContain("grant_type");
    expect(handler).not.toContain("client_id");
    expect(handler).not.toContain("process.kill");
    expect(handler).not.toContain("projectCliCredentials");
    expect(handler).not.toContain("flushAuthCaches");
  });
});
