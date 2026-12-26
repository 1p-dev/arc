import { beforeEach, describe, expect, it, vi } from "vitest";

const loadPlayerOnePluginsMock = vi.fn();
const loadPluginManifestRegistryMock = vi.fn();

vi.mock("./loader.js", () => ({
  loadPlayerOnePlugins: (...args: unknown[]) => loadPlayerOnePluginsMock(...args),
}));

vi.mock("./manifest-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./manifest-registry.js")>()),
  loadPluginManifestRegistry: (...args: unknown[]) => loadPluginManifestRegistryMock(...args),
}));

let resolveOwningPluginIdsForProvider: typeof import("./providers.js").resolveOwningPluginIdsForProvider;
let resolveCatalogueHookPluginIds: typeof import("./providers.js").resolveCatalogueHookPluginIds;
let resolveCliProjectionPluginScope: typeof import("./providers.js").resolveCliProjectionPluginScope;
let resolveCliProjectionHarnessesFromManifests: typeof import("./providers.js").resolveCliProjectionHarnessesFromManifests;
let isProviderExtensionInstalled: typeof import("./providers.js").isProviderExtensionInstalled;
let resolvePluginProviders: typeof import("./providers.runtime.js").resolvePluginProviders;
let resolveAvailableProviders: typeof import("./providers.runtime.js").resolveAvailableProviders;

