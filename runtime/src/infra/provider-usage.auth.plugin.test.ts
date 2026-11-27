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
});
