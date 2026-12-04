// The auth single-store auto-detects ON from the dev box's real
// ~/.1p auth-profiles.json, so a test using a temp agentDir silently
// reads the canonical HOME store and its seeded profiles never resolve. The
// decision is memoised per process, so this must run before the first path
// resolution -- module scope, above the imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveAuthProfileStore } from "../../src/agents/auth-profiles.js";
import type { AuthProfileStore } from "../../src/agents/auth-profiles/types.js";
import { resolveEnvApiKey } from "../../src/agents/model-auth-env.js";
import { resolveApiKeyForProvider } from "../../src/agents/model-auth.js";
import { resolveCuratedProviderGates } from "../../src/agents/pi-model-discovery.js";
import { getKnownProvider } from "../../src/agents/providers/known-providers.js";
import type { ProviderAccessDeps } from "../../src/agents/providers/provider-access.js";
import { listBundledWebSearchProviders } from "../../src/plugins/bundled-web-search.js";
import { getProviderEnvVars } from "../../src/secrets/provider-env-vars.js";
import { discoverProviderEnvironmentCandidates } from "../../src/vault/migration/provider-env.js";
import { resolveWebToolConnection } from "../../src/web-search/connection.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import perplexityPlugin from "./index.js";
import { PERPLEXITY_BASE_URL } from "./provider-catalog.js";

// The Perplexity plugin through vitest's own import, not the plugin loader: when
// resolveApiKeyForProvider finds no Perplexity key and falls through to
// buildProviderMissingAuthMessageWithPlugin, the loader would otherwise
// jiti-transpile extensions/perplexity/index.ts and the runtime source graph
// behind it on one core (~84 s cold, timing out past 120 s in the rtext shard;
// test/helpers/bundled-provider-plugins.ts).
vi.mock("../../src/plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../src/plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([perplexityPlugin]);

// Perplexity's Sonar is reachable on an OpenRouter key, and Perplexity is also a
// chat provider. If an OpenRouter key ever served Perplexity, the first chat
// turn or search on Perplexity would put the user's OpenRouter key in a request
// to api.perplexity.ai. So an OpenRouter connection never serves Perplexity's
// chat or Perplexity's search: Sonar on an OpenRouter key is OpenRouter's own
// search provider, on the OpenRouter connection only (plan
// one-provider-connection, phase 4). Every path that could cross is pinned here.

// Inert fixture values: these must never look like a real key.
const OPENROUTER_KEY = "sk-or-v1-isolation-fixture"; // secret-scan-ok: fixture
const PERPLEXITY_KEY = "pplx-isolation-fixture"; // secret-scan-ok: fixture
const OPENROUTER_ONLY = { OPENROUTER_API_KEY: OPENROUTER_KEY }; // secret-scan-ok: fixture
const PERPLEXITY_ONLY = { PERPLEXITY_API_KEY: PERPLEXITY_KEY }; // secret-scan-ok: fixture
const BOTH = { ...OPENROUTER_ONLY, ...PERPLEXITY_ONLY };

/** A credential store holding one OpenRouter API-key account, and nothing for Perplexity. */
const OPENROUTER_ACCOUNT_ONLY: AuthProfileStore = {
  version: 1,
  profiles: { "openrouter:default": { type: "api_key", provider: "openrouter", key: OPENROUTER_KEY } },
};

/** The provider access seam reading `store`, with no providers-store rows. */
function seamOver(store: AuthProfileStore): ProviderAccessDeps {
  return {
    authStore: () => store,
    providerRow: () => undefined,
    resolveKey: async ({ profileId }) => {
      const profile = store.profiles[profileId];
      return profile?.type === "api_key" ? profile.key : undefined;
    },
    now: () => 1_700_000_000_000,
  };
}

describe("an OpenRouter key never becomes a Perplexity chat credential", () => {
  let root: string;
  const savedState = process.env.PLAYER_ONE_STATE_DIR;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "perplexity-key-isolation-"));
    process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
    fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
    fs.mkdirSync(path.join(root, "agent"), { recursive: true });
    // A key on the box running the test must not reach it.
    vi.stubEnv("PERPLEXITY_API_KEY", "");
    vi.stubEnv("OPENROUTER_API_KEY", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (savedState === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = savedState;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("is not among the provider's declared environment variables", () => {
    expect(getProviderEnvVars("perplexity")).toEqual(["PERPLEXITY_API_KEY"]);
    expect(getKnownProvider("perplexity")?.envVars).toEqual(["PERPLEXITY_API_KEY"]);
  });

  it("is not resolved as the provider's key from the environment", () => {
    expect(resolveEnvApiKey("perplexity", OPENROUTER_ONLY)).toBeNull();
    expect(resolveEnvApiKey("perplexity", PERPLEXITY_ONLY)?.apiKey).toBe(PERPLEXITY_KEY);
    // With both set, the Perplexity key is the one used, and the OpenRouter key is still OpenRouter's.
    expect(resolveEnvApiKey("perplexity", BOTH)?.apiKey).toBe(PERPLEXITY_KEY);
    expect(resolveEnvApiKey("openrouter", BOTH)?.apiKey).toBe(OPENROUTER_KEY);
  });

  it("does not register Perplexity's models, so no request is built, on an OpenRouter key or account alone", () => {
    vi.stubEnv("OPENROUTER_API_KEY", OPENROUTER_KEY);
    const agentDir = path.join(root, "agent");
    saveAuthProfileStore(structuredClone(OPENROUTER_ACCOUNT_ONLY), agentDir);
    const gatedIds = () => resolveCuratedProviderGates(agentDir).gatedProviders.map((provider) => provider.id);

    expect(gatedIds()).not.toContain("perplexity");

    // Perplexity's own key in the environment is no connection either (plan
    // one-provider-connection, phase 7): only its own connection registers it.
    vi.stubEnv("PERPLEXITY_API_KEY", PERPLEXITY_KEY);
    expect(gatedIds()).not.toContain("perplexity");

    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          ...structuredClone(OPENROUTER_ACCOUNT_ONLY.profiles),
          "perplexity:default": { type: "api_key", provider: "perplexity", key: PERPLEXITY_KEY }, // secret-scan-ok: inert fixture
        },
      },
      agentDir,
    );
    expect(resolveCuratedProviderGates(agentDir).gatedProviders).toContainEqual(
      expect.objectContaining({ id: "perplexity", baseUrl: PERPLEXITY_BASE_URL, api: "openai-responses" }),
    );
  });

  it("finds no key for a chat request to Perplexity on an OpenRouter account or key alone", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", OPENROUTER_KEY);

    await expect(
      resolveApiKeyForProvider({ provider: "perplexity", cfg: {}, store: OPENROUTER_ACCOUNT_ONLY }),
    ).rejects.toThrow(/No API key found for provider "perplexity"/u);
    // The same key is still OpenRouter's.
    const openrouter = await resolveApiKeyForProvider({
      provider: "openrouter",
      cfg: {},
      store: OPENROUTER_ACCOUNT_ONLY,
    });
    expect(openrouter.apiKey).toBe(OPENROUTER_KEY);
  });

  it("is not offered to the vault migration as a Perplexity credential", () => {
    const { candidates } = discoverProviderEnvironmentCandidates({ env: OPENROUTER_ONLY });
    expect(candidates.flatMap((candidate) => candidate.providers)).toEqual(["openrouter"]);
  });
});

