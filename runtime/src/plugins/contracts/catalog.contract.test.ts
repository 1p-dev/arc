import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { expectCodexMissingAuthHint, openaiCodexCatalogEntries } from "../provider-runtime.test-support.js";
import { requireProviderContractProvider } from "./registry.js";

type ResolvePluginProviders = typeof import("../providers.runtime.js").resolvePluginProviders;
type ResolveOwningPluginIdsForProvider = typeof import("../providers.js").resolveOwningPluginIdsForProvider;
type ResolveNonBundledProviderPluginIds = typeof import("../providers.js").resolveNonBundledProviderPluginIds;
type ResolveCatalogueHookPluginIds = typeof import("../providers.js").resolveCatalogueHookPluginIds;

const resolvePluginProvidersMock = vi.hoisted(() => vi.fn<ResolvePluginProviders>(() => []));
const resolveOwningPluginIdsForProviderMock = vi.hoisted(() =>
  vi.fn<ResolveOwningPluginIdsForProvider>((params) => resolveProviderContractPluginIdsForProvider(params.provider)),
);
const resolveNonBundledProviderPluginIdsMock = vi.hoisted(() =>
  vi.fn<ResolveNonBundledProviderPluginIds>((_) => [] as string[]),
);
const resolveCatalogueHookPluginIdsMock = vi.hoisted(() => vi.fn<ResolveCatalogueHookPluginIds>((_) => [] as string[]));

vi.mock("../providers.js", () => ({
  resolveOwningPluginIdsForProvider: (params: unknown) => resolveOwningPluginIdsForProviderMock(params as never),
  resolveOwningPluginScopeForProvider: (params: unknown) => {
    const pluginIds = resolveOwningPluginIdsForProviderMock(params as never);
    return pluginIds && pluginIds.length > 0
      ? { pluginIds, bundledIds: pluginIds, operatorIds: [], hasOperatorAttachment: false }
      : undefined;
  },
  resolveMissingAuthMessagePluginScope: (params: unknown) => {
    const pluginIds = resolveOwningPluginIdsForProviderMock(params as never);
    return pluginIds && pluginIds.length > 0 ? { pluginIds, bundledIds: pluginIds } : undefined;
  },
  resolveNonBundledProviderPluginIds: (params: unknown) => resolveNonBundledProviderPluginIdsMock(params as never),
  resolveCatalogueHookPluginIds: (params: unknown) => resolveCatalogueHookPluginIdsMock(params as never),
}));

vi.mock("../providers.runtime.js", () => ({
  resolvePluginProviders: (params: unknown) => resolvePluginProvidersMock(params as never),
}));

let augmentModelCatalogWithProviderPlugins: typeof import("../provider-runtime.js").augmentModelCatalogWithProviderPlugins;
let resetProviderRuntimeHookCacheForTest: typeof import("../provider-runtime.js").resetProviderRuntimeHookCacheForTest;
let resolveProviderBuiltInModelSuppression: typeof import("../provider-runtime.js").resolveProviderBuiltInModelSuppression;
let resolveProviderContractPluginIdsForProvider: typeof import("./registry.js").resolveProviderContractPluginIdsForProvider;
let providerContractPluginIds: typeof import("./registry.js").providerContractPluginIds;
let resolveProviderContractProvidersForPluginIds: typeof import("./registry.js").resolveProviderContractProvidersForPluginIds;
let uniqueProviderContractProviders: typeof import("./registry.js").uniqueProviderContractProviders;

// Timeout note: on a cold Windows checkout the first test to touch the
// provider-hook resolution path pays a one-off multi-minute cost (evaluating
// the full bundled-extension registry; observed ~370s, blocking enough that
// the default 120s timeout cannot fire on time). The assertions themselves
// are instant once warm -- the raised ceiling only absorbs that cold start.
describe("provider catalog contract", { timeout: 600_000 }, () => {
  beforeAll(async () => {
    ({
      providerContractPluginIds,
      resolveProviderContractPluginIdsForProvider,
      resolveProviderContractProvidersForPluginIds,
      uniqueProviderContractProviders,
    } = await import("./registry.js"));
    ({
      augmentModelCatalogWithProviderPlugins,
      resetProviderRuntimeHookCacheForTest,
      resolveProviderBuiltInModelSuppression,
    } = await import("../provider-runtime.js"));
  });

  beforeEach(() => {
    resetProviderRuntimeHookCacheForTest();

    resolvePluginProvidersMock.mockReset();
    resolvePluginProvidersMock.mockImplementation((params?: { onlyPluginIds?: string[] }) => {
      const onlyPluginIds = params?.onlyPluginIds;
      if (!onlyPluginIds || onlyPluginIds.length === 0) {
        return uniqueProviderContractProviders;
      }
      return resolveProviderContractProvidersForPluginIds(onlyPluginIds);
    });

    resolveOwningPluginIdsForProviderMock.mockReset();
    resolveOwningPluginIdsForProviderMock.mockImplementation((params) =>
      resolveProviderContractPluginIdsForProvider(params.provider),
    );

    resolveNonBundledProviderPluginIdsMock.mockReset();
    resolveNonBundledProviderPluginIdsMock.mockReturnValue([]);

    // The catalogue hooks now ask only the plugins that can carry them (#824).
    // This file asks every bundled provider plugin anyway, so the two checks
    // below still cover all of them; catalogue-hook-owners.contract.test.ts
    // pins the premise the narrower scope rests on.
    resolveCatalogueHookPluginIdsMock.mockReset();
    resolveCatalogueHookPluginIdsMock.mockImplementation(() => [...providerContractPluginIds]);
  });

  it("keeps codex-only missing-auth hints wired through the provider runtime", () => {
    const openaiProvider = requireProviderContractProvider("openai");
    // The real provider recommends the curated-catalogue codex default, so the
    // expected ref is the catalogue's recommended Codex row, read by role.
    expectCodexMissingAuthHint(
      (params) => openaiProvider.buildMissingAuthMessage?.(params.context) ?? undefined,
      realCatalogue.recommended("openai-codex").ref,
    );
  });

  // Catalogue curation moved to the player-one plugin (inject-curated-models
  // + the player-one-models extension): bundled extensions deliberately ship NO
  // suppressBuiltInModel or augmentModelCatalog hooks. If either assertion
  // below starts failing, someone re-added catalogue hooks to a bundled
  // extension and is re-duplicating plugin-owned curation.
  it("ships no built-in model suppression hooks in bundled extensions", () => {
    expect(
      resolveProviderBuiltInModelSuppression({
        env: process.env,
        context: {
          env: process.env,
          provider: "azure-openai-responses",
          modelId: "gpt-5.3-codex-spark",
        },
      }),
    ).toBeUndefined();
  });

  it("ships no catalogue augmentation hooks in bundled extensions", async () => {
    await expect(
      augmentModelCatalogWithProviderPlugins({
        env: process.env,
        context: {
          env: process.env,
          entries: openaiCodexCatalogEntries,
        },
      }),
    ).resolves.toEqual([]);
  });
});
