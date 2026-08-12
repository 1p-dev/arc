import { describe, expect, it, vi } from "vitest";
import kimiCodePlugin from "../../../extensions/kimi-coding/index.js";
import moonshotPlugin from "../../../extensions/moonshot/index.js";
import { createCapturedPluginRegistration } from "../../test-utils/plugin-registration.js";
import type { OpenClawPluginApi, ProviderPlugin } from "../types.js";

function registerProvider(
  plugin: { register(api: OpenClawPluginApi): void },
  providerId: string,
): ProviderPlugin {
  const captured = createCapturedPluginRegistration();
  plugin.register(captured.api);
  const provider = captured.providers.find((entry) => entry.id === providerId);
  if (!provider) {
    throw new Error(`provider ${providerId} missing`);
  }
  return provider;
}

describe("Kimi provider usage contracts", () => {
  it("lets Kimi Code own subscription-key alias and environment resolution", async () => {
    const provider = registerProvider(kimiCodePlugin, "kimi");
    const resolveApiKeyFromConfigAndStore = vi.fn(() => "kimi-code-key");

    expect(
      provider.resolveUsageAuth?.({
        config: {},
        env: { KIMI_API_KEY: "env-kimi-key", KIMICODE_API_KEY: "legacy-env-key" },
        provider: "kimi",
        resolveApiKeyFromConfigAndStore,
        resolveOAuthToken: async () => null,
      }),
    ).toEqual({ token: "kimi-code-key" });
    expect(resolveApiKeyFromConfigAndStore).toHaveBeenCalledWith({
      providerIds: ["kimi", "kimi-code", "kimi-coding"],
      envDirect: ["env-kimi-key", "legacy-env-key"],
    });
    expect(provider.fetchUsageSnapshot).toBeTypeOf("function");
  });

  it("never sends an alias-configured proxy key to the official Kimi usage endpoint", async () => {
    const provider = registerProvider(kimiCodePlugin, "kimi");
    const fetchFn = vi.fn<typeof fetch>();

    await expect(
      provider.fetchUsageSnapshot?.({
        token: "proxy-only-key",
        provider: "kimi",
        env: {},
        config: {
          models: {
            providers: {
              " KIMI-CODING ": {
                baseUrl: "https://proxy.example.test/coding/v1",
                api: "anthropic-messages",
                models: [],
              },
            },
          },
        },
        timeoutMs: 100,
        fetchFn,
      }),
    ).resolves.toMatchObject({ provider: "kimi", windows: [] });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("fails closed when canonical and alias Kimi endpoints conflict", async () => {
    const provider = registerProvider(kimiCodePlugin, "kimi");
    const fetchFn = vi.fn<typeof fetch>();
    const config = {
      models: {
        providers: {
          kimi: {
            baseUrl: "https://api.kimi.com/coding/",
            api: "anthropic-messages" as const,
            models: [],
          },
          " KIMI-CODING ": {
            baseUrl: "https://proxy.example.test/coding/v1",
            api: "anthropic-messages" as const,
            apiKey: "proxy-only-key",
            models: [],
          },
        },
      },
    };

    await expect(
      provider.catalog?.run({
        config,
        env: {},
        resolveProviderApiKey: () => ({ apiKey: "proxy-only-key" }),
        resolveProviderAuth: () => ({
          apiKey: "proxy-only-key",
          mode: "api_key",
          source: "profile",
        }),
      }),
    ).resolves.toBeNull();
    await expect(
      provider.fetchUsageSnapshot?.({
        token: "proxy-only-key",
        provider: "kimi",
        env: {},
        config,
        timeoutMs: 100,
        fetchFn,
      }),
    ).resolves.toMatchObject({ provider: "kimi", windows: [] });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("lets Kimi API own its Moonshot key resolution", async () => {
    const provider = registerProvider(moonshotPlugin, "moonshot");
    const resolveApiKeyFromConfigAndStore = vi.fn(() => "moonshot-key");

    expect(
      provider.resolveUsageAuth?.({
        config: {},
        env: { MOONSHOT_API_KEY: "env-moonshot-key" },
        provider: "moonshot",
        resolveApiKeyFromConfigAndStore,
        resolveOAuthToken: async () => null,
      }),
    ).toEqual({ token: "moonshot-key" });
    expect(resolveApiKeyFromConfigAndStore).toHaveBeenCalledWith({
      providerIds: ["moonshot"],
      envDirect: ["env-moonshot-key"],
    });
    expect(provider.fetchUsageSnapshot).toBeTypeOf("function");
  });

  it("never sends a normalized Moonshot proxy key to the official Kimi API endpoint", async () => {
    const provider = registerProvider(moonshotPlugin, "moonshot");
    const fetchFn = vi.fn<typeof fetch>();
    const config = {
      models: {
        providers: {
          " MOONSHOT ": {
            baseUrl: "https://proxy.example.test/v1",
            api: "openai-completions" as const,
            models: [],
          },
        },
      },
    };

    await expect(
      provider.catalog?.run({
        config,
        env: {},
        resolveProviderApiKey: () => ({ apiKey: "proxy-only-key" }),
        resolveProviderAuth: () => ({
          apiKey: "proxy-only-key",
          mode: "api_key",
          source: "profile",
        }),
      }),
    ).resolves.toMatchObject({ provider: { baseUrl: "https://proxy.example.test/v1" } });
    await expect(
      provider.fetchUsageSnapshot?.({
        token: "proxy-only-key",
        provider: "moonshot",
        env: {},
        config,
        timeoutMs: 100,
        fetchFn,
      }),
    ).resolves.toMatchObject({ provider: "moonshot", windows: [] });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("fails closed when normalized Moonshot endpoints conflict", async () => {
    const provider = registerProvider(moonshotPlugin, "moonshot");
    const fetchFn = vi.fn<typeof fetch>();
    const config = {
      models: {
        providers: {
          moonshot: {
            baseUrl: "https://api.moonshot.ai/v1",
            api: "openai-completions" as const,
            models: [],
          },
          " MOONSHOT ": {
            baseUrl: "https://proxy.example.test/v1",
            api: "openai-completions" as const,
            models: [],
          },
        },
      },
    };

    await expect(
      provider.catalog?.run({
        config,
        env: {},
        resolveProviderApiKey: () => ({ apiKey: "proxy-only-key" }),
        resolveProviderAuth: () => ({
          apiKey: "proxy-only-key",
          mode: "api_key",
          source: "profile",
        }),
      }),
    ).resolves.toBeNull();
    await expect(
      provider.fetchUsageSnapshot?.({
        token: "proxy-only-key",
        provider: "moonshot",
        env: {},
        config,
        timeoutMs: 100,
        fetchFn,
      }),
    ).resolves.toMatchObject({ provider: "moonshot", windows: [] });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
