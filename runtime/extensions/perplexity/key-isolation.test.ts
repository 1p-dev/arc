import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../src/agents/auth-profiles/types.js";
import { resolveEnvApiKey } from "../../src/agents/model-auth-env.js";
import { resolveApiKeyForProvider } from "../../src/agents/model-auth.js";
import { resolveCuratedProviderGates } from "../../src/agents/pi-model-discovery.js";
import { getKnownProvider } from "../../src/agents/providers/known-providers.js";
import { hasBundledWebSearchPluginKey } from "../../src/plugins/config-state.js";
import { getProviderEnvVars } from "../../src/secrets/provider-env-vars.js";
import { discoverProviderEnvironmentCandidates } from "../../src/vault/migration/provider-env.js";
import { PERPLEXITY_BASE_URL } from "./provider-catalog.js";
import { createPerplexityWebSearchProvider } from "./src/perplexity-web-search-provider.js";

// Perplexity's web search can run on an OpenRouter key, so the plugin lists
// OPENROUTER_API_KEY for its search. Perplexity is also a chat provider, and a
// provider's environment variables are sent as its key. If the OpenRouter key
// were one of them, the first chat turn on a Perplexity model would put the
// user's OpenRouter key in a request to api.perplexity.ai. Every path that could
// is pinned here, beside the search that still needs the variable.

// Fake values: these must never look like a real key.
const OPENROUTER_KEY = "sk-or-v1-isolation-fixture"; // secret-scan-ok: fixture
const PERPLEXITY_KEY = "pplx-isolation-fixture"; // secret-scan-ok: fixture
const OPENROUTER_ONLY = { OPENROUTER_API_KEY: OPENROUTER_KEY }; // secret-scan-ok: fixture
const PERPLEXITY_ONLY = { PERPLEXITY_API_KEY: PERPLEXITY_KEY }; // secret-scan-ok: fixture
const BOTH = { ...OPENROUTER_ONLY, ...PERPLEXITY_ONLY };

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

  it("does not register Perplexity's models, so no request is built, on an OpenRouter key alone", () => {
    vi.stubEnv("OPENROUTER_API_KEY", OPENROUTER_KEY);
    const agentDir = path.join(root, "agent");

    expect(resolveCuratedProviderGates(agentDir).gatedProviders.map((provider) => provider.id)).not.toContain(
      "perplexity",
    );

    vi.stubEnv("PERPLEXITY_API_KEY", PERPLEXITY_KEY);
    expect(resolveCuratedProviderGates(agentDir).gatedProviders).toContainEqual(
      expect.objectContaining({ id: "perplexity", baseUrl: PERPLEXITY_BASE_URL, api: "openai-responses" }),
    );
  });

  it("finds no key for a chat request to Perplexity on an OpenRouter key alone", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", OPENROUTER_KEY);
    const store: AuthProfileStore = { version: 1, profiles: {} };

    await expect(resolveApiKeyForProvider({ provider: "perplexity", cfg: {}, store })).rejects.toThrow(
      /No API key found for provider "perplexity"/u,
    );
    // The same key is still OpenRouter's.
    const openrouter = await resolveApiKeyForProvider({ provider: "openrouter", cfg: {}, store });
    expect(openrouter.apiKey).toBe(OPENROUTER_KEY);
  });

  it("is not offered to the vault migration as a Perplexity credential", () => {
    const { candidates } = discoverProviderEnvironmentCandidates({ env: OPENROUTER_ONLY });
    expect(candidates.flatMap((candidate) => candidate.providers)).toEqual(["openrouter"]);
  });
});

describe("Perplexity's web search keeps reading the OpenRouter key", () => {
  it("lists it among the search provider's own variables", () => {
    expect(createPerplexityWebSearchProvider().envVars).toEqual(["PERPLEXITY_API_KEY", "OPENROUTER_API_KEY"]);
  });

  it("counts it as a search key for the plugin", () => {
    expect(hasBundledWebSearchPluginKey({ pluginId: "perplexity", env: OPENROUTER_ONLY })).toBe(true);
  });
});
