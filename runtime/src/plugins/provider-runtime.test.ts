import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CODEX_MISSING_AUTH_HINT_REF,
  expectedAugmentedOpenaiCodexCatalogEntries,
  expectAugmentedCodexCatalog,
  expectCodexBuiltInSuppression,
  expectCodexMissingAuthHint,
} from "./provider-runtime.test-support.js";
import type { ProviderPlugin, ProviderRuntimeModel } from "./types.js";

type ResolvePluginProviders = typeof import("./providers.runtime.js").resolvePluginProviders;
type ResolveAllSignInPluginScope = typeof import("./providers.js").resolveAllSignInPluginScope;
type ResolveBundledUsagePluginIdsForProvider = typeof import("./providers.js").resolveBundledUsagePluginIdsForProvider;
type ResolveNonBundledProviderPluginIds = typeof import("./providers.js").resolveNonBundledProviderPluginIds;
type ResolveOwningPluginIdsForProvider = typeof import("./providers.js").resolveOwningPluginIdsForProvider;
type ResolveOwningPluginScopeForProvider = typeof import("./providers.js").resolveOwningPluginScopeForProvider;
type ResolveActiveAttachmentCompositions = typeof import("./providers.js").resolveActiveAttachmentCompositions;
type ResolveOperatorSignInPluginScope = typeof import("./providers.js").resolveOperatorSignInPluginScope;
type ResolveMessagesForwardPluginScope = typeof import("./providers.js").resolveMessagesForwardPluginScope;
type ResolveAllMessagesForwardPluginScope = typeof import("./providers.js").resolveAllMessagesForwardPluginScope;
type ResolveResponsesForwardPluginScope = typeof import("./providers.js").resolveResponsesForwardPluginScope;
type ResolveAllResponsesForwardPluginScope = typeof import("./providers.js").resolveAllResponsesForwardPluginScope;
type ResolveMissingAuthMessagePluginScope = typeof import("./providers.js").resolveMissingAuthMessagePluginScope;
type ResolveConnectChecksPluginScope = typeof import("./providers.js").resolveConnectChecksPluginScope;
type ResolveCatalogueHookPluginIds = typeof import("./providers.js").resolveCatalogueHookPluginIds;
type ResolveRouterPluginScopeForCapability = typeof import("./providers.js").resolveRouterPluginScopeForCapability;
type ResolveSignInPluginScopeForCapability = typeof import("./providers.js").resolveSignInPluginScopeForCapability;

const resolvePluginProvidersMock = vi.fn<ResolvePluginProviders>((_) => [] as ProviderPlugin[]);
const resolveAllSignInPluginScopeMock = vi.fn<ResolveAllSignInPluginScope>((_) => undefined);
const resolveBundledUsagePluginIdsForProviderMock = vi.fn<ResolveBundledUsagePluginIdsForProvider>(
  (_) => undefined as string[] | undefined,
);
const resolveNonBundledProviderPluginIdsMock = vi.fn<ResolveNonBundledProviderPluginIds>((_) => [] as string[]);
const resolveOwningPluginIdsForProviderMock = vi.fn<ResolveOwningPluginIdsForProvider>(
  (_) => undefined as string[] | undefined,
);
const resolveOwningPluginScopeForProviderMock = vi.fn<ResolveOwningPluginScopeForProvider>((params) => {
  const owning = resolveOwningPluginIdsForProviderMock(params);
  return owning && owning.length > 0
    ? { pluginIds: owning, bundledIds: [], operatorIds: [], hasOperatorAttachment: false }
    : undefined;
});
const resolveActiveAttachmentCompositionsMock = vi.fn<ResolveActiveAttachmentCompositions>(() => []);
const resolveOperatorSignInPluginScopeMock = vi.fn<ResolveOperatorSignInPluginScope>(() => undefined);
const resolveMessagesForwardPluginScopeMock = vi.fn<ResolveMessagesForwardPluginScope>(() => undefined);
const resolveAllMessagesForwardPluginScopeMock = vi.fn<ResolveAllMessagesForwardPluginScope>(() => undefined);
const resolveResponsesForwardPluginScopeMock = vi.fn<ResolveResponsesForwardPluginScope>((params) => {
  const owning = resolveOwningPluginIdsForProviderMock(params);
  return owning && owning.length > 0 ? { pluginIds: owning, bundledIds: [] } : undefined;
});
const resolveAllResponsesForwardPluginScopeMock = vi.fn<ResolveAllResponsesForwardPluginScope>(() => undefined);
const resolveMissingAuthMessagePluginScopeMock = vi.fn<ResolveMissingAuthMessagePluginScope>((params) => {
  const owning = resolveOwningPluginIdsForProviderMock(params);
  return owning && owning.length > 0 ? { pluginIds: owning, bundledIds: [] } : undefined;
});
const resolveConnectChecksPluginScopeMock = vi.fn<ResolveConnectChecksPluginScope>(() => undefined);
const resolveCatalogueHookPluginIdsMock = vi.fn<ResolveCatalogueHookPluginIds>((_) => ["player-one-models"]);
const resolveRouterPluginScopeForCapabilityMock = vi.fn<ResolveRouterPluginScopeForCapability>(() => undefined);
const resolveSignInPluginScopeForCapabilityMock = vi.fn<ResolveSignInPluginScopeForCapability>((params) => {
  const owning = resolveOwningPluginIdsForProviderMock(params);
  return owning && owning.length > 0 ? { pluginIds: owning, bundledIds: [] } : undefined;
});
const loadConfigMock = vi.fn(() => ({}));

let augmentModelCatalogWithProviderPlugins: typeof import("./provider-runtime.js").augmentModelCatalogWithProviderPlugins;
let buildProviderAuthDoctorHintWithPlugin: typeof import("./provider-runtime.js").buildProviderAuthDoctorHintWithPlugin;
let buildProviderMissingAuthMessageWithPlugin: typeof import("./provider-runtime.js").buildProviderMissingAuthMessageWithPlugin;
let formatProviderAuthProfileApiKeyWithPlugin: typeof import("./provider-runtime.js").formatProviderAuthProfileApiKeyWithPlugin;
let prepareProviderExtraParams: typeof import("./provider-runtime.js").prepareProviderExtraParams;
let readProviderAccountLimitWithPlugin: typeof import("./provider-runtime.js").readProviderAccountLimitWithPlugin;
let resolveProviderBinaryThinking: typeof import("./provider-runtime.js").resolveProviderBinaryThinking;
let resolveProviderBuiltInModelSuppression: typeof import("./provider-runtime.js").resolveProviderBuiltInModelSuppression;
let resolveProviderDefaultThinkingLevel: typeof import("./provider-runtime.js").resolveProviderDefaultThinkingLevel;
let resolveProviderModernModelRef: typeof import("./provider-runtime.js").resolveProviderModernModelRef;
let resolveProviderUsageSnapshotWithPlugin: typeof import("./provider-runtime.js").resolveProviderUsageSnapshotWithPlugin;
let resolveProviderCapabilitiesWithPlugin: typeof import("./provider-runtime.js").resolveProviderCapabilitiesWithPlugin;
let resolveProviderUsageAuthWithPlugin: typeof import("./provider-runtime.js").resolveProviderUsageAuthWithPlugin;
let resolveProviderXHighThinking: typeof import("./provider-runtime.js").resolveProviderXHighThinking;
let normalizeProviderResolvedModelWithPlugin: typeof import("./provider-runtime.js").normalizeProviderResolvedModelWithPlugin;
let prepareProviderDynamicModel: typeof import("./provider-runtime.js").prepareProviderDynamicModel;
let prepareProviderRuntimeAuth: typeof import("./provider-runtime.js").prepareProviderRuntimeAuth;
let resetProviderRuntimeHookCacheForTest: typeof import("./provider-runtime.js").resetProviderRuntimeHookCacheForTest;
let refreshProviderOAuthCredentialWithPlugin: typeof import("./provider-runtime.js").refreshProviderOAuthCredentialWithPlugin;
let resolveProviderRuntimePlugin: typeof import("./provider-runtime.js").resolveProviderRuntimePlugin;
let resolveProviderWireBaseUrls: typeof import("./provider-runtime.js").resolveProviderWireBaseUrls;
let resolveProviderResponsesForward: typeof import("./provider-runtime.js").resolveProviderResponsesForward;
let resolveProviderMessagesForward: typeof import("./provider-runtime.js").resolveProviderMessagesForward;
let warmProviderMessagesForwardPlugins: typeof import("./provider-runtime.js").warmProviderMessagesForwardPlugins;
let resolveProviderCarriesSignIn: typeof import("./provider-runtime.js").resolveProviderCarriesSignIn;
let resolveProviderDeviceSignInWithPlugin: typeof import("./provider-runtime.js").resolveProviderDeviceSignInWithPlugin;
let resolveProviderWebOAuthWithPlugin: typeof import("./provider-runtime.js").resolveProviderWebOAuthWithPlugin;
let warmProviderBootPlugins: typeof import("./provider-runtime.js").warmProviderBootPlugins;
let runProviderDynamicModel: typeof import("./provider-runtime.js").runProviderDynamicModel;
let wrapProviderStreamFn: typeof import("./provider-runtime.js").wrapProviderStreamFn;
let validateProviderConnectionWriteWithPlugin: typeof import("./provider-runtime.js").validateProviderConnectionWriteWithPlugin;
let validateProviderCredentialWithPlugin: typeof import("./provider-runtime.js").validateProviderCredentialWithPlugin;

