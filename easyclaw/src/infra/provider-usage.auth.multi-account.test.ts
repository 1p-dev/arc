import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
} from "../agents/auth-profiles.js";

const resolveProviderUsageAuthWithPluginMock = vi.fn(
  async (..._args: unknown[]): Promise<unknown> => null,
);

vi.mock("../plugins/provider-runtime.js", () => ({
  resolveProviderUsageAuthWithPlugin: resolveProviderUsageAuthWithPluginMock,
}));

// Static import (no vi.resetModules) so this file and provider-usage.auth.js
// share ONE auth-profile store module instance -- otherwise the runtime
// snapshot we inject lands on a different module's Map than the resolver reads.
import { resolveProviderAuths } from "./provider-usage.auth.js";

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

  it("emits one auth per connected Anthropic account, carrying identity (cooled account still included)", async () => {
    seedStore({
      version: 1,
      profiles: {
        "anthropic:default": { type: "token", provider: "anthropic", token: "tkn-default" },
        "anthropic:work": { type: "token", provider: "anthropic", token: "tkn-work" },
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
      account: { email: "work@acme.io", planLabel: "Claude Pro" },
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

  it("does not fan out pure-API-key providers (zai stays single)", async () => {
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

    expect(auths).toHaveLength(1);
    expect(auths[0]).toMatchObject({ provider: "zai" });
    expect(auths[0]?.profileId).toBeUndefined();
  });
});
