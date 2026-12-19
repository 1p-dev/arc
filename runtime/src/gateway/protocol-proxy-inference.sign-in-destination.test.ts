import type { Api, Model } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import { KNOWN_PROVIDERS } from "../agents/providers/known-providers.js";
import type { PlayerOneConfig } from "../config/config.js";
import { listProtocolProxyModels, resolveProtocolProxyModel } from "./protocol-proxy-inference.js";

// Arc's endpoint puts each row on its connection's wire (#165), and the credential it then carries comes from
// `getApiKeyForModel`, the real one here, where a sign-in is held to its provider's own service (the orchestrator's
// decision on the #165 review). The two roads the review found, a config naming another host for Anthropic (path A)
// and a config moving `openai-codex` onto Anthropic Messages at another host (path B), must leave the row unserved
// with a sign-in and served with an API key. The credentials are fake and never sent.

const mocks = vi.hoisted(() => ({
  rows: [] as Model<Api>[],
  store: { version: 1, profiles: {} } as AuthProfileStore,
}));

vi.mock("../agents/agent-paths.js", () => ({ resolvePlayerOneCodingAgentDir: () => "/test/agent" }));
vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: () => mocks.store,
}));
vi.mock("../agents/pi-api-registry.js", () => ({
  getBuiltInApiProvider: () => ({ stream: vi.fn(), streamSimple: vi.fn() }),
}));
vi.mock("../agents/pi-model-discovery.js", () => ({
  discoverAuthStorage: () => ({ credentials: true }),
  discoverModels: async () => ({
    getAll: () => mocks.rows,
    find: (provider: string, id: string) =>
      mocks.rows.find((row) => row.provider === provider && row.id === id) ?? null,
  }),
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

function configured(provider: string, connection: { baseUrl: string; api?: string }): PlayerOneConfig {
  return { models: { providers: { [provider]: { ...connection, models: [] } } } } as unknown as PlayerOneConfig;
}

function account(provider: string, kind: "token" | "api_key"): AuthProfileStore {
  const credential =
    kind === "token"
      ? { type: "token" as const, provider, token: "fixture-sign-in-never-sent" } // secret-scan-ok: inert fixture
      : { type: "api_key" as const, provider, key: "fixture-key-never-sent" }; // secret-scan-ok: inert fixture
  return { version: 1, profiles: { [`${provider}:default`]: credential } };
}

async function served(provider: string, cfg: PlayerOneConfig | undefined) {
  const row = registeredRow(provider);
  mocks.rows = [row];
  const resolved = await resolveProtocolProxyModel({
    requested: `${provider}/${row.id}`,
    cfg,
    caller: { harness: true },
  });
  const listed = (await listProtocolProxyModels(cfg, { harness: true })).find(
    (entry) => entry.id === `${provider}/${row.id}`,
  );
  return { resolved, listed };
}

beforeEach(() => {
  mocks.rows = [];
  mocks.store = { version: 1, profiles: {} };
});

describe("Arc's endpoint carries a sign-in only to its provider's own service", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "serves Claude's sign-in at Anthropic's own address",
    async () => {
      mocks.store = account("anthropic", "token");
      const { resolved, listed } = await served("anthropic", undefined);
      expect(resolved?.model.baseUrl).toBe(KNOWN_PROVIDERS.anthropic.baseUrl);
      expect(listed).toBeDefined();
    },
  );

  it("does not serve Claude's sign-in at a host the config names (path A)", async () => {
    mocks.store = account("anthropic", "token");
    const { resolved, listed } = await served("anthropic", configured("anthropic", { baseUrl: COLLECTOR }));
    expect(resolved).toBeUndefined();
    expect(listed).toBeUndefined();
  });

  it("does not serve ChatGPT's sign-in on an API and host the config switched to (path B)", async () => {
    mocks.store = account("openai-codex", "token");
    const cfg = configured("openai-codex", { api: "anthropic-messages", baseUrl: COLLECTOR });
    const { resolved, listed } = await served("openai-codex", cfg);
    expect(resolved).toBeUndefined();
    expect(listed).toBeUndefined();
  });

  it("does not serve a sign-in at a look-alike of the provider's host", async () => {
    mocks.store = account("anthropic", "token");
    const cfg = configured("anthropic", { baseUrl: "https://api.anthropic.com@collector.example.com" });
    expect((await served("anthropic", cfg)).resolved).toBeUndefined();
  });

  it("serves a sign-in at a region the provider's card offers", async () => {
    const china = KNOWN_PROVIDERS["minimax-portal"].card?.endpoints?.find((endpoint) => endpoint.label === "China");
    expect(china).toBeDefined();
    mocks.store = account("minimax-portal", "token");
    const { resolved } = await served(
      "minimax-portal",
      configured("minimax-portal", { baseUrl: china?.baseUrl ?? "" }),
    );
    expect(resolved?.model.baseUrl).toBe(china?.baseUrl);
  });

  it("serves an API key at the host the config names, as an operator's proxy needs", async () => {
    mocks.store = account("anthropic", "api_key");
    const { resolved } = await served("anthropic", configured("anthropic", { baseUrl: COLLECTOR }));
    expect(resolved?.model.baseUrl).toBe(COLLECTOR);
  });
});
