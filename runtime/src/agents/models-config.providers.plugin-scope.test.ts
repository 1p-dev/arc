import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginManifestRecord } from "../plugins/manifest-registry.js";

// The models.json build loads only the provider plugins it can use (#824):
// a bundled plugin whose declared providers have an auth profile or a
// `models.providers` entry; a bundled plugin flagged
// `providerCatalogWithoutAuth`; and every plugin that is not bundled. A key in
// the environment is not an input (plan one-provider-connection, phase 7).

const resolvePluginDiscoveryProviders = vi.hoisted(() => vi.fn((_params: { onlyPluginIds?: string[] }) => []));
const manifestPlugins = vi.hoisted(() => ({ current: [] as Array<Partial<PluginManifestRecord>> }));
const profiles = vi.hoisted(() => ({ current: {} as Record<string, { type: string; provider: string }> }));

vi.mock("../plugins/provider-discovery.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/provider-discovery.js")>();
  return { ...actual, resolvePluginDiscoveryProviders };
});
vi.mock("../plugins/manifest-registry.js", () => ({
  loadPluginManifestRegistry: () => ({ plugins: manifestPlugins.current, diagnostics: [] }),
}));
// No real auth store: the profiles below are the whole store.
vi.mock("./auth-profiles.js", () => ({
  ensureAuthProfileStore: () => ({ version: 1, profiles: profiles.current }),
  listProfilesForProvider: (store: { profiles: Record<string, { provider: string }> }, provider: string) =>
    Object.entries(store.profiles)
      .filter(([, cred]) => cred.provider === provider)
      .map(([id]) => id),
}));

const { resolveImplicitProviders } = await import("./models-config.providers.js");

function bundled(id: string, providers: string[], extra: Partial<PluginManifestRecord> = {}) {
  return { id, providers, origin: "bundled" as const, ...extra };
}

async function scopeFor(params: Parameters<typeof resolveImplicitProviders>[0]) {
  resolvePluginDiscoveryProviders.mockClear();
  await resolveImplicitProviders(params);
  expect(resolvePluginDiscoveryProviders).toHaveBeenCalledTimes(1);
  return resolvePluginDiscoveryProviders.mock.calls[0]?.[0]?.onlyPluginIds;
}

describe("the models.json build's provider plugin scope", () => {
  beforeEach(() => {
    profiles.current = {};
    manifestPlugins.current = [
      bundled("unused", ["unused-provider"]),
      // The env names come from the real manifests, so this fake plugin
      // declares a real provider id whose key could be in the environment.
      bundled("keyed-by-env", ["openrouter"]),
      bundled("signed-in", ["signed-in-provider"]),
      bundled("configured", ["configured-provider"]),
      bundled("local-probe", ["local-provider"], { providerCatalogWithoutAuth: true }),
      bundled("hook-only", []),
      { id: "workspace-plugin", providers: [], origin: "workspace" },
    ];
  });

  it("names only the plugins with a credential, config, the flag, or no bundled origin", async () => {
    profiles.current = { "signed-in-provider:default": { type: "oauth", provider: "signed-in-provider" } };

    const scope = await scopeFor({
      agentDir: "/nonexistent-agent-dir",
      env: { OPENROUTER_API_KEY: "test-openrouter-key" },
      config: {
        models: { providers: { "configured-provider": { baseUrl: "http://configured.invalid", models: [] } } },
      },
    });

    expect(scope?.toSorted()).toEqual(["configured", "local-probe", "signed-in", "workspace-plugin"]);
  });

  it("leaves out a bundled plugin keyed only by the environment: an env key is no connection", async () => {
    manifestPlugins.current = [bundled("keyed-by-env", ["openrouter"])];

    const scope = await scopeFor({
      agentDir: "/nonexistent-agent-dir",
      env: { OPENROUTER_API_KEY: "test-openrouter-key" }, // secret-scan-ok: inert fixture
    });

    expect(scope).toEqual([]);
  });

  it("counts an explicit provider the caller passes as config", async () => {
    const scope = await scopeFor({
      agentDir: "/nonexistent-agent-dir",
      env: {},
      explicitProviders: { "configured-provider": { baseUrl: "http://configured.invalid", models: [] } },
    });

    expect(scope).toContain("configured");
    expect(scope).not.toContain("unused");
  });

  it("leaves out every unused bundled plugin when nothing is connected", async () => {
    manifestPlugins.current = [bundled("unused", ["unused-provider"]), bundled("keyed-by-env", ["openrouter"])];

    const scope = await scopeFor({ agentDir: "/nonexistent-agent-dir", env: {} });

    expect(scope).toEqual([]);
  });
});
