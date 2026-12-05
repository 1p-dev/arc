import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withBundledPluginAllowlistCompat } from "../bundled-compat.js";
import { resolveBundledWebSearchPluginIds } from "../bundled-web-search.js";
import { ownsConnectableProviderType } from "../catalogue-hook-providers.js";
import { loadPluginManifestRegistry } from "../manifest-registry.js";
import { __testing as providerTesting } from "../providers.js";
import { providerContractCompatPluginIds, webSearchProviderContractRegistry } from "./registry.js";
import { uniqueSortedStrings } from "./testkit.js";

// The provider CONTRACT registry holds plugins that own a connectable provider
// type. A bundled plugin whose manifest declares only curated-catalogue
// suppression hooks (player-one-models) is force-added by the loader on the
// "declares providers" fact and belongs in the compat allow-list below, but it
// owns no provider to hold to the contract -- see catalogue-hook-providers.ts.
function resolveBundledManifestProviderPluginIds() {
  return uniqueSortedStrings(
    loadPluginManifestRegistry({})
      .plugins.filter((plugin) => plugin.origin === "bundled" && ownsConnectableProviderType(plugin.providers))
      .map((plugin) => plugin.id),
  );
}

// The loader's own selection keys on the other fact: a BUNDLED plugin whose
// manifest DECLARES providers is force-added, which is what lets player-one-models'
// curated catalogues prune with no plugins.allow entry.
function resolveBundledManifestProviderDeclaringPluginIds() {
  return uniqueSortedStrings(
    loadPluginManifestRegistry({})
      .plugins.filter(
        (plugin) =>
          plugin.origin === "bundled" && (plugin.providers.length > 0 || (plugin.providerAttachments?.length ?? 0) > 0),
      )
      .map((plugin) => plugin.id),
  );
}

describe("plugin loader contract", () => {
  let providerPluginIds: string[];
  let manifestProviderPluginIds: string[];
  let manifestDeclaringPluginIds: string[];
  let compatPluginIds: string[];
  let compatConfig: ReturnType<typeof withBundledPluginAllowlistCompat>;
  let vitestCompatConfig: ReturnType<typeof providerTesting.withBundledProviderVitestCompat>;
  let webSearchPluginIds: string[];
  let bundledWebSearchPluginIds: string[];
  let webSearchAllowlistCompatConfig: ReturnType<typeof withBundledPluginAllowlistCompat>;

  beforeAll(() => {
    providerPluginIds = uniqueSortedStrings(providerContractCompatPluginIds);
    manifestProviderPluginIds = resolveBundledManifestProviderPluginIds();
    manifestDeclaringPluginIds = resolveBundledManifestProviderDeclaringPluginIds();
    compatPluginIds = providerTesting.resolveBundledProviderCompatPluginIds({
      config: {
        plugins: {
          allow: ["openrouter"],
        },
      },
    });
    compatConfig = withBundledPluginAllowlistCompat({
      config: {
        plugins: {
          allow: ["openrouter"],
        },
      },
      pluginIds: compatPluginIds,
    });
    vitestCompatConfig = providerTesting.withBundledProviderVitestCompat({
      config: undefined,
      pluginIds: providerPluginIds,
      env: { VITEST: "1" } as NodeJS.ProcessEnv,
    });
    webSearchPluginIds = uniqueSortedStrings(webSearchProviderContractRegistry.map((entry) => entry.pluginId));
    bundledWebSearchPluginIds = uniqueSortedStrings(resolveBundledWebSearchPluginIds({}));
    webSearchAllowlistCompatConfig = withBundledPluginAllowlistCompat({
      config: {
        plugins: {
          allow: ["openrouter"],
        },
      },
      pluginIds: webSearchPluginIds,
    });
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps bundled provider compatibility wired to the provider registry", () => {
    expect(providerPluginIds).toEqual(manifestProviderPluginIds);
    // The compat selection is the loader's, so it matches the DECLARING set...
    expect(uniqueSortedStrings(compatPluginIds)).toEqual(manifestDeclaringPluginIds);
    // ...which is a superset of the plugins that own a connectable type.
    expect(uniqueSortedStrings(compatPluginIds)).toEqual(expect.arrayContaining(providerPluginIds));
    expect(compatConfig?.plugins?.allow).toEqual(expect.arrayContaining(providerPluginIds));
  });

  it("keeps vitest bundled provider enablement wired to the provider registry", () => {
    expect(providerPluginIds).toEqual(manifestProviderPluginIds);
    expect(vitestCompatConfig?.plugins).toMatchObject({
      enabled: true,
      allow: expect.arrayContaining(providerPluginIds),
    });
  });

  it("keeps bundled web search loading scoped to the web search registry", () => {
    expect(bundledWebSearchPluginIds).toEqual(webSearchPluginIds);
  });

  it("keeps bundled web search allowlist compatibility wired to the web search registry", () => {
    expect(webSearchAllowlistCompatConfig?.plugins?.allow).toEqual(expect.arrayContaining(webSearchPluginIds));
  });
});
