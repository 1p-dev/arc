import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
} from "../agents/auth-profiles.js";

// vi.hoisted: vi.mock is lifted above plain const declarations, so a factory
// closing over one hits the temporal dead zone and the file fails to collect.
const resolveProviderUsageAuthWithPluginMock = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
);

vi.mock("../plugins/provider-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/provider-runtime.js")>();
  return {
    ...actual,
    resolveProviderUsageAuthWithPlugin: resolveProviderUsageAuthWithPluginMock,
  };
});

// Static import (no vi.resetModules) so this file and provider-usage.auth.js
// share ONE auth-profile store module instance -- otherwise the runtime
// snapshot we inject lands on a different module's Map than the resolver reads.
import { __testing, describeProviderUsageAuthResolutionIssue, resolveProviderAuths } from "./provider-usage.auth.js";

const pluginsOff = { plugins: { enabled: false } } as never;

/** Seed the in-memory auth store (no disk) with a token profile per account. */
function seedStore(store: AuthProfileStore): void {
  replaceRuntimeAuthProfileStoreSnapshots([{ store }]);
}

describe("resolveProviderAuths multi-account fan-out", () => {
  beforeEach(() => {
    resolveProviderUsageAuthWithPluginMock.mockReset();
    resolveProviderUsageAuthWithPluginMock.mockResolvedValue(null);
    clearRuntimeAuthProfileStoreSnapshots();
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
  });

  it("classifies and sanitizes credential-resolution failures", () => {
    const terminal = describeProviderUsageAuthResolutionIssue({
      provider: "anthropic",
      credentialType: "oauth",
      error: new Error("OAuth refresh token was revoked. Authorization: Bearer example-sensitive-value-for-redaction"),
    });
    const transient = describeProviderUsageAuthResolutionIssue({
      provider: "anthropic",
      credentialType: "oauth",
      error: new Error("OAuth refresh request timed out after 20000ms"),
    });

    expect(terminal).toMatchObject({
      reason: "auth_permanent",
      action: "reconnect",
      attention: true,
    });
    expect(terminal.detail).not.toContain("example-sensitive-value-for-redaction");
    expect(transient).toMatchObject({
      reason: "timeout",
      action: "retry",
    });
  });

  it("emits one auth per connected Anthropic account, carrying identity (cooled account still included)", async () => {
    seedStore({
      version: 1,
      profiles: {
        "anthropic:default": { type: "token", provider: "anthropic", token: "tkn-default" },
        "anthropic:work": {
          type: "token",
          provider: "anthropic",
          token: "tkn-work",
          metadata: { displayName: "D2" },
        },
      },
      // A cooled second account must still produce an auth (the chip stays
      // visible, greyed) -- "always show" inactive accounts.
      usageStats: {
        "anthropic:work": { cooldownUntil: Date.now() + 3_600_000 },
      },
      // Foreign `accounts` key written by the plugin -- the chip-label source.
      accounts: {
        "anthropic:default": {
          email: "primary@example.com",
          plan: "max",
          planLabel: "Claude Max 20x",
          accountId: "acc-default",
        },
        "anthropic:work": {
          email: "work@acme.io",
          plan: "pro",
          planLabel: "Claude Pro",
          accountId: "acc-work",
        },
      },
    } as AuthProfileStore);

    const auths = await resolveProviderAuths({
      providers: ["anthropic"],
      config: pluginsOff,
    });

    expect(auths).toHaveLength(2);
    const byId = Object.fromEntries(auths.map((a) => [a.profileId, a]));

    expect(byId["anthropic:default"]).toMatchObject({
      provider: "anthropic",
      token: "tkn-default",
      account: { email: "primary@example.com", planLabel: "Claude Max 20x" },
    });

    // The cooled account is still present (greyed in the UI), keyed by its profile.
    expect(byId["anthropic:work"]).toMatchObject({
      provider: "anthropic",
      token: "tkn-work",
      displayName: "D2",
      account: { email: "work@acme.io", planLabel: "Claude Pro" },
    });
  });

  it("names the workspace the sign-in is for: the credential's own id, else the one stored when it was made", async () => {
    const signIn = (accountId?: string) => ({
      type: "oauth" as const,
      provider: "openai-codex",
      access: "fixture-access", // secret-scan-ok: inert fixture
      refresh: "fixture-refresh", // secret-scan-ok: inert fixture
      expires: Date.now() + 3_600_000,
      ...(accountId ? { accountId } : {}),
    });
    seedStore({
      version: 1,
      profiles: {
        "openai-codex:fresh": signIn(),
        "openai-codex:refreshed": signIn("workspace-two"),
        "openai-codex:moved": signIn("workspace-new"),
      },
      accounts: {
        "openai-codex:fresh": { provider: "openai-codex", accountId: "workspace-one" },
        "openai-codex:moved": { provider: "openai-codex", accountId: "workspace-old" },
      },
    } as AuthProfileStore);

    const auths = await resolveProviderAuths({ providers: ["openai-codex"], config: pluginsOff });

    expect(Object.fromEntries(auths.map((auth) => [auth.profileId, auth.accountId]))).toEqual({
      "openai-codex:fresh": "workspace-one",
      "openai-codex:refreshed": "workspace-two",
      "openai-codex:moved": "workspace-new",
    });
  });

  it("keeps single-account back-compat: one profile -> one auth keyed by provider:default", async () => {
    seedStore({
      version: 1,
      profiles: {
        "anthropic:default": { type: "token", provider: "anthropic", token: "tkn-only" },
      },
      accounts: {
        "anthropic:default": { email: "solo@example.com", planLabel: "Claude Pro" },
      },
    } as AuthProfileStore);

    const auths = await resolveProviderAuths({
      providers: ["anthropic"],
      config: pluginsOff,
    });

    expect(auths).toHaveLength(1);
    expect(auths[0]).toMatchObject({
      provider: "anthropic",
      token: "tkn-only",
      profileId: "anthropic:default",
    });
  });

  it("keeps an unresolvable legacy profile visible without account metadata", async () => {
    seedStore({
      version: 1,
      profiles: {
        "anthropic:legacy": {
          type: "oauth",
          provider: "anthropic",
          access: "",
          refresh: "",
          expires: Date.now() - 60_000,
        },
      },
    } as AuthProfileStore);

    const auths = await resolveProviderAuths({
      providers: ["anthropic"],
      config: pluginsOff,
    });

    expect(auths).toEqual([
      expect.objectContaining({
        provider: "anthropic",
        profileId: "anthropic:legacy",
        token: "",
      }),
    ]);
  });

  it("lists the xAI sign-in for its meter and never the xAI API key beside it", async () => {
    // The plugin's single-token auth is bypassed for a sign-in provider, so the
    // key cannot reach the billing read through it either.
    resolveProviderUsageAuthWithPluginMock.mockResolvedValue({ token: "plugin-single-token" }); // secret-scan-ok: test fixture
    seedStore({
      version: 1,
      profiles: {
        "xai:default": { type: "token", provider: "xai", token: "grok-sign-in" },
        "xai:api-key": { type: "api_key", provider: "xai", key: "xai-inference-key" },
      },
      accounts: { "xai:default": { email: "ada@example.com", planLabel: "SuperGrok" } },
    } as AuthProfileStore);

    const auths = await resolveProviderAuths({ providers: ["xai"], config: pluginsOff });

    expect(auths).toEqual([
      expect.objectContaining({ provider: "xai", profileId: "xai:default", token: "grok-sign-in" }),
    ]);
    expect(resolveProviderUsageAuthWithPluginMock).not.toHaveBeenCalled();
  });

  it("reads a pure-API-key provider once per stored key (router plan v2, B-5b)", async () => {
    resolveProviderUsageAuthWithPluginMock.mockImplementation(async (raw: unknown) => {
      const ctx = (
        raw as {
          context: {
            resolveApiKeyFromConfigAndStore: (options?: { providerIds?: string[] }) => string | undefined;
          };
        }
      ).context;
      const token = ctx.resolveApiKeyFromConfigAndStore({ providerIds: ["zai", "z-ai"] }); // secret-scan-ok: resolver call, no literal
      return token ? { token } : null;
    });
    seedStore({
      version: 1,
      profiles: {
        "zai:default": { type: "api_key", provider: "zai", key: "zai-key-1" },
        "zai:second": { type: "api_key", provider: "zai", key: "zai-key-2" },
      },
    } as AuthProfileStore);

    const auths = await resolveProviderAuths({
      providers: ["zai"],
      config: pluginsOff,
    });

    expect(auths.map((auth) => [auth.provider, auth.profileId, auth.token])).toEqual([
      ["zai", "zai:default", "zai-key-1"],
      ["zai", "zai:second", "zai-key-2"],
    ]);
  });

  it("fans out per-account even when a plugin usage-auth handler is present (regression)", async () => {
    // The plugin auth handler resolves a SINGLE token. For an OAuth-subscription
    // provider it must NOT short-circuit the per-account fan-out, otherwise two
    // connected accounts collapse to one chip (the mai bug). Each account's
    // token still reaches the plugin usage reader in the load layer.
    resolveProviderUsageAuthWithPluginMock.mockResolvedValue({ token: "plugin-single-token" });
    seedStore({
      version: 1,
      profiles: {
        "anthropic:default": { type: "token", provider: "anthropic", token: "tkn-default" },
        "anthropic:work": { type: "token", provider: "anthropic", token: "tkn-work" },
      },
      accounts: {
        "anthropic:default": { email: "primary@example.com" },
        "anthropic:work": { email: "work@acme.io" },
      },
    } as AuthProfileStore);

    const auths = await resolveProviderAuths({
      providers: ["anthropic"],
      config: pluginsOff,
    });

    expect(auths).toHaveLength(2);
    expect(
      auths.map((a) => a.profileId).toSorted((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)),
    ).toEqual(["anthropic:default", "anthropic:work"]);
    // The plugin's single token never leaks in -- each chip uses its own token.
    expect(auths.every((a) => a.token !== "plugin-single-token")).toBe(true);
  });

  it("never asks a terminal-dead chain to refresh: listed signed-out with the reconnect issue, no resolution attempted (ruling 27)", async () => {
    // Drive the per-provider listing loop directly with an in-memory store so
    // the terminal evidence is exactly what the loop sees (the public entry
    // overlays volatile state from disk, which a unit test cannot seed in
    // single-store mode).
    const store = {
      version: 1,
      profiles: {
        // The sweep keys on the EVIDENCE, not the credential type.
        "anthropic:dead": { type: "token", provider: "anthropic", token: "dead-token" },
        "anthropic:work": { type: "token", provider: "anthropic", token: "tkn-work" },
      },
      usageStats: {
        "anthropic:dead": {
          oauthRefreshFailure: {
            credentialHash: "would-not-match-anyway",
            kind: "terminal",
            attemptCount: 14,
            failedAt: Date.now() - 60_000,
          },
        },
      },
    } as AuthProfileStore;

    const auths = await __testing.resolveOAuthTokens({
      state: { cfg: pluginsOff, store, env: process.env },
      provider: "anthropic",
    });
    const byId = Object.fromEntries(auths.map((a) => [a.profileId, a]));
    // The live sibling resolves normally.
    expect(byId["anthropic:work"]).toMatchObject({ token: "tkn-work" });
    // The dead chain is listed, signed-out, with the reconnect issue -- and the
    // evidence rides along so the projection keys "Signed out" on it.
    expect(byId["anthropic:dead"]).toMatchObject({
      token: "",
      credentialType: "token",
      refreshFailure: { kind: "terminal" },
      resolutionIssue: { reason: "auth_permanent", action: "reconnect" },
    });
  });

  it("scopes resolveProviderAuths to one named profileId without resolving sibling accounts", async () => {
    seedStore({
      version: 1,
      profiles: {
        "anthropic:default": { type: "token", provider: "anthropic", token: "tkn-default" },
        "anthropic:work": { type: "token", provider: "anthropic", token: "tkn-work" },
      },
      accounts: {
        "anthropic:default": { email: "primary@example.com" },
        "anthropic:work": { email: "work@example.com" },
      },
    } as AuthProfileStore);

    const auths = await resolveProviderAuths({
      providers: ["anthropic"],
      profileId: "anthropic:work",
      config: pluginsOff,
    });

    expect(auths).toHaveLength(1);
    expect(auths[0]).toMatchObject({
      provider: "anthropic",
      profileId: "anthropic:work",
      token: "tkn-work",
      account: { email: "work@example.com" },
    });
  });

  it("never refreshes an expired OAuth token when readOnly is true, while keeping valid OAuth tokens", async () => {
    seedStore({
      version: 1,
      profiles: {
        "anthropic:valid": {
          type: "oauth",
          provider: "anthropic",
          access: "valid-access-fixture", // secret-scan-ok: inert fixture
          refresh: "valid-refresh-fixture", // secret-scan-ok: inert fixture
          expires: Date.now() + 3_600_000,
        },
        "anthropic:expired": {
          type: "oauth",
          provider: "anthropic",
          access: "expired-access-fixture", // secret-scan-ok: inert fixture
          refresh: "expired-refresh-fixture", // secret-scan-ok: inert fixture
          expires: Date.now() - 60_000,
        },
      },
    } as AuthProfileStore);

    const valid = await resolveProviderAuths({
      providers: ["anthropic"],
      profileId: "anthropic:valid",
      readOnly: true,
      config: pluginsOff,
    });
    expect(valid).toEqual([
      expect.objectContaining({
        provider: "anthropic",
        profileId: "anthropic:valid",
        token: "valid-access-fixture", // secret-scan-ok: inert fixture
      }),
    ]);

    const expired = await resolveProviderAuths({
      providers: ["anthropic"],
      profileId: "anthropic:expired",
      readOnly: true,
      config: pluginsOff,
    });
    expect(expired).toEqual([
      expect.objectContaining({
        provider: "anthropic",
        profileId: "anthropic:expired",
        token: "",
        resolutionIssue: expect.objectContaining({ title: "Needs refresh" }),
      }),
    ]);
  });
});
