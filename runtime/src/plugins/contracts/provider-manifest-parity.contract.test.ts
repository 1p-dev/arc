import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { isCatalogueHookProviderId, ownsConnectableProviderType } from "../catalogue-hook-providers.js";
import { loadPluginManifestRegistry } from "../manifest-registry.js";
import { registerProviders } from "./testkit.js";

// `providers.available` lists the bundled providers from their manifests
// (#824): each provider's label (`providerLabels`) and its auth kinds (each
// auth choice's `kind`), without loading the plugin. Those facts live twice,
// in the manifest and in the plugin's own registration, so this holds the two
// equal for every bundled plugin that owns a provider type: the same provider
// ids, the same labels, and the same auth methods with the same kinds.

const manifests = loadPluginManifestRegistry({}).plugins.filter(
  (plugin) => plugin.origin === "bundled" && ownsConnectableProviderType(plugin.providers),
);

const cases: Array<{
  pluginId: string;
  manifest: (typeof manifests)[number];
  registered: Array<{ id: string; label: string; methods: string[] }>;
}> = [];
for (const manifest of manifests) {
  const module = (await import(pathToFileURL(manifest.source).href)) as {
    default: Parameters<typeof registerProviders>[0];
  };
  cases.push({
    pluginId: manifest.id,
    manifest,
    registered: registerProviders(module.default)
      .filter((provider) => !isCatalogueHookProviderId(provider.id))
      .map((provider) => ({
        id: provider.id,
        label: provider.label,
        methods: (provider.auth ?? []).map((method) => `${method.id}:${method.kind}`).toSorted(),
      })),
  });
}

describe("bundled provider manifests match their registrations", () => {
  it("covers the bundled provider plugins", () => {
    expect(cases.length).toBeGreaterThan(20);
  });

  for (const entry of cases) {
    it(`${entry.pluginId}: labels and auth kinds`, () => {
      const labels = entry.manifest.providerLabels ?? {};
      expect(Object.keys(labels).toSorted()).toEqual(entry.registered.map((provider) => provider.id).toSorted());
      const choices = entry.manifest.providerAuthChoices ?? [];
      for (const provider of entry.registered) {
        expect(labels[provider.id]).toBe(provider.label);
        const manifestMethods = [
          ...new Set(
            choices
              .filter((choice) => choice.provider === provider.id)
              .map((choice) => `${choice.method}:${choice.kind ?? "(no kind)"}`),
          ),
        ].toSorted();
        expect(manifestMethods, `${entry.pluginId}/${provider.id} auth choices`).toEqual(provider.methods);
      }
      // A choice for a provider the plugin does not register lists nothing
      // and dispatches nowhere.
      expect(choices.filter((choice) => !(choice.provider in labels)).map((choice) => choice.choiceId)).toEqual([]);
    });
  }
});
