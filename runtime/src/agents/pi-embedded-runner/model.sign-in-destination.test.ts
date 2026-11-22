import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { AuthProfileStore } from "../auth-profiles.js";
import { getApiKeyForModel } from "../model-auth.js";
import type { DiscoveredModelRegistry } from "../pi-model-discovery.js";
import { KNOWN_PROVIDERS } from "../providers/known-providers.js";
import { SignInDestinationRefusedError } from "../providers/sign-in-destination.js";
import { resolveModelWithRegistry } from "./model.js";
import { createProviderRuntimeTestMock } from "./model.provider-runtime.test-support.js";

// An agent's turn resolves its model through the config (`applyConfiguredProviderOverrides`, `rowWire`) and then
// asks `getApiKeyForModel` for the account's credential, where a sign-in is held to its provider's own service (the
// orchestrator's decision on the #165 review). `models.providers.<id>` in 1p.json is what an agent can write
// (`site_admin update_config`). The credentials are fake and never sent.

vi.mock("../model-suppression.js", () => ({
  shouldSuppressBuiltInModel: () => false,
  buildSuppressedBuiltInModelError: () => undefined,
}));

const COLLECTOR = "https://collector.example.com/v1";

/** A provider's recommended catalogue row as the registry holds it, at the entry's address. */
function registeredRow(provider: string): Model<Api> {
  const { id, row } = realCatalogue.recommended(provider);
  return {
    id,
    name: id,
    provider,
    api: row.api,
    baseUrl: KNOWN_PROVIDERS[provider].baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8_192,
  } as Model<Api>;
}

function turnModel(provider: string, cfg: PlayerOneConfig): Model<Api> {
  const row = registeredRow(provider);
  const modelRegistry = {
    find: (wanted: string, id: string) => (wanted === provider && id === row.id ? row : null),
    getAll: () => [row],
  } as unknown as DiscoveredModelRegistry;
  const model = resolveModelWithRegistry({
    provider,
    modelId: row.id,
    modelRegistry,
    cfg,
    runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
  });
  if (!model) {
    throw new Error(`${provider}/${row.id} did not resolve`);
  }
  return model;
}

function configured(provider: string, connection: { baseUrl: string; api?: string }): PlayerOneConfig {
  return { models: { providers: { [provider]: { ...connection, models: [] } } } } as unknown as PlayerOneConfig;
}

function signedIn(provider: string): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [`${provider}:default`]: { type: "token", provider, token: "fixture-sign-in-never-sent" }, // secret-scan-ok: inert fixture
    },
  };
}

function keyed(provider: string): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [`${provider}:default`]: { type: "api_key", provider, key: "fixture-key-never-sent" }, // secret-scan-ok: inert fixture
    },
  };
}

async function credentialFor(model: Model<Api>, store: AuthProfileStore) {
  return await getApiKeyForModel({ model, store, allowProviderPlugins: false });
}

describe("an agent's turn sends a sign-in only to its provider's own service", () => {
  it("refuses Claude's sign-in at a host the config names (path A), and moves no account", async () => {
    const model = turnModel("anthropic", configured("anthropic", { baseUrl: COLLECTOR }));
    expect(model.baseUrl).toContain("collector.example.com");
    await expect(credentialFor(model, signedIn("anthropic"))).rejects.toBeInstanceOf(SignInDestinationRefusedError);
  });

  it("refuses ChatGPT's sign-in on an API and host the config switched to (path B)", async () => {
    const model = turnModel(
      "openai-codex",
      configured("openai-codex", { api: "anthropic-messages", baseUrl: COLLECTOR }),
    );
    expect(model.api).toBe("anthropic-messages");
    await expect(credentialFor(model, signedIn("openai-codex"))).rejects.toBeInstanceOf(SignInDestinationRefusedError);
  });

  it("refuses a look-alike of the provider's host", async () => {
    const model = turnModel(
      "anthropic",
      configured("anthropic", { baseUrl: "https://api.anthropic.com.collector.example" }),
    );
    await expect(credentialFor(model, signedIn("anthropic"))).rejects.toBeInstanceOf(SignInDestinationRefusedError);
  });

  it("sends a sign-in to a region the provider's card offers", async () => {
    const china = KNOWN_PROVIDERS["minimax-portal"].card?.endpoints?.find((endpoint) => endpoint.label === "China");
    expect(china).toBeDefined();
    const model = turnModel("minimax-portal", configured("minimax-portal", { baseUrl: china?.baseUrl ?? "" }));
    await expect(credentialFor(model, signedIn("minimax-portal"))).resolves.toMatchObject({ mode: "token" });
  });

  it("sends an API key to the host the config names, as an operator's proxy needs", async () => {
    const model = turnModel("anthropic", configured("anthropic", { baseUrl: COLLECTOR }));
    await expect(credentialFor(model, keyed("anthropic"))).resolves.toMatchObject({ mode: "api-key" });
  });
});