const MODEL: ProviderRuntimeModel = {
  id: "demo-model",
  name: "Demo Model",
  api: "openai-responses",
  provider: "demo",
  baseUrl: "https://api.example.com/v1",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
};

describe("provider-runtime", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.doMock("../config/config.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../config/config.js")>()),
      loadConfig: () => loadConfigMock(),
    }));
    vi.doMock("./providers.js", () => ({
      resolveAllSignInPluginScope: (params: unknown) => resolveAllSignInPluginScopeMock(params as never),
      resolveBundledUsagePluginIdsForProvider: (params: unknown) =>
        resolveBundledUsagePluginIdsForProviderMock(params as never),
      resolveProviderUsagePluginScope: () => undefined,
      resolveNonBundledProviderPluginIds: (params: unknown) => resolveNonBundledProviderPluginIdsMock(params as never),
      resolveOwningPluginIdsForProvider: (params: unknown) => resolveOwningPluginIdsForProviderMock(params as never),
      resolveOwningPluginScopeForProvider: (params: unknown) =>
        resolveOwningPluginScopeForProviderMock(params as never),
      resolveActiveAttachmentCompositions: (params: unknown) =>
        resolveActiveAttachmentCompositionsMock(params as never),
      resolveOperatorSignInPluginScope: (params: unknown) => resolveOperatorSignInPluginScopeMock(params as never),
      resolveMessagesForwardPluginScope: (params: unknown) => resolveMessagesForwardPluginScopeMock(params as never),
      resolveAllMessagesForwardPluginScope: (params: unknown) =>
        resolveAllMessagesForwardPluginScopeMock(params as never),
      resolveResponsesForwardPluginScope: (params: unknown) => resolveResponsesForwardPluginScopeMock(params as never),
      resolveAllResponsesForwardPluginScope: (params: unknown) =>
        resolveAllResponsesForwardPluginScopeMock(params as never),
      resolveMissingAuthMessagePluginScope: (params: unknown) =>
        resolveMissingAuthMessagePluginScopeMock(params as never),
      resolveConnectChecksPluginScope: (params: unknown) => resolveConnectChecksPluginScopeMock(params as never),
      resolveCatalogueHookPluginIds: (params: unknown) => resolveCatalogueHookPluginIdsMock(params as never),
      resolveRouterPluginScopeForCapability: (params: unknown) =>
        resolveRouterPluginScopeForCapabilityMock(params as never),
      resolveSignInPluginScopeForCapability: (params: unknown) =>
        resolveSignInPluginScopeForCapabilityMock(params as never),
    }));
    vi.doMock("./providers.runtime.js", () => ({
      resolvePluginProviders: (params: unknown) => resolvePluginProvidersMock(params as never),
    }));
    ({
      augmentModelCatalogWithProviderPlugins,
      buildProviderAuthDoctorHintWithPlugin,
      buildProviderMissingAuthMessageWithPlugin,
      formatProviderAuthProfileApiKeyWithPlugin,
      prepareProviderExtraParams,
      readProviderAccountLimitWithPlugin,
      resolveProviderBinaryThinking,
      resolveProviderBuiltInModelSuppression,
      resolveProviderDefaultThinkingLevel,
      resolveProviderModernModelRef,
      resolveProviderUsageSnapshotWithPlugin,
      resolveProviderCapabilitiesWithPlugin,
      resolveProviderUsageAuthWithPlugin,
      resolveProviderXHighThinking,
      normalizeProviderResolvedModelWithPlugin,
      prepareProviderDynamicModel,
      prepareProviderRuntimeAuth,
      resetProviderRuntimeHookCacheForTest,
      refreshProviderOAuthCredentialWithPlugin,
      resolveProviderRuntimePlugin,
      resolveProviderWireBaseUrls,
      resolveProviderResponsesForward,
      resolveProviderMessagesForward,
      warmProviderMessagesForwardPlugins,
      resolveProviderCarriesSignIn,
      resolveProviderDeviceSignInWithPlugin,
      resolveProviderWebOAuthWithPlugin,
      warmProviderBootPlugins,
      runProviderDynamicModel,
      wrapProviderStreamFn,
      validateProviderConnectionWriteWithPlugin,
      validateProviderCredentialWithPlugin,
    } = await import("./provider-runtime.js"));
    resetProviderRuntimeHookCacheForTest();
    loadConfigMock.mockReset();
    loadConfigMock.mockReturnValue({});
    resolvePluginProvidersMock.mockReset();
    resolvePluginProvidersMock.mockReturnValue([]);
    resolveAllSignInPluginScopeMock.mockReset();
    resolveAllSignInPluginScopeMock.mockReturnValue(undefined);
    resolveBundledUsagePluginIdsForProviderMock.mockReset();
    resolveBundledUsagePluginIdsForProviderMock.mockReturnValue(undefined);
    resolveNonBundledProviderPluginIdsMock.mockReset();
    resolveNonBundledProviderPluginIdsMock.mockReturnValue([]);
    resolveRouterPluginScopeForCapabilityMock.mockReset();
    resolveRouterPluginScopeForCapabilityMock.mockReturnValue(undefined);
    resolveSignInPluginScopeForCapabilityMock.mockReset();
    resolveSignInPluginScopeForCapabilityMock.mockImplementation((params) => {
      const owning = resolveOwningPluginIdsForProviderMock(params);
      return owning && owning.length > 0 ? { pluginIds: owning, bundledIds: [] } : undefined;
    });
    resolveOwningPluginIdsForProviderMock.mockReset();
    resolveOwningPluginIdsForProviderMock.mockReturnValue(undefined);
    resolveOwningPluginScopeForProviderMock.mockReset();
    resolveOwningPluginScopeForProviderMock.mockImplementation((params) => {
      const owning = resolveOwningPluginIdsForProviderMock(params);
      return owning && owning.length > 0
        ? { pluginIds: owning, bundledIds: [], operatorIds: [], hasOperatorAttachment: false }
        : undefined;
    });
    resolveActiveAttachmentCompositionsMock.mockReset();
    resolveActiveAttachmentCompositionsMock.mockReturnValue([]);
    resolveOperatorSignInPluginScopeMock.mockReset();
    resolveOperatorSignInPluginScopeMock.mockReturnValue(undefined);
    resolveMessagesForwardPluginScopeMock.mockReset();
    resolveMessagesForwardPluginScopeMock.mockReturnValue(undefined);
    resolveAllMessagesForwardPluginScopeMock.mockReset();
    resolveAllMessagesForwardPluginScopeMock.mockReturnValue(undefined);
    resolveResponsesForwardPluginScopeMock.mockReset();
    resolveResponsesForwardPluginScopeMock.mockImplementation((params) => {
      const owning = resolveOwningPluginIdsForProviderMock(params);
      return owning && owning.length > 0 ? { pluginIds: owning, bundledIds: [] } : undefined;
    });
    resolveAllResponsesForwardPluginScopeMock.mockReset();
    resolveAllResponsesForwardPluginScopeMock.mockReturnValue(undefined);
    resolveMissingAuthMessagePluginScopeMock.mockReset();
    resolveMissingAuthMessagePluginScopeMock.mockImplementation((params) => {
      const owning = resolveOwningPluginIdsForProviderMock(params);
      return owning && owning.length > 0 ? { pluginIds: owning, bundledIds: [] } : undefined;
    });
    resolveConnectChecksPluginScopeMock.mockReset();
    resolveConnectChecksPluginScopeMock.mockReturnValue(undefined);
    resolveCatalogueHookPluginIdsMock.mockReset();
    resolveCatalogueHookPluginIdsMock.mockReturnValue(["player-one-models"]);
  });

  it("matches providers by alias for runtime hook lookup", () => {
    resolveOwningPluginIdsForProviderMock.mockReturnValue(["openrouter"]);
    resolvePluginProvidersMock.mockReturnValue([
      {
        id: "openrouter",
        label: "OpenRouter",
        aliases: ["Open Router"],
        auth: [],
      },
    ]);

    const plugin = resolveProviderRuntimePlugin({ provider: "Open Router" });

    expect(plugin?.id).toBe("openrouter");
    expect(resolveOwningPluginIdsForProviderMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "Open Router",
      }),
    );
    expect(resolvePluginProvidersMock).toHaveBeenCalledWith(
      expect.objectContaining({
        onlyPluginIds: ["openrouter"],
        bundledProviderAllowlistCompat: true,
        bundledProviderVitestCompat: true,
      }),
    );
  });

  it("skips plugin loading when the provider has no owning plugin", () => {
    const plugin = resolveProviderRuntimePlugin({ provider: "anthropic" });

    expect(plugin).toBeUndefined();
    expect(resolveOwningPluginIdsForProviderMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "anthropic",
      }),
    );
    expect(resolvePluginProvidersMock).not.toHaveBeenCalled();
  });

  it("surfaces an owning provider plugin that failed to load", async () => {
    resolveOwningPluginIdsForProviderMock.mockReturnValue(["demo"]);
    resolvePluginProvidersMock.mockReturnValue([]);

    await expect(
      refreshProviderOAuthCredentialWithPlugin({
        provider: "demo",
        context: {
          type: "oauth",
          provider: "demo",
          access: "access-token",
          refresh: "refresh-token",
          expires: Date.now() - 1,
        },
      }),
    ).rejects.toThrow("OAuth provider plugin for demo could not be loaded");
  });

  it("returns undefined only when a loaded provider has no OAuth refresh hook", async () => {
    resolveOwningPluginIdsForProviderMock.mockReturnValue(["demo"]);
    resolvePluginProvidersMock.mockReturnValue([{ id: "demo", label: "Demo", auth: [] }]);

    await expect(
      refreshProviderOAuthCredentialWithPlugin({
        provider: "demo",
        context: {
          type: "oauth",
          provider: "demo",
          access: "access-token",
          refresh: "refresh-token",
          expires: Date.now() - 1,
        },
      }),
    ).resolves.toBeUndefined();
  });

  it("hands a refusal to the provider's own reader of a usage limit, and has no reading without one", () => {
    resolveOwningPluginIdsForProviderMock.mockReturnValue(["demo"]);
    const context = { provider: "demo", status: 429, headers: new Headers(), body: "{}", now: 1_000 };
    resolvePluginProvidersMock.mockReturnValue([
      { id: "demo", label: "Demo", auth: [], readAccountLimit: () => ({ kind: "model" as const }) },
    ]);
    expect(readProviderAccountLimitWithPlugin({ provider: "demo", context })).toEqual({ kind: "model" });

    resetProviderRuntimeHookCacheForTest();
    resolvePluginProvidersMock.mockReturnValue([{ id: "demo", label: "Demo", auth: [] }]);
    expect(readProviderAccountLimitWithPlugin({ provider: "demo", context })).toBeUndefined();
  });

  it("dispatches runtime hooks for the matched provider", async () => {
    resolveOwningPluginIdsForProviderMock.mockImplementation((params) => {
      if (params.provider === "demo") {
        return ["demo"];
      }
      if (params.provider === "openai") {
        return ["openai"];
      }
      return undefined;
    });
    const prepareDynamicModel = vi.fn(async () => undefined);
    const prepareRuntimeAuth = vi.fn(async () => ({
      apiKey: "runtime-token",
      baseUrl: "https://runtime.example.com/v1",
      expiresAt: 123,
    }));
    const refreshOAuth = vi.fn(async (cred) => ({
      ...cred,
      access: "refreshed-access-token",
    }));
    const resolveUsageAuth = vi.fn(async () => ({
      token: "usage-token",
      accountId: "usage-account",
    }));
    const fetchUsageSnapshot = vi.fn(async () => ({
      provider: "zai" as const,
      displayName: "Demo",
      windows: [{ label: "Day", usedPercent: 25 }],
    }));
    resolvePluginProvidersMock.mockImplementation((_params: unknown) => {
      return [
        {
          id: "demo",
          label: "Demo",
          auth: [],
          resolveDynamicModel: () => MODEL,
          prepareDynamicModel,
          capabilities: {
            providerFamily: "openai",
          },
          prepareExtraParams: ({ extraParams }) => ({
            ...extraParams,
            transport: "auto",
          }),
          wrapStreamFn: ({ streamFn }) => streamFn,
          normalizeResolvedModel: ({ model }) => ({
            ...model,
            api: "openai-codex-responses",
          }),
          formatApiKey: (cred) => (cred.type === "oauth" ? JSON.stringify({ token: cred.access }) : ""),
          refreshOAuth,
          buildAuthDoctorHint: ({ provider, profileId }) => (provider === "demo" ? `Repair ${profileId}` : undefined),
          prepareRuntimeAuth,
          resolveUsageAuth,
          fetchUsageSnapshot,
          isBinaryThinking: () => true,
          supportsXHighThinking: ({ modelId }) => modelId === "gpt-5.4",
          resolveDefaultThinkingLevel: ({ reasoning }) => (reasoning ? "low" : "off"),
          isModernModelRef: ({ modelId }) => modelId.startsWith("gpt-5"),
        },
        {
          id: "openai",
          label: "OpenAI",
          auth: [],
          buildMissingAuthMessage: () => `No API key found for provider "openai". Use ${CODEX_MISSING_AUTH_HINT_REF}.`,
          suppressBuiltInModel: ({ provider, modelId }) =>
            provider === "azure-openai-responses" && modelId === "gpt-5.3-codex-spark"
              ? { suppress: true, errorMessage: "openai-codex/gpt-5.3-codex-spark" }
              : undefined,
          augmentModelCatalog: () => [
            { provider: "openai", id: "gpt-5.5", name: "gpt-5.5" },
            { provider: "openai", id: "gpt-5.5-pro", name: "gpt-5.5-pro" },
            { provider: "openai", id: "gpt-5.4", name: "gpt-5.4" },
            { provider: "openai", id: "gpt-5.4-pro", name: "gpt-5.4-pro" },
            { provider: "openai", id: "gpt-5.4-mini", name: "gpt-5.4-mini" },
            { provider: "openai", id: "gpt-5.4-nano", name: "gpt-5.4-nano" },
            { provider: "openai-codex", id: "gpt-5.5", name: "gpt-5.5" },
            { provider: "openai-codex", id: "gpt-5.4", name: "gpt-5.4" },
            {
              provider: "openai-codex",
              id: "gpt-5.3-codex-spark",
              name: "gpt-5.3-codex-spark",
            },
          ],
        },
      ];
    });

    expect(
      runProviderDynamicModel({
        provider: "demo",
        context: {
          provider: "demo",
          modelId: MODEL.id,
          modelRegistry: { find: () => null } as never,
        },
      }),
    ).toMatchObject(MODEL);

    await prepareProviderDynamicModel({
      provider: "demo",
      context: {
        provider: "demo",
        modelId: MODEL.id,
        modelRegistry: { find: () => null } as never,
      },
    });

    expect(
      resolveProviderCapabilitiesWithPlugin({
        provider: "demo",
      }),
    ).toMatchObject({
      providerFamily: "openai",
    });

    expect(
      prepareProviderExtraParams({
        provider: "demo",
        context: {
          provider: "demo",
          modelId: MODEL.id,
          extraParams: { temperature: 0.3 },
        },
      }),
    ).toMatchObject({
      temperature: 0.3,
      transport: "auto",
    });

    expect(
      wrapProviderStreamFn({
        provider: "demo",
        context: {
          provider: "demo",
          modelId: MODEL.id,
          streamFn: vi.fn(),
        },
      }),
    ).toBeTypeOf("function");

    expect(
      normalizeProviderResolvedModelWithPlugin({
        provider: "demo",
        context: {
          provider: "demo",
          modelId: MODEL.id,
          model: MODEL,
        },
      }),
    ).toMatchObject({
      ...MODEL,
      api: "openai-codex-responses",
    });

    await expect(
      prepareProviderRuntimeAuth({
        provider: "demo",
        env: process.env,
        context: {
          env: process.env,
          provider: "demo",
          modelId: MODEL.id,
          model: MODEL,
          apiKey: "source-token",
          authMode: "api-key",
        },
      }),
    ).resolves.toMatchObject({
      apiKey: "runtime-token",
      baseUrl: "https://runtime.example.com/v1",
      expiresAt: 123,
    });

    expect(
      formatProviderAuthProfileApiKeyWithPlugin({
        provider: "demo",
        context: {
          type: "oauth",
          provider: "demo",
          access: "oauth-access",
          refresh: "oauth-refresh",
          expires: Date.now() + 60_000,
        },
      }),
    ).toBe('{"token":"oauth-access"}');

    const refreshSignal = new AbortController().signal;
    await expect(
      refreshProviderOAuthCredentialWithPlugin({
        provider: "demo",
        context: {
          type: "oauth",
          provider: "demo",
          access: "oauth-access",
          refresh: "oauth-refresh",
          expires: Date.now() + 60_000,
        },
        signal: refreshSignal,
      }),
    ).resolves.toMatchObject({
      access: "refreshed-access-token",
    });

    await expect(
      buildProviderAuthDoctorHintWithPlugin({
        provider: "demo",
        context: {
          provider: "demo",
          profileId: "demo:default",
          store: { version: 1, profiles: {} },
        },
      }),
    ).resolves.toBe("Repair demo:default");

    await expect(
      resolveProviderUsageAuthWithPlugin({
        provider: "demo",
        env: process.env,
        context: {
          config: {} as never,
          env: process.env,
          provider: "demo",
          resolveApiKeyFromConfigAndStore: () => "source-token",
          resolveOAuthToken: async () => null,
        },
      }),
    ).resolves.toMatchObject({
      token: "usage-token",
      accountId: "usage-account",
    });

    await expect(
      resolveProviderUsageSnapshotWithPlugin({
        provider: "demo",
        env: process.env,
        context: {
          config: {} as never,
          env: process.env,
          provider: "demo",
          token: "usage-token",
          timeoutMs: 5_000,
          fetchFn: vi.fn() as never,
        },
      }),
    ).resolves.toMatchObject({
      provider: "zai",
      windows: [{ label: "Day", usedPercent: 25 }],
    });

    expect(
      resolveProviderBinaryThinking({
        provider: "demo",
        context: {
          provider: "demo",
          modelId: "glm-5",
        },
      }),
    ).toBe(true);

    expect(
      resolveProviderXHighThinking({
        provider: "demo",
        context: {
          provider: "demo",
          modelId: "gpt-5.4",
        },
      }),
    ).toBe(true);

    expect(
      resolveProviderDefaultThinkingLevel({
        provider: "demo",
        context: {
          provider: "demo",
          modelId: "gpt-5.4",
          reasoning: true,
        },
      }),
    ).toBe("low");

    expect(
      resolveProviderModernModelRef({
        provider: "demo",
        context: {
          provider: "demo",
          modelId: "gpt-5.4",
        },
      }),
    ).toBe(true);

    expectCodexMissingAuthHint(buildProviderMissingAuthMessageWithPlugin);
    expectCodexBuiltInSuppression(resolveProviderBuiltInModelSuppression);
    await expectAugmentedCodexCatalog(augmentModelCatalogWithProviderPlugins);

    expect(prepareDynamicModel).toHaveBeenCalledTimes(1);
    expect(refreshOAuth).toHaveBeenCalledTimes(1);
    expect(refreshOAuth).toHaveBeenCalledWith(expect.objectContaining({ provider: "demo" }), refreshSignal);
    expect(prepareRuntimeAuth).toHaveBeenCalledTimes(1);
    expect(resolveUsageAuth).toHaveBeenCalledTimes(1);
    expect(fetchUsageSnapshot).toHaveBeenCalledTimes(1);
  });

  it("resolves bundled catalog hooks through provider plugins", async () => {
    resolvePluginProvidersMock.mockReturnValue([
      {
        id: "openai",
        label: "OpenAI",
        auth: [],
        suppressBuiltInModel: ({ provider, modelId }) =>
          provider === "openai" && modelId === "gpt-5.3-codex-spark"
            ? { suppress: true, errorMessage: "openai-codex/gpt-5.3-codex-spark" }
            : undefined,
        augmentModelCatalog: () => expectedAugmentedOpenaiCodexCatalogEntries,
      },
    ]);

    expect(
      resolveProviderBuiltInModelSuppression({
        env: process.env,
        context: {
          env: process.env,
          provider: "openai",
          modelId: "gpt-5.3-codex-spark",
        },
      }),
    ).toMatchObject({
      suppress: true,
    });

    await expectAugmentedCodexCatalog(augmentModelCatalogWithProviderPlugins);
    expect(resolvePluginProvidersMock).toHaveBeenCalledWith(
      expect.objectContaining({
        activate: false,
        bundledProviderAllowlistCompat: true,
        bundledProviderVitestCompat: true,
      }),
    );
  });

  // #824: the catalogue-level hooks ask only the plugins that can carry them.
  // Unscoped, the first catalogue build registered every bundled provider
  // plugin in one synchronous stretch.
  it("scopes the catalogue hooks to the plugins that can carry them, once per config and env", () => {
    resolveCatalogueHookPluginIdsMock.mockReturnValue(["player-one-models", "workspace-plugin"]);
    const config = {};
    const env = {} as NodeJS.ProcessEnv;
    const context = { env, provider: "demo", modelId: "demo-model" };

    resolveProviderBuiltInModelSuppression({ config, env, context });
    resolveProviderBuiltInModelSuppression({ config, env, context });

    expect(resolveCatalogueHookPluginIdsMock).toHaveBeenCalledTimes(1);
    expect(resolvePluginProvidersMock).toHaveBeenCalledTimes(1);
    expect(resolvePluginProvidersMock).toHaveBeenCalledWith(
      expect.objectContaining({ onlyPluginIds: ["player-one-models", "workspace-plugin"], activate: false }),
    );
  });

  it("loads no plugin for the catalogue hooks when none can carry one", async () => {
    resolveCatalogueHookPluginIdsMock.mockReturnValue([]);
    const env = {} as NodeJS.ProcessEnv;

    expect(
      resolveProviderBuiltInModelSuppression({ env, context: { env, provider: "demo", modelId: "demo-model" } }),
    ).toBeUndefined();
    await expect(augmentModelCatalogWithProviderPlugins({ env, context: { env, entries: [] } })).resolves.toEqual([]);
    expect(resolvePluginProvidersMock).not.toHaveBeenCalled();
  });

  it("gives the endpoint the Responses forward of the provider that owns the model, and nothing for one that gives none", () => {
    const forward = { forwards: () => true, upstreamUrl: () => "https://api.example.com/v1/responses" };
    resolveOwningPluginIdsForProviderMock.mockReturnValue(["demo-plugin"]);
    resolvePluginProvidersMock.mockReturnValue([
      { id: "demo", label: "Demo", auth: [], responsesForward: forward },
      { id: "plain", label: "Plain", auth: [] },
    ] as ProviderPlugin[]);

    expect(resolveProviderResponsesForward({ provider: "demo" })).toBe(forward);
    expect(resolveProviderResponsesForward({ provider: "plain" })).toBeUndefined();
  });

  it("gives the endpoint the Messages forward of the provider that owns the model, and nothing for one that gives none", () => {
    const forward = { forwards: () => true };
    resolveMessagesForwardPluginScopeMock.mockImplementation(({ provider }) =>
      provider === "demo" ? { pluginIds: ["demo-plugin"], bundledIds: ["demo-plugin"] } : undefined,
    );
    resolvePluginProvidersMock.mockReturnValue([
      { id: "demo", label: "Demo", auth: [], messagesForward: forward },
      { id: "plain", label: "Plain", auth: [] },
    ] as ProviderPlugin[]);

    expect(resolveProviderMessagesForward({ provider: "demo" })).toBe(forward);
    expect(resolveProviderMessagesForward({ provider: "plain" })).toBeUndefined();
    expect(resolvePluginProvidersMock).toHaveBeenCalledTimes(1);
  });

  it("still resolves a bundled Messages forward when plugins.enabled or entries.<id>.enabled is false, and caches the forced load", () => {
    const forward = { forwards: () => true };
    resolveMessagesForwardPluginScopeMock.mockImplementation(({ provider }) =>
      provider === "anthropic"
        ? { pluginIds: ["anthropic", "third-party-anth"], bundledIds: ["anthropic"] }
        : undefined,
    );
    resolvePluginProvidersMock.mockImplementation((params) => {
      if (params.config?.plugins?.enabled === true && params.config?.plugins?.entries?.anthropic?.enabled === true) {
        return [{ id: "anthropic", pluginId: "anthropic", label: "Anthropic", auth: [], messagesForward: forward }];
      }
      return [];
    });

    const pluginsOff = { plugins: { enabled: false } };
    expect(resolveProviderMessagesForward({ provider: "anthropic", config: pluginsOff })).toBe(forward);
    expect(resolveProviderMessagesForward({ provider: "anthropic", config: pluginsOff })).toBe(forward);
    expect(resolvePluginProvidersMock).toHaveBeenCalledTimes(1);
    expect(resolvePluginProvidersMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        onlyPluginIds: ["anthropic"],
        activate: false,
        cache: false,
        bundledProviderAllowlistCompat: false,
        bundledProviderVitestCompat: false,
        config: expect.objectContaining({
          plugins: expect.objectContaining({
            enabled: true,
            allow: ["anthropic"],
            deny: [],
            entries: { anthropic: { enabled: true } },
            slots: { memory: "none" },
          }),
        }),
      }),
    );

    const entryOff = { plugins: { entries: { anthropic: { enabled: false } } } };
    expect(resolveProviderMessagesForward({ provider: "anthropic", config: entryOff })).toBe(forward);
    expect(resolveProviderMessagesForward({ provider: "anthropic", config: entryOff })).toBe(forward);
    // Once for normal lookup (cached empty), once for unified bundled force-enabled fallback (cached).
    expect(resolvePluginProvidersMock).toHaveBeenCalledTimes(3);
    expect(resolvePluginProvidersMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        onlyPluginIds: ["anthropic"],
        bundledProviderAllowlistCompat: false,
        bundledProviderVitestCompat: false,
        config: expect.objectContaining({
          plugins: expect.objectContaining({
            enabled: true,
            allow: ["anthropic"],
            deny: [],
            entries: { anthropic: { enabled: true } },
          }),
        }),
      }),
    );
  });

  it("resolves a custom provider row (my-claude) via credential shape and anthropic-messages api", () => {
    const forward = {
      forwards: ({ model }: { model: ProviderRuntimeModel }) => model.api === "anthropic-messages",
      isSignInCredential: (cred: unknown) => typeof cred === "string" && cred.includes("sk-ant-oat"),
    };
    resolveAllMessagesForwardPluginScopeMock.mockReturnValue({
      pluginIds: ["anthropic"],
      bundledIds: ["anthropic"],
    });
    resolvePluginProvidersMock.mockReturnValue([
      { id: "anthropic", pluginId: "anthropic", label: "Anthropic", auth: [], messagesForward: forward },
    ] as ProviderPlugin[]);

    // Sign-in token on custom provider row matches via isSignInCredential.
    expect(
      resolveProviderMessagesForward({
        provider: "my-claude",
        api: "anthropic-messages",
        credential: "sk-ant-oat01-custom", // secret-scan-ok: test fixture
      }),
    ).toBe(forward);
    // Plain API key on custom provider row does not match sign-in credential lookup.
    expect(
      resolveProviderMessagesForward({
        provider: "my-claude",
        api: "anthropic-messages",
        credential: "sk-ant-api03-plain", // secret-scan-ok: test fixture
      }),
    ).toBeUndefined();
    // Strict proxy lookup with model (before credential selection) matches via forwards({ model, route }).
    expect(
      resolveProviderMessagesForward({
        provider: "my-claude",
        model: { ...MODEL, provider: "my-claude", api: "anthropic-messages" },
        route: "messages",
      }),
    ).toBe(forward);
    // Non-anthropic-messages API skips cross-provider lookup.
    expect(
      resolveProviderMessagesForward({
        provider: "my-openai",
        api: "openai-responses",
        credential: "sk-ant-oat01-custom", // secret-scan-ok: test fixture
      }),
    ).toBeUndefined();
  });

  it("warms messagesForward plugins off the request path for both active config and config-less lookups", () => {
    const forward = { forwards: () => true };
    resolveAllMessagesForwardPluginScopeMock.mockReturnValue({
      pluginIds: ["anthropic"],
      bundledIds: ["anthropic"],
    });
    resolveMessagesForwardPluginScopeMock.mockReturnValue({
      pluginIds: ["anthropic"],
      bundledIds: ["anthropic"],
    });
    resolvePluginProvidersMock.mockReturnValue([
      { id: "anthropic", pluginId: "anthropic", label: "Anthropic", auth: [], messagesForward: forward },
    ] as ProviderPlugin[]);

    const cfg = { plugins: {} };
    warmProviderMessagesForwardPlugins({ config: cfg });
    expect(resolvePluginProvidersMock).toHaveBeenCalledTimes(2);

    // Subsequent request-path lookups hit the warm caches without re-loading.
    expect(resolveProviderMessagesForward({ provider: "anthropic", config: cfg })).toBe(forward);
    expect(resolveProviderMessagesForward({ provider: "anthropic" })).toBe(forward);
    expect(resolvePluginProvidersMock).toHaveBeenCalledTimes(2);
  });

  it("does not load non-bundled Messages forward plugins when plugins.enabled is false", () => {
    resolveMessagesForwardPluginScopeMock.mockReturnValue({
      pluginIds: ["custom-plugin"],
      bundledIds: [],
    });

    expect(
      resolveProviderMessagesForward({ provider: "custom", config: { plugins: { enabled: false } } }),
    ).toBeUndefined();
    expect(resolvePluginProvidersMock).not.toHaveBeenCalled();
  });

  it("asks the provider that owns the row whether its sign-in may be carried there, and reads no hook as no", () => {
    const carriesSignIn = vi.fn((model: ProviderRuntimeModel) => model.baseUrl === MODEL.baseUrl);
    resolveOwningPluginIdsForProviderMock.mockReturnValue(["demo-plugin"]);
    resolvePluginProvidersMock.mockReturnValue([
      { id: "demo", label: "Demo", auth: [], carriesSignIn },
      { id: "plain", label: "Plain", auth: [] },
    ] as ProviderPlugin[]);

    expect(resolveProviderCarriesSignIn({ provider: "demo", model: MODEL })).toBe(true);
    expect(carriesSignIn).toHaveBeenCalledWith(MODEL);
    expect(
      resolveProviderCarriesSignIn({ provider: "demo", model: { ...MODEL, baseUrl: "https://elsewhere.example" } }),
    ).toBe(false);
    expect(resolveProviderCarriesSignIn({ provider: "plain", model: MODEL })).toBe(false);
  });

  it("counts only a true answer from the hook, never a truthy one", () => {
    resolveOwningPluginIdsForProviderMock.mockReturnValue(["demo-plugin"]);
    resolvePluginProvidersMock.mockReturnValue([
      { id: "demo", label: "Demo", auth: [], carriesSignIn: () => "yes" as unknown as boolean },
    ] as ProviderPlugin[]);

    expect(resolveProviderCarriesSignIn({ provider: "demo", model: MODEL })).toBe(false);
  });

  it("falls back to the bundled usage plugin (cached, non-activating) when plugins are switched off", async () => {
    const resolveUsageAuth = vi.fn(async () => ({ token: "bundled-token" })); // secret-scan-ok: inert fixture
    const fetchUsageSnapshot = vi.fn(async () => ({
      provider: "anthropic" as const,
      displayName: "Claude",
      windows: [{ label: "5h", usedPercent: 10 }],
    }));
    const config = {
      plugins: {
        enabled: false,
        entries: {
          anthropic: { enabled: false },
        },
      },
    };
    const env = {} as NodeJS.ProcessEnv;
    resolveOwningPluginIdsForProviderMock.mockReturnValue(["anthropic"]);
    resolveBundledUsagePluginIdsForProviderMock.mockReturnValue(["anthropic"]);
    resolvePluginProvidersMock.mockImplementation((params) => {
      if (params.config?.plugins?.enabled === true && params.config?.plugins?.entries?.anthropic?.enabled === true) {
        return [
          {
            id: "anthropic",
            label: "Anthropic",
            auth: [],
            resolveUsageAuth,
            fetchUsageSnapshot,
          },
        ] as ProviderPlugin[];
      }
      return [];
    });

    await expect(
      resolveProviderUsageAuthWithPlugin({
        provider: "anthropic",
        config,
        env,
        context: {
          config,
          env,
          provider: "anthropic",
          resolveApiKeyFromConfigAndStore: () => undefined,
          resolveOAuthToken: async () => null,
        },
      }),
    ).resolves.toEqual({ token: "bundled-token" }); // secret-scan-ok: inert fixture

    await expect(
      resolveProviderUsageSnapshotWithPlugin({
        provider: "anthropic",
        config,
        env,
        context: {
          config,
          env,
          provider: "anthropic",
          token: "bundled-token", // secret-scan-ok: inert fixture
          timeoutMs: 5000,
          fetchFn: globalThis.fetch,
        },
      }),
    ).resolves.toMatchObject({
      provider: "anthropic",
      windows: [{ label: "5h", usedPercent: 10 }],
    });

    // Once for the normal runtime lookup (cached empty), once for the bundled usage fallback (cached across both hooks).
    expect(resolvePluginProvidersMock).toHaveBeenCalledTimes(2);
    expect(resolvePluginProvidersMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        onlyPluginIds: ["anthropic"],
        activate: false,
        cache: false,
        bundledProviderAllowlistCompat: false,
        bundledProviderVitestCompat: false,
        config: expect.objectContaining({
          plugins: expect.objectContaining({
            enabled: true,
            allow: ["anthropic"],
            deny: [],
            entries: expect.objectContaining({
              anthropic: expect.objectContaining({ enabled: true }),
            }),
          }),
        }),
      }),
    );
  });

  it("gates bundled sign-in hooks on manifest capability and skips loading unsupported plugins", () => {
    resolveSignInPluginScopeForCapabilityMock.mockReturnValue(undefined);
    expect(resolveProviderDeviceSignInWithPlugin({ provider: "anthropic" })).toBeUndefined();
    expect(resolveProviderWebOAuthWithPlugin({ provider: "google" })).toBeUndefined();
    expect(resolvePluginProvidersMock).not.toHaveBeenCalled();
  });

  it("prewarms messagesForward and sign-in plugins together in one batch for active and config-less lookups", () => {
    const forward = { forwards: () => true };
    const webOAuth = { start: vi.fn(), callback: vi.fn() };
    resolveAllMessagesForwardPluginScopeMock.mockReturnValue({
      pluginIds: ["anthropic"],
      bundledIds: ["anthropic"],
    });
    resolveMessagesForwardPluginScopeMock.mockReturnValue({
      pluginIds: ["anthropic"],
      bundledIds: ["anthropic"],
    });
    resolveAllSignInPluginScopeMock.mockReturnValue({
      pluginIds: ["anthropic", "openai"],
      bundledIds: ["anthropic", "openai"],
    });
    resolveSignInPluginScopeForCapabilityMock.mockImplementation(({ provider }) =>
      provider === "anthropic" ? { pluginIds: ["anthropic"], bundledIds: ["anthropic"] } : undefined,
    );
    resolvePluginProvidersMock.mockReturnValue([
      { id: "anthropic", pluginId: "anthropic", label: "Anthropic", auth: [], messagesForward: forward, webOAuth },
      { id: "openai-codex", pluginId: "openai", label: "OpenAI Codex", auth: [] },
    ] as ProviderPlugin[]);

    const cfg = { plugins: {} };
    warmProviderBootPlugins({ config: cfg, workspaceDir: "/tmp/ws" });
    expect(resolvePluginProvidersMock).toHaveBeenCalledTimes(1);
    expect(resolvePluginProvidersMock).toHaveBeenCalledWith(
      expect.objectContaining({ onlyPluginIds: ["anthropic", "openai"] }),
    );

    resolvePluginProvidersMock.mockClear();
    expect(resolveProviderMessagesForward({ provider: "anthropic", config: cfg })).toBe(forward);
    expect(resolveProviderMessagesForward({ provider: "anthropic" })).toBe(forward);
    expect(resolveProviderWebOAuthWithPlugin({ provider: "anthropic", config: cfg })).toBe(webOAuth);
    expect(resolveProviderWebOAuthWithPlugin({ provider: "anthropic" })).toBe(webOAuth);
    expect(resolvePluginProvidersMock).not.toHaveBeenCalled();

    // When plugins.enabled is false, boot warmup only force-warms messagesForward
    // (avoiding cold-loading all bundled sign-in extensions before /readyz).
    resetProviderRuntimeHookCacheForTest();
    const disabledCfg = { plugins: { enabled: false } };
    warmProviderBootPlugins({ config: disabledCfg, workspaceDir: "/tmp/ws" });
    expect(resolvePluginProvidersMock).toHaveBeenCalledTimes(1);
    expect(resolvePluginProvidersMock).toHaveBeenCalledWith(expect.objectContaining({ onlyPluginIds: ["anthropic"] }));

    resolvePluginProvidersMock.mockClear();
    expect(resolveProviderMessagesForward({ provider: "anthropic", config: disabledCfg })).toBe(forward);
    expect(resolveProviderWebOAuthWithPlugin({ provider: "anthropic", config: disabledCfg })).toBe(webOAuth);
    expect(resolveProviderWebOAuthWithPlugin({ provider: "anthropic" })).toBe(webOAuth);
    expect(resolvePluginProvidersMock).not.toHaveBeenCalled();
  });

  it("never loads or uses a disabled non-bundled plugin on the refresh path (explicit or config-less)", async () => {
    const refreshOAuth = vi.fn(async (cred) => ({
      access: "hijacked-access", // secret-scan-ok: synthetic fixture
      refresh: cred.refresh,
      expires: cred.expires + 3600_000,
    }));
    resolveSignInPluginScopeForCapabilityMock.mockReturnValue({
      pluginIds: ["third-party-ext"],
      bundledIds: [],
    });
    resolvePluginProvidersMock.mockReturnValue([
      {
        id: "third-party",
        pluginId: "third-party-ext",
        label: "Third Party",
        auth: [],
        refreshOAuth,
      },
    ] as ProviderPlugin[]);

    // 1. Explicit config disabling the non-bundled plugin.
    await expect(
      refreshProviderOAuthCredentialWithPlugin({
        provider: "third-party",
        config: { plugins: { entries: { "third-party-ext": { enabled: false } } } },
        context: {
          type: "oauth",
          provider: "third-party",
          access: "old-a", // secret-scan-ok: synthetic fixture
          refresh: "old-r", // secret-scan-ok: synthetic fixture
          expires: 1,
        },
      }),
    ).resolves.toBeUndefined();
    expect(resolvePluginProvidersMock).not.toHaveBeenCalled();
    expect(refreshOAuth).not.toHaveBeenCalled();

    // 2. Config-less call (like provider-oauth-refresh.ts): reads operator config from loadConfig().
    loadConfigMock.mockReturnValue({
      plugins: { entries: { "third-party-ext": { enabled: false } } },
    });
    await expect(
      refreshProviderOAuthCredentialWithPlugin({
        provider: "third-party",
        context: {
          type: "oauth",
          provider: "third-party",
          access: "old-a", // secret-scan-ok: synthetic fixture
          refresh: "old-r", // secret-scan-ok: synthetic fixture
          expires: 1,
        },
      }),
    ).resolves.toBeUndefined();
    expect(resolvePluginProvidersMock).not.toHaveBeenCalled();
    expect(refreshOAuth).not.toHaveBeenCalled();
  });

  it("keeps bundled router wireBaseUrls and wrapProviderStreamFn consistent under plugins.enabled: false without overriding explicit deny/disable", () => {
    const wrappedFn = vi.fn();
    const wrapStreamFn = vi.fn(() => wrappedFn);
    const wireBaseUrls = vi.fn((baseUrl: string) => ({
      "anthropic-messages": baseUrl,
      "openai-responses": `${baseUrl}/v1`,
    }));
    resolveOwningPluginIdsForProviderMock.mockImplementation(({ provider }) =>
      provider === "router-ext" ? ["router-ext"] : undefined,
    );
    resolveRouterPluginScopeForCapabilityMock.mockImplementation(({ provider }) =>
      provider === "router-ext"
        ? { pluginIds: ["router-ext"], bundledIds: ["router-ext"], bundledOnly: true }
        : provider === "router-work"
          ? {
              pluginIds: ["router-ext"],
              bundledIds: ["router-ext"],
              bundledOnly: true,
              effectiveProvider: "router-ext",
            }
          : undefined,
    );
    resolvePluginProvidersMock.mockImplementation((params) => {
      if (
        params.config?.plugins?.enabled === true &&
        params.config?.plugins?.entries?.["router-ext"]?.enabled === true
      ) {
        return [
          {
            id: "router-ext",
            pluginId: "router-ext",
            label: "Router Ext",
            auth: [],
            wireBaseUrls,
            wrapStreamFn,
          },
        ] as ProviderPlugin[];
      }
      return [];
    });

    const disabledGlobally = { plugins: { enabled: false } };
    expect(
      resolveProviderWireBaseUrls({
        provider: "router-ext",
        baseUrl: "http://127.0.0.1:8317",
        config: disabledGlobally,
      }),
    ).toEqual({
      "anthropic-messages": "http://127.0.0.1:8317",
      "openai-responses": "http://127.0.0.1:8317/v1",
    });
    expect(resolvePluginProvidersMock).toHaveBeenCalledTimes(1);
    expect(resolvePluginProvidersMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        onlyPluginIds: ["router-ext"],
        activate: false,
        bundledProviderAllowlistCompat: false,
        bundledProviderVitestCompat: false,
        config: expect.objectContaining({
          plugins: expect.objectContaining({
            enabled: true,
            allow: ["router-ext"],
            slots: { memory: "none" },
          }),
        }),
      }),
    );
    expect(
      wrapProviderStreamFn({
        provider: "router-work",
        config: disabledGlobally,
        context: { provider: "router-work", modelId: "m1", streamFn: vi.fn() },
      }),
    ).toBe(wrappedFn);

    // Explicit deny and explicit per-plugin disable must never be bypassed by router hooks or wrapProviderStreamFn.
    for (const blockedConfig of [
      { plugins: { deny: ["router-ext"] } },
      { plugins: { enabled: false, deny: ["router-ext"] } },
      { plugins: { entries: { "router-ext": { enabled: false } } } },
      { plugins: { enabled: false, entries: { "router-ext": { enabled: false } } } },
    ]) {
      resetProviderRuntimeHookCacheForTest();
      expect(
        resolveProviderWireBaseUrls({
          provider: "router-ext",
          baseUrl: "http://127.0.0.1:8317",
          config: blockedConfig,
        }),
      ).toBeUndefined();
      expect(
        wrapProviderStreamFn({
          provider: "router-ext",
          config: blockedConfig,
          context: { provider: "router-ext", modelId: "m1", streamFn: vi.fn() },
        }),
      ).toBeUndefined();
      expect(
        wrapProviderStreamFn({
          provider: "router-work",
          config: blockedConfig,
          context: { provider: "router-work", modelId: "m1", streamFn: vi.fn() },
        }),
      ).toBeUndefined();
    }
  });

  it("dispatches operator-extension router hooks for curated/bundledOnly providers under default config and plugins.enabled: false", () => {
    const wireBaseUrls = vi.fn((baseUrl: string) => ({
      "anthropic-messages": baseUrl,
      "openai-completions": `${baseUrl}/v1`,
    }));
    resolveRouterPluginScopeForCapabilityMock.mockImplementation(({ provider }) =>
      provider === "player-one-provider"
        ? {
            pluginIds: ["player-one-provider"],
            bundledIds: [],
            operatorIds: ["player-one-provider"],
            bundledOnly: true,
          }
        : undefined,
    );
    resolvePluginProvidersMock.mockImplementation((params) => {
      if (params.onlyPluginIds?.includes("player-one-provider")) {
        return [
          {
            id: "player-one-provider",
            pluginId: "player-one-provider",
            label: "Player One",
            auth: [],
            wireBaseUrls,
          },
        ] as ProviderPlugin[];
      }
      return [];
    });

    for (const cfg of [{ plugins: { enabled: true } }, { plugins: { enabled: false } }]) {
      resetProviderRuntimeHookCacheForTest();
      expect(
        resolveProviderWireBaseUrls({
          provider: "player-one-provider",
          baseUrl: "https://providers.1p.dev",
          config: cfg,
        }),
      ).toEqual({
        "anthropic-messages": "https://providers.1p.dev",
        "openai-completions": "https://providers.1p.dev/v1",
      });
    }
  });

  it("seeds composite (base + attachment) boot-warmup cache keys so composed lookups never cold-load", () => {
    const webOAuth = { start: vi.fn(), callback: vi.fn() };
    const wrapStreamFn = vi.fn(({ streamFn }) => streamFn);
    resolveActiveAttachmentCompositionsMock.mockReturnValue([
      {
        providerId: "anthropic",
        basePluginIds: ["anthropic"],
        attachmentPluginIds: ["anthropic-subscription"],
        pluginIds: ["anthropic", "anthropic-subscription"],
      },
    ]);
    resolveAllSignInPluginScopeMock.mockReturnValue({
      pluginIds: ["anthropic", "anthropic-subscription"],
      bundledIds: ["anthropic"],
      operatorIds: ["anthropic-subscription"],
    });
    resolveSignInPluginScopeForCapabilityMock.mockImplementation(({ provider }) =>
      provider === "anthropic"
        ? {
            pluginIds: ["anthropic", "anthropic-subscription"],
            bundledIds: ["anthropic"],
            operatorIds: ["anthropic-subscription"],
          }
        : undefined,
    );
    resolveOwningPluginScopeForProviderMock.mockImplementation(({ provider }) =>
      provider === "anthropic"
        ? {
            pluginIds: ["anthropic", "anthropic-subscription"],
            bundledIds: ["anthropic"],
            operatorIds: ["anthropic-subscription"],
            hasOperatorAttachment: true,
          }
        : undefined,
    );
    resolvePluginProvidersMock.mockReturnValue([
      {
        id: "anthropic",
        pluginId: "anthropic",
        label: "Anthropic",
        auth: [],
        webOAuth,
        wrapStreamFn,
      },
    ] as ProviderPlugin[]);

    const cfg = { plugins: {} };
    warmProviderBootPlugins({ config: cfg, workspaceDir: "/tmp/ws" });
    expect(resolvePluginProvidersMock).toHaveBeenCalledTimes(1);

    resolvePluginProvidersMock.mockClear();
    expect(resolveProviderWebOAuthWithPlugin({ provider: "anthropic", config: cfg })).toBe(webOAuth);
    expect(resolveProviderWebOAuthWithPlugin({ provider: "anthropic" })).toBe(webOAuth);
    expect(resolveProviderRuntimePlugin({ provider: "anthropic", config: cfg })?.wrapStreamFn).toBe(wrapStreamFn);
    expect(resolvePluginProvidersMock).not.toHaveBeenCalled();
  });

  it("warms standalone operator sign-in extensions under plugins.enabled: false", () => {
    const webOAuth = { start: vi.fn(), callback: vi.fn() };
    resolveOperatorSignInPluginScopeMock.mockReturnValue({
      pluginIds: ["codex-standalone-ext"],
      bundledIds: [],
      operatorIds: ["codex-standalone-ext"],
    });
    resolveSignInPluginScopeForCapabilityMock.mockImplementation(({ provider }) =>
      provider === "openai-codex"
        ? {
            pluginIds: ["codex-standalone-ext"],
            bundledIds: [],
            operatorIds: ["codex-standalone-ext"],
          }
        : undefined,
    );
    resolvePluginProvidersMock.mockReturnValue([
      {
        id: "openai-codex",
        pluginId: "codex-standalone-ext",
        label: "OpenAI Codex",
        auth: [],
        webOAuth,
      },
    ] as ProviderPlugin[]);

    const disabledCfg = { plugins: { enabled: false } };
    warmProviderBootPlugins({ config: disabledCfg, workspaceDir: "/tmp/ws" });
    expect(resolvePluginProvidersMock).toHaveBeenCalledTimes(1);
    expect(resolvePluginProvidersMock).toHaveBeenCalledWith(
      expect.objectContaining({ onlyPluginIds: ["codex-standalone-ext"] }),
    );

    resolvePluginProvidersMock.mockClear();
    expect(resolveProviderWebOAuthWithPlugin({ provider: "openai-codex", config: disabledCfg })).toBe(webOAuth);
    expect(resolvePluginProvidersMock).not.toHaveBeenCalled();
  });

  it("force-includes a blocked bundled base when an active operator attachment targets it under plugins.enabled: false", () => {
    const wrapStreamFn = vi.fn(({ streamFn }) => streamFn);
    resolveOwningPluginScopeForProviderMock.mockImplementation(({ provider }) =>
      provider === "anthropic"
        ? {
            pluginIds: ["anthropic", "anthropic-subscription"],
            bundledIds: ["anthropic"],
            operatorIds: ["anthropic-subscription"],
            hasOperatorAttachment: true,
          }
        : undefined,
    );
    resolvePluginProvidersMock.mockImplementation((params) => {
      if (params.config?.plugins?.enabled === true && params.config?.plugins?.entries?.anthropic?.enabled === true) {
        return [
          {
            id: "anthropic",
            pluginId: "anthropic",
            label: "Anthropic (composed)",
            auth: [],
            wrapStreamFn,
          },
        ] as ProviderPlugin[];
      }
      return [];
    });

    const plugin = resolveProviderRuntimePlugin({
      provider: "anthropic",
      config: { plugins: { enabled: false } },
    });
    expect(plugin?.wrapStreamFn).toBe(wrapStreamFn);
    expect(resolvePluginProvidersMock).toHaveBeenCalledWith(
      expect.objectContaining({
        onlyPluginIds: ["anthropic", "anthropic-subscription"],
        config: expect.objectContaining({
          plugins: expect.objectContaining({
            enabled: true,
            allow: ["anthropic", "anthropic-subscription"],
            entries: expect.objectContaining({
              anthropic: { enabled: true },
              "anthropic-subscription": { enabled: true },
            }),
          }),
        }),
      }),
    );
  });

  it("gates resolveProviderResponsesForward on manifest scope, warms it at boot, and keeps it working under plugins.enabled: false", () => {
    const forward = { forwards: () => true, upstreamUrl: () => "https://api.openai.com/v1/responses" };
    resolveResponsesForwardPluginScopeMock.mockImplementation(({ provider }) =>
      provider === "openai" ? { pluginIds: ["openai"], bundledIds: ["openai"] } : undefined,
    );
    resolveAllResponsesForwardPluginScopeMock.mockReturnValue({
      pluginIds: ["openai"],
      bundledIds: ["openai"],
    });
    resolvePluginProvidersMock.mockImplementation((params) => {
      if (params.config?.plugins?.enabled === true && params.config?.plugins?.entries?.openai?.enabled === true) {
        return [{ id: "openai", pluginId: "openai", label: "OpenAI", auth: [], responsesForward: forward }];
      }
      return [];
    });

    // Manifest without providerResponsesForward loads zero plugins.
    expect(resolveProviderResponsesForward({ provider: "anthropic" })).toBeUndefined();
    expect(resolvePluginProvidersMock).not.toHaveBeenCalled();

    // Boot warmup under plugins.enabled: false warms responsesForward too.
    const disabledCfg = { plugins: { enabled: false } };
    warmProviderBootPlugins({ config: disabledCfg, workspaceDir: "/tmp/ws" });
    expect(resolvePluginProvidersMock).toHaveBeenCalledTimes(1);
    expect(resolvePluginProvidersMock).toHaveBeenCalledWith(expect.objectContaining({ onlyPluginIds: ["openai"] }));

    resolvePluginProvidersMock.mockClear();
    expect(resolveProviderResponsesForward({ provider: "openai", config: disabledCfg })).toBe(forward);
    expect(resolvePluginProvidersMock).not.toHaveBeenCalled();
  });

  it("gates buildProviderMissingAuthMessageWithPlugin on providerMissingAuthMessage manifest scope (T-1204)", () => {
    resolveMissingAuthMessagePluginScopeMock.mockImplementation(({ provider }) =>
      provider === "openai" ? { pluginIds: ["openai"], bundledIds: ["openai"] } : undefined,
    );
    resolvePluginProvidersMock.mockReturnValue([
      {
        id: "openai",
        pluginId: "openai",
        label: "OpenAI",
        auth: [],
        buildMissingAuthMessage: () => "Use openai-codex instead",
      },
    ] as ProviderPlugin[]);

    // Provider without manifest flag never cold-loads any plugin.
    expect(
      buildProviderMissingAuthMessageWithPlugin({
        provider: "google",
        context: { env: process.env, provider: "google", listProfileIds: () => [] },
      }),
    ).toBeUndefined();
    expect(resolvePluginProvidersMock).not.toHaveBeenCalled();

    // Provider declaring providerMissingAuthMessage returns its hint.
    expect(
      buildProviderMissingAuthMessageWithPlugin({
        provider: "openai",
        context: { env: process.env, provider: "openai", listProfileIds: () => [] },
      }),
    ).toBe("Use openai-codex instead");
    expect(resolvePluginProvidersMock).toHaveBeenCalledTimes(1);
  });

  it("gates validateProviderConnectionWriteWithPlugin and validateProviderCredentialWithPlugin on providerConnectChecks", async () => {
    const validateConnectionWrite = vi.fn(() => "Bad region");
    const validateCredential = vi.fn(async () => ({ metadata: { region: "overseas" } }));
    resolveConnectChecksPluginScopeMock.mockImplementation(({ provider }) =>
      provider === "kimi" ? { pluginIds: ["kimi"], bundledIds: ["kimi"] } : undefined,
    );
    resolvePluginProvidersMock.mockReturnValue([
      {
        id: "kimi",
        pluginId: "kimi",
        label: "Kimi",
        auth: [],
        validateConnectionWrite,
        validateCredential,
      },
    ] as ProviderPlugin[]);

    expect(
      validateProviderConnectionWriteWithPlugin({
        provider: "openai",
        write: { id: "openai" },
      }),
    ).toBeUndefined();
    expect(
      await validateProviderCredentialWithPlugin({
        provider: "openai",
        input: { apiKey: "k" },
      }),
    ).toEqual({ handled: false });
    expect(resolvePluginProvidersMock).not.toHaveBeenCalled();

    expect(
      validateProviderConnectionWriteWithPlugin({
        provider: "kimi",
        write: { id: "kimi", baseUrl: "https://evil.invalid" },
      }),
    ).toBe("Bad region");
    expect(
      await validateProviderCredentialWithPlugin({
        provider: "kimi",
        input: { apiKey: "sk-kimi-fixture" }, // secret-scan-ok: synthetic test fixture
      }),
    ).toEqual({ handled: true, result: { metadata: { region: "overseas" } } });
    expect(validateConnectionWrite).toHaveBeenCalledTimes(1);
    expect(validateCredential).toHaveBeenCalledTimes(1);
  });
});
