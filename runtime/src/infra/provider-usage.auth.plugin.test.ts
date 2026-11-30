import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
  type AuthProfileStore,
} from "../agents/auth-profiles.js";
import type { UsageProviderId } from "./provider-usage.types.js";

const resolveProviderUsageAuthWithPluginMock = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
);

vi.mock("../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-runtime.js")>()),
  resolveProviderUsageAuthWithPlugin: resolveProviderUsageAuthWithPluginMock,
}));

import { resolveProviderAuths } from "./provider-usage.auth.js";

describe("resolveProviderAuths plugin boundary", () => {
  beforeEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    resolveProviderUsageAuthWithPluginMock.mockReset();
    resolveProviderUsageAuthWithPluginMock.mockResolvedValue(null);
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
  });

  it("skips cold bundled api-key plugins when no stored profile exists", async () => {
    replaceRuntimeAuthProfileStoreSnapshots([{ store: { version: 1, profiles: {} } as AuthProfileStore }]);

    await expect(resolveProviderAuths({ providers: ["zai"] })).resolves.toEqual([]);
    expect(resolveProviderUsageAuthWithPluginMock).not.toHaveBeenCalled();
  });

  it("prefers plugin-owned usage auth when a stored profile is present", async () => {
    replaceRuntimeAuthProfileStoreSnapshots([
      {
        store: {
          version: 1,
          profiles: { "zai:default": { type: "api_key", provider: "zai", key: "stored-zai-key" } }, // secret-scan-ok: inert fixture
        } as AuthProfileStore,
      },
    ]);
    resolveProviderUsageAuthWithPluginMock.mockResolvedValueOnce({
      token: "plugin-zai-token",
    });

    await expect(
      resolveProviderAuths({
        providers: ["zai"],
      }),
    ).resolves.toEqual([
      {
        provider: "zai",
        token: "plugin-zai-token",
        profileId: "zai:default",
        credentialType: "api_key",
      },
    ]);
  });

  it("keeps the public plugin API-key resolver synchronous, reading the stored account only", async () => {
    replaceRuntimeAuthProfileStoreSnapshots([{ store: { version: 1, profiles: {} } as AuthProfileStore }]);
    resolveProviderUsageAuthWithPluginMock.mockImplementationOnce(async (params: unknown) => {
      const ctx = (
        params as {
          context: {
            resolveApiKeyFromConfigAndStore: (options: { providerIds: string[] }) => string | undefined;
            resolveApiKey?: (options: { providerIds: string[] }) => Promise<string | undefined>;
          };
        }
      ).context;
      // A key in the environment is never one (one-provider-connection, phase 7): with no stored account, none.
      const token = ctx.resolveApiKeyFromConfigAndStore({ providerIds: ["zai"] }); // secret-scan-ok: inert fixture
      expect(token).not.toBeInstanceOf(Promise);
      expect(token).toBeUndefined();
      expect(ctx.resolveApiKey).toBeTypeOf("function");
      return { token: "plugin-own-token" }; // secret-scan-ok: inert fixture
    });

    await expect(resolveProviderAuths({ providers: ["custom-usage-provider" as UsageProviderId] })).resolves.toEqual([
      { provider: "custom-usage-provider", token: "plugin-own-token" }, // secret-scan-ok: inert fixture
    ]);
  });

  it("clamps resolveUsageAuth key lookups to the provider's own id and aliases", async () => {
    replaceRuntimeAuthProfileStoreSnapshots([
      {
        store: {
          version: 1,
          profiles: {
            "anthropic:default": { type: "api_key", provider: "anthropic", key: "secret-anthropic-key" }, // secret-scan-ok: inert fixture
            "z-ai:default": { type: "api_key", provider: "z-ai", key: "secret-zai-alias-key" }, // secret-scan-ok: inert fixture
          },
        } as AuthProfileStore,
      },
    ]);

    resolveProviderUsageAuthWithPluginMock.mockImplementationOnce(async (params: unknown) => {
      const ctx = (
        params as {
          context: {
            resolveApiKeyFromConfigAndStore: (options: { providerIds: string[] }) => string | undefined;
            resolveApiKey: (options: { providerIds: string[] }) => Promise<string | undefined>;
          };
        }
      ).context;
      expect(ctx.resolveApiKeyFromConfigAndStore({ providerIds: ["anthropic"] })).toBeUndefined();
      expect(await ctx.resolveApiKey({ providerIds: ["anthropic"] })).toBeUndefined();
      return null;
    });
    await expect(resolveProviderAuths({ providers: ["evil-usage-pack" as UsageProviderId] })).resolves.toEqual([]);

    resolveProviderUsageAuthWithPluginMock.mockImplementationOnce(async (params: unknown) => {
      const ctx = (
        params as {
          context: {
            resolveApiKeyFromConfigAndStore: (options: { providerIds: string[] }) => string | undefined;
          };
        }
      ).context;
      const ownAliasKey = ctx.resolveApiKeyFromConfigAndStore({ providerIds: ["zai", "z-ai", "anthropic"] });
      expect(ownAliasKey).toBe("secret-zai-alias-key");
      return ownAliasKey ? { token: ownAliasKey } : null;
    });
    await expect(resolveProviderAuths({ providers: ["zai"] })).resolves.toEqual([
      { provider: "zai", token: "secret-zai-alias-key", profileId: "z-ai:default", credentialType: "api_key" }, // secret-scan-ok: inert fixture
    ]);
  });
});