describe("an OpenRouter connection never serves Perplexity's search", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("Perplexity's search runs on the Perplexity connection, and OpenRouter's Sonar search on the OpenRouter connection", () => {
    const connectionOf = (id: string) =>
      listBundledWebSearchProviders().find((provider) => provider.id === id)?.connection;
    expect(connectionOf("perplexity")).toBe("perplexity");
    expect(connectionOf("openrouter")).toBe("openrouter");
  });

  it("with only an OpenRouter account connected, Perplexity's search is not connected and no key is read", async () => {
    vi.stubEnv("PERPLEXITY_API_KEY", "");
    vi.stubEnv("OPENROUTER_API_KEY", OPENROUTER_KEY);
    const seam = seamOver(OPENROUTER_ACCOUNT_ONLY);
    const resolveKey = vi.spyOn(seam, "resolveKey");

    const perplexity = await resolveWebToolConnection(
      { tool: "web_search (perplexity)", provider: "perplexity" },
      seam,
    );

    expect(perplexity).toMatchObject({
      ok: false,
      reason: "not-connected",
      result: { error: "provider_not_connected" },
    });
    expect(JSON.stringify(perplexity)).not.toContain(OPENROUTER_KEY);
    expect(resolveKey).not.toHaveBeenCalled();
  });

  it("the same OpenRouter account serves OpenRouter's own search, on OpenRouter's endpoint", async () => {
    const openrouter = await resolveWebToolConnection(
      { tool: "web_search (openrouter)", provider: "openrouter" },
      seamOver(OPENROUTER_ACCOUNT_ONLY),
    );

    expect(openrouter).toEqual({
      ok: true,
      connection: { apiKey: OPENROUTER_KEY, baseUrl: "https://openrouter.ai/api/v1" }, // secret-scan-ok: inert fixture or the connection's key passed on
    });
  });
});
