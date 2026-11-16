/**
 * The web tools' part of the runtime snapshot holds no key (plan
 * one-provider-connection, phase 4): web search and web fetch's Firecrawl step
 * run on their provider's connection, read when they run. What it still
 * reports is the configured provider, the WEB_SEARCH_PROVIDER_INVALID_AUTODETECT
 * warning when no plugin serves that provider, and whether the Firecrawl step
 * is switched on.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { PluginWebSearchProviderEntry } from "../plugins/types.js";

const { resolvePluginWebSearchProvidersMock, resolveBundledPluginWebSearchProvidersMock } = vi.hoisted(() => ({
  resolvePluginWebSearchProvidersMock: vi.fn(() => buildTestWebSearchProviders()),
  resolveBundledPluginWebSearchProvidersMock: vi.fn(() => buildTestWebSearchProviders()),
}));

const mockedModuleIds = ["../plugins/web-search-providers.js", "../plugins/web-search-providers.runtime.js"] as const;

vi.mock("../plugins/web-search-providers.js", () => ({
  resolveBundledPluginWebSearchProviders: resolveBundledPluginWebSearchProvidersMock,
}));

vi.mock("../plugins/web-search-providers.runtime.js", () => ({
  resolvePluginWebSearchProviders: resolvePluginWebSearchProvidersMock,
}));

let createResolverContext: typeof import("./runtime-shared.js").createResolverContext;
let resolveRuntimeWebTools: typeof import("./runtime-web-tools.js").resolveRuntimeWebTools;

function testProvider(id: string, pluginId: string, connection?: string): PluginWebSearchProviderEntry {
  return { id, pluginId, label: id, hint: `${id} test provider`, connection, createTool: () => null };
}

function buildTestWebSearchProviders(): PluginWebSearchProviderEntry[] {
  return [
    testProvider("brave", "brave", "brave"),
    testProvider("gemini", "google", "google"),
    testProvider("duckduckgo", "duckduckgo"),
  ];
}

async function runRuntimeWebTools(config: unknown) {
  const sourceConfig = structuredClone(config) as PlayerOneConfig;
  const resolvedConfig = structuredClone(config) as PlayerOneConfig;
  const context = createResolverContext({ sourceConfig, env: {} });
  const metadata = await resolveRuntimeWebTools({ sourceConfig, resolvedConfig, context });
  return { metadata, resolvedConfig, context };
}

describe("runtime web tools metadata", () => {
  beforeEach(async () => {
    vi.resetModules();
    ({ createResolverContext } = await import("./runtime-shared.js"));
    ({ resolveRuntimeWebTools } = await import("./runtime-web-tools.js"));
    resolveBundledPluginWebSearchProvidersMock.mockClear();
    resolvePluginWebSearchProvidersMock.mockClear();
  });

  afterAll(() => {
    for (const id of mockedModuleIds) {
      vi.doUnmock(id);
    }
    vi.resetModules();
  });

  it("loads no provider when none is configured: auto is decided live, when a search runs", async () => {
    const { metadata, context } = await runRuntimeWebTools({ tools: { web: { search: { enabled: true } } } });

    expect(resolveBundledPluginWebSearchProvidersMock).not.toHaveBeenCalled();
    expect(resolvePluginWebSearchProvidersMock).not.toHaveBeenCalled();
    expect(metadata.search).toEqual({ providerSource: "auto-detect", diagnostics: [] });
    expect(context.warnings).toEqual([]);
  });

  it("loads no provider when web search is switched off", async () => {
    const { metadata } = await runRuntimeWebTools({ tools: { web: { search: { enabled: false, provider: "nope" } } } });

    expect(resolveBundledPluginWebSearchProvidersMock).not.toHaveBeenCalled();
    expect(metadata.search.diagnostics).toEqual([]);
  });

  it("reports the configured provider, read from its bundled plugin only", async () => {
    const { metadata, context } = await runRuntimeWebTools({ tools: { web: { search: { provider: "Gemini" } } } });

    expect(metadata.search).toEqual({ providerConfigured: "gemini", providerSource: "configured", diagnostics: [] });
    expect(resolveBundledPluginWebSearchProvidersMock).toHaveBeenCalledWith(
      expect.objectContaining({ bundledAllowlistCompat: true, onlyPluginIds: ["google"] }),
    );
    expect(resolvePluginWebSearchProvidersMock).not.toHaveBeenCalled();
    expect(context.warnings).toEqual([]);
  });

  it("looks among every plugin's providers for a custom provider when a custom plugin may serve it", async () => {
    resolvePluginWebSearchProvidersMock.mockReturnValueOnce([testProvider("custom-search", "custom-plugin")]);
    const { metadata } = await runRuntimeWebTools({
      tools: { web: { search: { provider: "custom-search" } } },
      plugins: { load: { paths: ["/opt/plugins/custom"] } },
    });

    expect(resolvePluginWebSearchProvidersMock).toHaveBeenCalledTimes(1);
    expect(metadata.search.providerConfigured).toBe("custom-search");
  });

  it("warns when no plugin serves the configured provider, and leaves the choice to auto", async () => {
    const { metadata, context } = await runRuntimeWebTools({
      tools: { web: { search: { provider: "invalid-provider" } } },
    });

    const expected = {
      code: "WEB_SEARCH_PROVIDER_INVALID_AUTODETECT",
      path: "tools.web.search.provider",
      message: 'tools.web.search.provider is "invalid-provider". Falling back to auto-detect precedence.',
    };
    expect(metadata.search.providerConfigured).toBeUndefined();
    expect(metadata.search.providerSource).toBe("auto-detect");
    expect(metadata.search.diagnostics).toEqual([expected]);
    expect(metadata.diagnostics).toEqual([expected]);
    expect(context.warnings).toContainEqual(expect.objectContaining(expected));
  });

  it("says plainly when the configured provider's bundled plugin is disabled", async () => {
    resolveBundledPluginWebSearchProvidersMock.mockReturnValueOnce([]);
    const { metadata, context } = await runRuntimeWebTools({
      tools: { web: { search: { provider: "brave" } } },
      plugins: { entries: { brave: { enabled: false, config: { webSearch: { mode: "llm-context" } } } } },
    });

    const message =
      'tools.web.search.provider is "brave", but the brave plugin is switched off ' +
      "(plugins.entries.brave.enabled is false). Falling back to auto-detect precedence.";
    expect(metadata.search.diagnostics).toContainEqual({
      code: "WEB_SEARCH_PROVIDER_INVALID_AUTODETECT",
      path: "tools.web.search.provider",
      message,
    });
    expect(context.warnings).toContainEqual(
      expect.objectContaining({ code: "WEB_SEARCH_PROVIDER_INVALID_AUTODETECT", message }),
    );
  });

  it("names the setting that switches the configured provider's plugin off", async () => {
    resolveBundledPluginWebSearchProvidersMock.mockReturnValueOnce([]);
    const { metadata } = await runRuntimeWebTools({
      tools: { web: { search: { provider: "gemini" } } },
      plugins: { deny: ["google"] },
    });

    expect(metadata.search.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "WEB_SEARCH_PROVIDER_INVALID_AUTODETECT",
        message:
          'tools.web.search.provider is "gemini", but the google plugin is switched off (plugins.deny lists google). ' +
          "Falling back to auto-detect precedence.",
      }),
    );
  });

  it("reports web fetch's Firecrawl step on unless web fetch or the step is switched off", async () => {
    const active = async (config: unknown) => (await runRuntimeWebTools(config)).metadata.fetch.firecrawl.active;

    expect(await active({})).toBe(true);
    expect(await active({ tools: { web: { fetch: { firecrawl: { onlyMainContent: true } } } } })).toBe(true);
    expect(await active({ tools: { web: { fetch: { enabled: false } } } })).toBe(false);
    expect(await active({ tools: { web: { fetch: { firecrawl: { enabled: false } } } } })).toBe(false);
  });
});
