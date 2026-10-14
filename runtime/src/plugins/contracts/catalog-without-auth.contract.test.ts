import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderPlugin } from "../types.js";

// The models.json build loads a bundled provider plugin only when one of the
// providers its manifest declares has a credential or a `models.providers`
// entry, or its manifest sets `providerCatalogWithoutAuth` (#824). That is
// safe only while every other bundled catalog (or discovery) hook returns
// nothing, and reaches for nothing, when it has none of those. This pins it:
// each hook runs with no credential, no config, a scrubbed environment and a
// fetch that records every call.

const emptyStore = { version: 1, profiles: {} };
const ensureAuthProfileStore = vi.hoisted(() => vi.fn());
const listProfilesForProvider = vi.hoisted(() => vi.fn());

vi.mock("player-one/plugin-sdk/agent-runtime", async () => {
  // The direct source module, not the mocked subpath, so the bundled helpers
  // still see the full agent-runtime surface (discovery.contract.test.ts).
  const actual = await import("../../plugin-sdk/agent-runtime.ts");
  return { ...actual, ensureAuthProfileStore, listProfilesForProvider };
});
vi.mock("player-one/plugin-sdk/provider-auth", async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, ensureAuthProfileStore, listProfilesForProvider };
});

const { loadPluginManifestRegistry } = await import("../manifest-registry.js");
const { runProviderCatalog } = await import("../provider-discovery.js");
const { registerProviders } = await import("./testkit.js");
const { listKnownProviderAuthEnvVarNames } = await import("../../secrets/provider-env-vars.js");
const { ownsConnectableProviderType } = await import("../catalogue-hook-providers.js");

type HookEntry = { pluginId: string; flagged: boolean; declared: string[]; provider: ProviderPlugin };

const bundledProviderManifests = loadPluginManifestRegistry({}).plugins.filter(
  // A hook-only plugin (player-one-models' catalogue suppression) owns no provider
  // type and has no catalog hook; registry.contract.test.ts pins the split.
  (plugin) => plugin.origin === "bundled" && ownsConnectableProviderType(plugin.providers),
);

const hookEntries: HookEntry[] = [];
for (const manifest of bundledProviderManifests) {
  const module = (await import(pathToFileURL(manifest.source).href)) as {
    default: Parameters<typeof registerProviders>[0];
  };
  for (const provider of registerProviders(module.default)) {
    if (provider.catalog ?? provider.discovery) {
      hookEntries.push({
        pluginId: manifest.id,
        flagged: manifest.providerCatalogWithoutAuth === true,
        declared: manifest.providers,
        provider,
      });
    }
  }
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-without-auth-"));
const fetchCalls: string[] = [];

// Per test, not once: the runtime's vitest config unstubs envs and globals
// after every test (`unstubEnvs`, `unstubGlobals`).
beforeEach(() => {
  ensureAuthProfileStore.mockReturnValue(emptyStore);
  listProfilesForProvider.mockReturnValue([]);
  for (const name of listKnownProviderAuthEnvVarNames()) {
    vi.stubEnv(name, "");
  }
  vi.stubEnv("HOME", home);
  vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(home, "state"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(home, "state"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      fetchCalls.push(String(input instanceof Request ? input.url : input));
      throw new Error("no network in the catalog-without-auth contract");
    }),
  );
});

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

async function runWithoutAuth(provider: ProviderPlugin) {
  fetchCalls.length = 0;
  // The test-mode guards some discoverers keep (`VITEST`, `NODE_ENV=test`) are
  // lifted for the run, so a hook that would probe the network on a tenant
  // does it here too, and meets the recording fetch.
  vi.stubEnv("VITEST", "");
  vi.stubEnv("NODE_ENV", "production");
  return await runProviderCatalog({
    provider,
    config: {},
    agentDir: path.join(home, "agent"),
    env: {},
    resolveProviderApiKey: () => ({ apiKey: undefined, discoveryApiKey: undefined }),
    resolveProviderAuth: () => ({ apiKey: undefined, discoveryApiKey: undefined, mode: "none", source: "none" }),
  });
}

describe("bundled provider catalog hooks without credentials or config", () => {
  it("finds the bundled catalog hooks", () => {
    expect(hookEntries.length).toBeGreaterThan(20);
  });

  it("gates every hook on a provider id its plugin's manifest declares", () => {
    const undeclared = hookEntries
      .filter((entry) => !entry.declared.includes(entry.provider.id))
      .map((entry) => `${entry.pluginId}/${entry.provider.id}`);
    expect(undeclared).toEqual([]);
  });

  for (const entry of hookEntries.filter((candidate) => !candidate.flagged)) {
    it(`${entry.pluginId}/${entry.provider.id} returns nothing and makes no request`, async () => {
      await expect(runWithoutAuth(entry.provider)).resolves.toBeNull();
      expect(fetchCalls).toEqual([]);
    });
  }

  // The flag is kept honest in the other direction: a plugin flagged
  // `providerCatalogWithoutAuth` does reach out with nothing configured. A
  // flag nobody needs any more fails here and comes off the manifest.
  for (const entry of hookEntries.filter((candidate) => candidate.flagged)) {
    it(`${entry.pluginId}/${entry.provider.id} is flagged because it discovers without credentials`, async () => {
      await runWithoutAuth(entry.provider).catch(() => undefined);
      expect(fetchCalls.length).toBeGreaterThan(0);
    });
  }

  it("flags only the plugins that need it", () => {
    expect([...new Set(hookEntries.filter((entry) => entry.flagged).map((entry) => entry.pluginId))]).toEqual([
      "ollama",
    ]);
  });
});