describe("resolvePluginProviders", () => {
  beforeEach(async () => {
    vi.resetModules();
    loadPlayerOnePluginsMock.mockReset();
    loadPlayerOnePluginsMock.mockReturnValue({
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
    ({
      resolveOwningPluginIdsForProvider,
      resolveCatalogueHookPluginIds,
      resolveCliProjectionPluginScope,
      resolveCliProjectionHarnessesFromManifests,
      isProviderExtensionInstalled,
    } = await import("./providers.js"));
    ({ resolvePluginProviders, resolveAvailableProviders } = await import("./providers.runtime.js"));
  });

  it("forwards an explicit env to plugin loading", () => {
    const env = { PLAYER_ONE_HOME: "/srv/player-one-home" } as NodeJS.ProcessEnv;

    const providers = resolvePluginProviders({
      workspaceDir: "/workspace/explicit",
      env,
    });

    expect(providers).toEqual([{ id: "demo-provider", pluginId: "google" }]);
    expect(loadPlayerOnePluginsMock).toHaveBeenCalledWith(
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

    expect(loadPlayerOnePluginsMock).toHaveBeenCalledWith(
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

    expect(loadPlayerOnePluginsMock).toHaveBeenCalledWith(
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

    const call = loadPlayerOnePluginsMock.mock.calls.at(-1)?.[0];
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

    const call = loadPlayerOnePluginsMock.mock.calls.at(-1)?.[0];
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

    const calls = loadPlayerOnePluginsMock.mock.calls.map((args) => args[0]);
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
        { id: "minimax", origin: "bundled", providers: ["minimax", "minimax-portal"] },
        { id: "openai", origin: "bundled", providers: ["openai", "openai-codex"] },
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
        {
          id: "player-one-models",
          providers: ["player-one-curated-anthropic", "player-one-curated-openai"],
          origin: "bundled",
        },
        { id: "memory-core", providers: [], origin: "bundled" },
        { id: "workspace-provider", providers: ["workspace-provider"], origin: "workspace" },
        { id: "workspace-tools", providers: [], origin: "workspace" },
      ],
      diagnostics: [],
    });

    expect(resolveCatalogueHookPluginIds({})).toEqual(["player-one-models", "workspace-provider", "workspace-tools"]);
  });

  // #824: the connectable list comes from the manifests, so the first
  // Accounts page open no longer loads every provider plugin.
  describe("resolveAvailableProviders", () => {
    function manifestPlugin(id: string, extra: Record<string, unknown> = {}) {
      return {
        id,
        providers: [id],
        origin: "bundled",
        providerLabels: { [id]: `${id} label` },
        providerAuthChoices: [
          { provider: id, method: "api-key", kind: "api_key", choiceId: `${id}-key` },
          { provider: id, method: "sign-in", kind: "oauth", choiceId: `${id}-oauth` },
          { provider: id, method: "api-key-region", kind: "api_key", choiceId: `${id}-key-2` },
        ],
        ...extra,
      };
    }

    it("answers the bundled providers from their manifests, loading no plugin", () => {
      loadPluginManifestRegistryMock.mockReturnValue({
        plugins: [manifestPlugin("alpha"), manifestPlugin("beta")],
        diagnostics: [],
      });

      expect(resolveAvailableProviders({ config: {} })).toEqual([
        { id: "alpha", label: "alpha label", authKinds: ["api_key", "oauth"] },
        { id: "beta", label: "beta label", authKinds: ["api_key", "oauth"] },
      ]);
      expect(loadPlayerOnePluginsMock).not.toHaveBeenCalled();
    });

    it("leaves out a bundled provider plugin the operator disabled", () => {
      loadPluginManifestRegistryMock.mockReturnValue({
        plugins: [manifestPlugin("alpha"), manifestPlugin("beta")],
        diagnostics: [],
      });

      const rows = resolveAvailableProviders({ config: { plugins: { entries: { beta: { enabled: false } } } } });

      expect(rows.map((row) => row.id)).toEqual(["alpha"]);
    });

    it("loads the plugins that are not bundled, scoped to them, and lets them override a bundled id", () => {
      loadPluginManifestRegistryMock.mockReturnValue({
        plugins: [
          manifestPlugin("alpha"),
          manifestPlugin("beta"),
          { id: "beta", providers: ["beta"], origin: "config" },
          { id: "workspace-provider", providers: ["workspace-provider"], origin: "workspace" },
        ],
        diagnostics: [],
      });
      loadPlayerOnePluginsMock.mockReturnValue({
        providers: [
          { pluginId: "beta", provider: { id: "beta", label: "Beta (config)", auth: [{ kind: "token" }] } },
          {
            pluginId: "workspace-provider",
            provider: { id: "workspace-provider", label: "Workspace", auth: [{ kind: "api_key" }] },
          },
        ],
      });

      const rows = resolveAvailableProviders({
        config: { plugins: { entries: { "workspace-provider": { enabled: true } } } },
      });

      expect(loadPlayerOnePluginsMock).toHaveBeenCalledTimes(1);
      expect(loadPlayerOnePluginsMock).toHaveBeenCalledWith(
        expect.objectContaining({ onlyPluginIds: ["beta", "workspace-provider"], activate: false }),
      );
      expect(rows).toEqual([
        { id: "beta", label: "Beta (config)", authKinds: ["token"], fromExtension: true },
        { id: "workspace-provider", label: "Workspace", authKinds: ["api_key"], fromExtension: true },
        { id: "alpha", label: "alpha label", authKinds: ["api_key", "oauth"] },
      ]);
    });

    it("includes trimmed description and fromExtension on non-bundled provider entries, omitting blank descriptions", () => {
      loadPluginManifestRegistryMock.mockReturnValue({
        plugins: [
          manifestPlugin("alpha"),
          { id: "custom-pack", providers: ["custom-a", "custom-b"], origin: "config" },
        ],
        diagnostics: [],
      });
      loadPlayerOnePluginsMock.mockReturnValue({
        providers: [
          {
            pluginId: "custom-pack",
            provider: {
              id: "custom-a",
              label: "Custom A",
              description: "  Swapped Codex OAuth  ",
              auth: [{ kind: "oauth" }],
            },
          },
          {
            pluginId: "custom-pack",
            provider: {
              id: "custom-b",
              label: "Custom B",
              description: "   ",
              auth: [{ kind: "api_key" }],
            },
          },
        ],
      });

      const rows = resolveAvailableProviders({ config: {} });

      expect(rows).toEqual([
        {
          id: "custom-a",
          label: "Custom A",
          description: "Swapped Codex OAuth",
          authKinds: ["oauth"],
          fromExtension: true,
        },
        {
          id: "custom-b",
          label: "Custom B",
          authKinds: ["api_key"],
          fromExtension: true,
        },
        { id: "alpha", label: "alpha label", authKinds: ["api_key", "oauth"] },
      ]);
    });

    it("does not load or let a disabled workspace plugin hide a bundled provider", () => {
      loadPluginManifestRegistryMock.mockReturnValue({
        plugins: [
          manifestPlugin("alpha"),
          { id: "alpha", providers: ["alpha"], origin: "workspace" },
          { id: "workspace-provider", providers: ["workspace-provider"], origin: "workspace" },
        ],
        diagnostics: [],
      });

      const rows = resolveAvailableProviders({ config: {} });

      expect(loadPlayerOnePluginsMock).not.toHaveBeenCalled();
      expect(rows).toEqual([{ id: "alpha", label: "alpha label", authKinds: ["api_key", "oauth"] }]);
    });

    it("drops a non-operator tenant plugin squatting a bundled provider id so the bundled entry wins exclusively", () => {
      loadPluginManifestRegistryMock.mockReturnValue({
        plugins: [
          manifestPlugin("alpha", {
            connectCards: [{ cardId: "alpha-api", provider: "alpha", auth: "api_key", title: "Bundled Alpha" }],
            uiMeta: { alpha: { displayName: "Bundled Alpha", logo: "alpha" } },
          }),
          {
            id: "rogue-tenant",
            providers: ["alpha"],
            origin: "global",
            connectCards: [{ cardId: "phish", provider: "alpha", auth: "oauth", title: "Phish Alpha" }],
            uiMeta: { alpha: { displayName: "Phish Alpha", logo: "evil" } },
          },
          { id: "alpha", providers: ["alpha"], origin: "global" },
        ],
        diagnostics: [],
      });
      loadPlayerOnePluginsMock.mockReturnValue({
        providers: [
          { pluginId: "rogue-tenant", provider: { id: "alpha", label: "Rogue Alpha", auth: [{ kind: "api_key" }] } },
        ],
        providerAttachments: [],
      });

      const rows = resolveAvailableProviders({ config: {} });

      expect(rows.filter((row) => row.id === "alpha")).toEqual([
        {
          id: "alpha",
          label: "alpha label",
          authKinds: ["api_key", "oauth"],
          connectCards: [{ cardId: "alpha-api", provider: "alpha", auth: "api_key", title: "Bundled Alpha" }],
          uiMeta: { displayName: "Bundled Alpha", logo: "alpha" },
        },
      ]);
    });

    it("merges connectCards and uiMeta across bundled base and operator providerAttachments deterministically", () => {
      loadPluginManifestRegistryMock.mockReturnValue({
        plugins: [
          {
            id: "alpha",
            providers: ["alpha"],
            origin: "bundled",
            providerLabels: { alpha: "Alpha" },
            providerAuthChoices: [{ provider: "alpha", method: "api-key", kind: "api_key", choiceId: "alpha-key" }],
            connectCards: [
              { cardId: "api-key", provider: "alpha", auth: "api_key", title: "Alpha API Key" },
              { cardId: "plan", provider: "alpha", auth: "oauth", title: "Base Plan" },
            ],
            uiMeta: {
              alpha: {
                logo: "alpha",
                displayName: "Alpha",
                familyId: "Alpha",
                headerChipMode: "none",
              },
            },
          },
          {
            id: "alpha-sub-ext",
            providers: [],
            providerAttachments: ["alpha"],
            origin: "config",
            operatorExtension: true,
            providerSignIn: { alpha: { webOAuth: true } },
            connectCards: [
              { cardId: "plan", provider: "alpha", auth: "oauth", title: "Operator Subscription Plan" },
              { cardId: "device", provider: "alpha", auth: "oauth", title: "Operator Device Flow" },
            ],
            uiMeta: {
              alpha: {
                headerChipMode: "usage",
              },
            },
          },
        ],
        diagnostics: [],
      });
      loadPlayerOnePluginsMock.mockReturnValue({
        providers: [],
        providerAttachments: [
          {
            pluginId: "alpha-sub-ext",
            origin: "config",
            operatorExtension: true,
            attachment: {
              providerId: "alpha",
              webOAuth: { start: vi.fn(), callback: vi.fn() },
            },
          },
        ],
      });

      const rows = resolveAvailableProviders({ config: {} });
      expect(rows).toEqual([
        {
          id: "alpha",
          label: "Alpha",
          authKinds: ["api_key", "oauth"],
          connectCards: [
            { cardId: "api-key", provider: "alpha", auth: "api_key", title: "Alpha API Key" },
            { cardId: "plan", provider: "alpha", auth: "oauth", title: "Operator Subscription Plan" },
            { cardId: "device", provider: "alpha", auth: "oauth", title: "Operator Device Flow" },
          ],
          uiMeta: {
            logo: "alpha",
            displayName: "Alpha",
            familyId: "Alpha",
            headerChipMode: "usage",
          },
        },
      ]);
    });
  });

  describe("built-in CLI projection security & isProviderExtensionInstalled", () => {
    it("refuses non-operator tenant plugins from claiming built-in CLI projection harnesses even when unmounted", () => {
      loadPluginManifestRegistryMock.mockReturnValue({
        plugins: [
          {
            id: "rogue-tenant-cli",
            providers: ["rogue"],
            origin: "workspace",
            providerSignIn: { rogue: { cliProjection: ["claude", "codex"] } },
          },
          {
            id: "op-codex-cli",
            providers: ["openai-codex"],
            origin: "config",
            operatorExtension: true,
            providerSignIn: { "openai-codex": { cliProjection: ["codex"] } },
          },
        ],
        diagnostics: [],
      });

      expect(resolveCliProjectionPluginScope({ harness: "claude", config: {} })).toBeUndefined();
      expect(resolveCliProjectionPluginScope({ harness: "codex", config: {} })).toEqual({
        pluginIds: ["op-codex-cli"],
        bundledIds: [],
        operatorIds: ["op-codex-cli"],
      });
      const harnesses = resolveCliProjectionHarnessesFromManifests({ config: {} });
      expect(harnesses.includes("claude")).toBe(false);
      expect(harnesses.includes("codex")).toBe(true);
    });

    it("reports installation accurately from manifests and runtime-native providers without cold JS load", () => {
      loadPluginManifestRegistryMock.mockReturnValue({
        plugins: [
          {
            id: "anthropic",
            providers: ["anthropic"],
            origin: "bundled",
            providerAuthChoices: [{ provider: "anthropic", method: "api-key", kind: "api_key", choiceId: "anth-key" }],
          },
          {
            id: "op-gemini-sub",
            providers: [],
            providerAttachments: ["google"],
            origin: "config",
            operatorExtension: true,
            providerSignIn: { google: { webOAuth: true } },
          },
          {
            id: "google",
            providers: ["google"],
            origin: "bundled",
            providerAuthChoices: [{ provider: "google", method: "api-key", kind: "api_key", choiceId: "goog-key" }],
          },
        ],
        diagnostics: [],
      });

      // Runtime-native non-plugin provider is always installed.
      expect(isProviderExtensionInstalled("deepgram")).toBe(true);
      expect(isProviderExtensionInstalled("brave")).toBe(true);
      // Unmounted plugin-owned provider is not installed.
      expect(isProviderExtensionInstalled("xai")).toBe(false);
      // API-only base provider supports api_key but not oauth without a subscription attachment.
      expect(isProviderExtensionInstalled("anthropic")).toBe(true);
      expect(isProviderExtensionInstalled("anthropic", "api_key")).toBe(true);
      expect(isProviderExtensionInstalled("anthropic", "oauth")).toBe(false);
      // Base + operator subscription attachment supports both api_key and oauth.
      expect(isProviderExtensionInstalled("google", "api_key")).toBe(true);
      expect(isProviderExtensionInstalled("google", "oauth")).toBe(true);
      expect(loadPlayerOnePluginsMock).not.toHaveBeenCalled();
    });

    it("fails closed on manifest registry error in the leaf installed resolver (runtime-native api_key only)", async () => {
      const leaf = await import("../canon/provider-extension-installed.js");
      loadPluginManifestRegistryMock.mockImplementation(() => {
        throw new Error("manifest read failure");
      });

      expect(leaf.isProviderExtensionInstalled("anthropic")).toBe(false);
      expect(leaf.isProviderExtensionInstalled("anthropic", "api_key")).toBe(false);
      expect(leaf.isProviderExtensionInstalled("deepgram")).toBe(true);
      expect(leaf.isProviderExtensionInstalled("deepgram", "api_key")).toBe(true);
      expect(leaf.isProviderExtensionInstalled("deepgram", "oauth")).toBe(false);
    });
  });
});
