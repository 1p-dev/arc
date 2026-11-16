import { beforeEach, describe, expect, it, vi } from "vitest";

const resolveProviderUsageAuthWithPluginMock = vi.fn(async (..._args: unknown[]): Promise<unknown> => null);

vi.mock("../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-runtime.js")>()),
  resolveProviderUsageAuthWithPlugin: resolveProviderUsageAuthWithPluginMock,
}));

let resolveProviderAuths: typeof import("./provider-usage.auth.js").resolveProviderAuths;

describe("resolveProviderAuths plugin boundary", () => {
  beforeEach(async () => {
    vi.resetModules();
    resolveProviderUsageAuthWithPluginMock.mockReset();
    resolveProviderUsageAuthWithPluginMock.mockResolvedValue(null);
    ({ resolveProviderAuths } = await import("./provider-usage.auth.js"));
  });

  it("prefers plugin-owned usage auth when available", async () => {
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
    resolveProviderUsageAuthWithPluginMock.mockImplementationOnce(async (params: any) => {
      // A key in the environment is never one (one-provider-connection, phase 7): with no stored account, none.
      const token = params.context.resolveApiKeyFromConfigAndStore({ providerIds: ["zai"] }); // secret-scan-ok: inert fixture
      expect(token).not.toBeInstanceOf(Promise);
      expect(token).toBeUndefined();
      return { token: "plugin-own-token" }; // secret-scan-ok: inert fixture
    });

    await expect(resolveProviderAuths({ providers: ["zai"] })).resolves.toEqual([
      { provider: "zai", token: "plugin-own-token" }, // secret-scan-ok: inert fixture
    ]);
  });
});
