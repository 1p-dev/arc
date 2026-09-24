import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { ownsConnectableProviderType } from "../catalogue-hook-providers.js";
import { loadPluginManifestRegistry } from "../manifest-registry.js";
import { registerProviders } from "./testkit.js";

// The catalogue-level hooks, `suppressBuiltInModel` and `augmentModelCatalog`,
// are asked of the bundled hook-only plugins and the non-bundled ones only
// (`resolveCatalogueHookPluginIds`, #824). That is exact only while no bundled
// plugin that owns a provider type implements either hook: such a hook would
// silently stop running. This pins it.

const bundledProviderPlugins = loadPluginManifestRegistry({}).plugins.filter(
  (plugin) => plugin.origin === "bundled" && ownsConnectableProviderType(plugin.providers),
);

const registered: Array<{ pluginId: string; providerId: string; hooks: string[] }> = [];
for (const manifest of bundledProviderPlugins) {
  const module = (await import(pathToFileURL(manifest.source).href)) as {
    default: Parameters<typeof registerProviders>[0];
  };
  for (const provider of registerProviders(module.default)) {
    registered.push({
      pluginId: manifest.id,
      providerId: provider.id,
      hooks: (["suppressBuiltInModel", "augmentModelCatalog"] as const).filter((hook) => provider[hook] !== undefined),
    });
  }
}

describe("catalogue-level hooks", () => {
  it("registers the bundled provider plugins", () => {
    expect(bundledProviderPlugins.length).toBeGreaterThan(20);
    expect(registered.length).toBeGreaterThanOrEqual(bundledProviderPlugins.length);
  });

  it("are implemented by no bundled plugin that owns a provider type", () => {
    expect(
      registered.filter((entry) => entry.hooks.length > 0).map((entry) => `${entry.pluginId}/${entry.providerId}`),
    ).toEqual([]);
  });
});
