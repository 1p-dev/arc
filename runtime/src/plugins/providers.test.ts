import { beforeEach, describe, expect, it, vi } from "vitest";

const loadEasyPluginsMock = vi.fn();
const loadPluginManifestRegistryMock = vi.fn();

vi.mock("./loader.js", () => ({
  loadEasyPlugins: (...args: unknown[]) => loadEasyPluginsMock(...args),
}));

vi.mock("./manifest-registry.js", () => ({
  loadPluginManifestRegistry: (...args: unknown[]) => loadPluginManifestRegistryMock(...args),
}));

let resolveOwningPluginIdsForProvider: typeof import("./providers.js").resolveOwningPluginIdsForProvider;
let resolveCatalogueHookPluginIds: typeof import("./providers.js").resolveCatalogueHookPluginIds;
let resolvePluginProviders: typeof import("./providers.runtime.js").resolvePluginProviders;

describe("resolvePluginProviders", () => {
  beforeEach(async () => {
    vi.resetModules();
    loadEasyPluginsMock.mockReset();
    loadEasyPluginsMock.mockReturnValue({
      providers: [{ pluginId: "google", provider: { id: "demo-provider" } }],
    });
    loadPluginManifestRegistryMock.mockReset();
    loadPluginManifestRegistryMock.mockReturnValue({
      plugins: [
        { id: "google", providers: ["google"], origin: "bundled" },
        { id: "kilocode", providers: ["kilocode"], origin: "bundled" },
        { id: "moonshot", providers: ["moonshot"], origin: "bundled" },
        { id: "google-gemini-cli-auth", providers: [], origin: "bundled" },
        { id: "workspace-provider", providers: ["workspace-provider"], origin: "workspace" },
      ],
      diagnostics: [],
    });
    ({ resolveOwningPluginIdsForProvider, resolveCatalogueHookPluginIds } = await import("./providers.js"));
    ({ resolvePluginProviders } = await import("./providers.runtime.js"));
  });

  it("forwards an explicit env to plugin loading", () => {
    const env = { EASY_HOME: "/srv/openclaw-home" } as NodeJS.ProcessEnv;

    const providers = resolvePluginProviders({
      workspaceDir: "/workspace/explicit",
      env,
    });

    expect(providers).toEqual([{ id: "demo-provider", pluginId: "google" }]);
    expect(loadEasyPluginsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceDir: "/workspace/explicit",
        env,
        cache: false,
        activate: false,
        // Read-only provider enumeration opts into the loader's snapshot cache so the
        // per-turn suppression/discovery path stops re-running the register() loop.
        cacheProviderSnapshot: true,
      }),
    );
  });

  it("can augment restrictive allowlists for bundled provider compatibility", () => {
    resolvePluginProviders({
      config: {
        plugins: {
          allow: ["openrouter"],
        },
      },
      bundledProviderAllowlistCompat: true,
    });

    expect(loadEasyPluginsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          plugins: expect.objectContaining({
            allow: expect.arrayContaining(["openrouter", "google", "kilocode", "moonshot"]),
            entries: expect.objectContaining({
              google: { enabled: true },
              kilocode: { enabled: true },
              moonshot: { enabled: true },
            }),
          }),
        }),
        cache: false,
        activate: false,
      }),
    );
  });
  it("can enable bundled provider plugins under Vitest when no explicit plugin config exists", () => {
    resolvePluginProviders({
      env: { VITEST: "1" } as NodeJS.ProcessEnv,
      bundledProviderVitestCompat: true,
    });

    expect(loadEasyPluginsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          plugins: expect.objectContaining({
            enabled: true,
            allow: expect.arrayContaining(["google", "moonshot"]),
            entries: expect.objectContaining({
              google: { enabled: true },
              moonshot: { enabled: true },
            }),
          }),
        }),
        cache: false,
        activate: false,
      }),
    );
  });

  it("does not reintroduce the retired google auth plugin id into compat allowlists", () => {
    resolvePluginProviders({
      config: {
        plugins: {
          allow: ["openrouter"],
        },
      },
      bundledProviderAllowlistCompat: true,
    });

    const call = loadEasyPluginsMock.mock.calls.at(-1)?.[0];
    const allow = call?.config?.plugins?.allow;

    expect(allow).toContain("google");
    expect(allow).not.toContain("google-gemini-cli-auth");
  });

  it("does not inject non-bundled provider plugin ids into compat allowlists", () => {
    resolvePluginProviders({
      config: {
        plugins: {
          allow: ["openrouter"],
        },
      },
      bundledProviderAllowlistCompat: true,
    });

    const call = loadEasyPluginsMock.mock.calls.at(-1)?.[0];
    const allow = call?.config?.plugins?.allow;

    expect(allow).not.toContain("workspace-provider");
  });

  // #824: the scope is the loader's view, not part of the compat config. A
  // config built from the scoped ids alone was a separate plugin generation per
  // scope, so the same plugin registered again for every scope it appeared in.
  it("builds one compat config for every scope and hands the scope to the loader", () => {
    const config = { plugins: { allow: ["openrouter"] } };
    resolvePluginProviders({ config, bundledProviderAllowlistCompat: true, onlyPluginIds: ["moonshot"] });
    resolvePluginProviders({ config, bundledProviderAllowlistCompat: true, onlyPluginIds: ["google", "kilocode"] });
    resolvePluginProviders({ config, bundledProviderAllowlistCompat: true });

    const calls = loadEasyPluginsMock.mock.calls.map((args) => args[0]);
    expect(calls.map((call) => call.onlyPluginIds)).toEqual([["moonshot"], ["google", "kilocode"], undefined]);
    expect(calls[0].config.plugins.allow).toEqual(
      expect.arrayContaining(["openrouter", "google", "kilocode", "moonshot"]),
    );
    expect(calls[1].config).toEqual(calls[0].config);
    expect(calls[2].config).toEqual(calls[0].config);
  });

  it("maps provider ids to owning plugin ids via manifests", () => {
    loadPluginManifestRegistryMock.mockReturnValue({
      plugins: [
        { id: "minimax", providers: ["minimax", "minimax-portal"] },
        { id: "openai", providers: ["openai", "openai-codex"] },
      ],
      diagnostics: [],
    });

    expect(resolveOwningPluginIdsForProvider({ provider: "minimax-portal" })).toEqual(["minimax"]);
    expect(resolveOwningPluginIdsForProvider({ provider: "openai-codex" })).toEqual(["openai"]);
    expect(resolveOwningPluginIdsForProvider({ provider: "gemini-cli" })).toBeUndefined();
  });

  // #824: the catalogue-level hooks (suppress, augment) ask the bundled
  // hook-only plugins and every plugin that is not bundled, and nothing else.
  it("names the hook-only bundled plugins and every non-bundled plugin for the catalogue hooks", () => {
    loadPluginManifestRegistryMock.mockReturnValue({
      plugins: [
        { id: "google", providers: ["google"], origin: "bundled" },
        { id: "easy-models", providers: ["easy-curated-anthropic", "easy-curated-openai"], origin: "bundled" },
        { id: "memory-core", providers: [], origin: "bundled" },
        { id: "workspace-provider", providers: ["workspace-provider"], origin: "workspace" },
        { id: "workspace-tools", providers: [], origin: "workspace" },
      ],
      diagnostics: [],
    });

    expect(resolveCatalogueHookPluginIds({})).toEqual(["easy-models", "workspace-provider", "workspace-tools"]);
  });
});
