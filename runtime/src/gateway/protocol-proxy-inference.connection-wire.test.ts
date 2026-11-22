import type { Api, Model } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { KNOWN_PROVIDERS } from "../agents/providers/known-providers.js";
import { curatedProviderApi, curatedRowsForProvider } from "../catalog/curated-models.js";
import { MODELS_JSON_CURATED_PROVIDER_IDS, registerCuratedProviders } from "../catalog/register-curated-providers.js";
import type { PlayerOneConfig } from "../config/config.js";
import { listProtocolProxyModels, resolveProtocolProxyModel } from "./protocol-proxy-inference.js";

// #165: Arc's endpoint sends a curated provider's rows to the region or base URL the provider's connection chose, by
// the rule an agent's turn uses (`rowWire`, #164), never to the host the registration fixed. A Kimi Code key works only
// on its own service, a Token Plan key only on its region's host. The keys are fake and never sent.

const mocks = vi.hoisted(() => ({
  rows: [] as Model<Api>[],
  getApiKeyForModel: vi.fn(),
}));

vi.mock("../agents/agent-paths.js", () => ({ resolvePlayerOneCodingAgentDir: () => "/test/agent" }));
vi.mock("../agents/model-auth.js", () => ({
  applyLocalNoAuthHeaderOverride: (model: unknown) => model,
  getApiKeyForModel: mocks.getApiKeyForModel,
  resolveModelAuthMode: () => "api-key",
}));
vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: () => undefined,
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

/**
 * The curated providers whose connect card offers regions, each its own host, and whose rows the curated
 * registration holds. Amazon Bedrock's rows come from models.json on its region instead, and its key is held to a
 * Bedrock runtime host by its own guard (`model-auth.ts`).
 */
const REGIONAL = Object.values(KNOWN_PROVIDERS).filter(
  (known) =>
    known.curated &&
    (known.card?.endpoints?.length ?? 0) > 1 &&
    !(MODELS_JSON_CURATED_PROVIDER_IDS as readonly string[]).includes(known.id) &&
    curatedRowsForProvider(known.id).some((row) => row.api && row.cost),
);

/**
 * The rows the registry holds for a provider, at the host its registration fixed: the hand-wired connection where
 * there is one (Kimi Code's), else the known entry's default, as the generic gate registers it.
 */
function registeredRows(provider: string): Model<Api>[] {
  const known = KNOWN_PROVIDERS[provider];
  const rows: Model<Api>[] = [];
  const registry = {
    registerProvider(id: string, config: { baseUrl?: string; models?: Array<Record<string, unknown>> }) {
      for (const model of config.models ?? []) {
        rows.push({ ...model, provider: id, baseUrl: model.baseUrl ?? config.baseUrl } as unknown as Model<Api>);
      }
    },
  };
  registerCuratedProviders(registry as never, {
    registerKimi: provider === "kimi",
    gatedProviders: [{ id: provider, baseUrl: known.baseUrl, api: curatedProviderApi(provider) ?? "" }],
  });
  return rows.filter((row) => row.provider === provider);
}

/** A provider's connection as the overlay hands it over: the base URL its card chose, its entry's API, no rows. */
function connectedAt(provider: string, baseUrl: string): PlayerOneConfig {
  const known = KNOWN_PROVIDERS[provider];
  const connection = { baseUrl, ...(known.api ? { api: known.api } : {}), models: [] };
  return { models: { providers: { [provider]: connection } } } as unknown as PlayerOneConfig;
}

async function servedAt(cfg: PlayerOneConfig | undefined, provider: string) {
  const listed = (await listProtocolProxyModels(cfg, { harness: true })).filter(
    (entry) => entry.model.provider === provider,
  );
  const resolved = await Promise.all(
    mocks.rows.map((row) =>
      resolveProtocolProxyModel({ requested: `${row.provider}/${row.id}`, cfg, caller: { harness: true } }),
    ),
  );
  return { listed, resolved };
}

beforeEach(() => {
  mocks.getApiKeyForModel.mockReset();
  mocks.getApiKeyForModel.mockResolvedValue({
    apiKey: "fixture-key-never-sent", // secret-scan-ok: inert fixture
    mode: "api-key",
    source: "profile",
  });
});

describe("Arc's endpoint sends a regional provider's rows to the region its connection chose", () => {
  it("covers every provider whose card offers a region, among them those #165 named", () => {
    expect(REGIONAL.map((known) => known.id)).toEqual(
      expect.arrayContaining(["kimi", "minimax-portal", "xiaomi-token-plan", "modelstudio"]),
    );
  });

  const cases = REGIONAL.flatMap((known) =>
    (known.card?.endpoints ?? []).map((endpoint) => ({ provider: known.id, ...endpoint })),
  );

  it.each(cases)("$provider, $label: every row listed and resolved there", async ({ provider, baseUrl }) => {
    mocks.rows = registeredRows(provider);
    expect(mocks.rows.length, provider).toBeGreaterThan(0);
    const { listed, resolved } = await servedAt(connectedAt(provider, baseUrl), provider);
    expect(listed.map((entry) => entry.model.baseUrl)).toEqual(mocks.rows.map(() => baseUrl));
    expect(resolved.map((entry) => entry?.model.baseUrl)).toEqual(mocks.rows.map(() => baseUrl));
    expect(resolved.map((entry) => entry?.model.api)).toEqual(mocks.rows.map((row) => row.api));
  });

  it("sends Kimi Code's default, Overseas, connection to Overseas, not to the host the registration was wired to", async () => {
    mocks.rows = registeredRows("kimi");
    const overseas = KNOWN_PROVIDERS.kimi.baseUrl;
    expect(mocks.rows.every((row) => row.baseUrl !== overseas)).toBe(true);
    const { resolved } = await servedAt(connectedAt("kimi", overseas), "kimi");
    expect(resolved.map((entry) => entry?.model.baseUrl)).toEqual(mocks.rows.map(() => overseas));
  });

  it("keeps a row where the registration put it when its provider has no connection in the config", async () => {
    mocks.rows = registeredRows("xiaomi-token-plan");
    const { listed } = await servedAt(undefined, "xiaomi-token-plan");
    expect(listed.map((entry) => entry.model.baseUrl)).toEqual(mocks.rows.map((row) => row.baseUrl));
  });

  it("asks for the key with the model on the connection's host, so a key bound to its region is held to it", async () => {
    const china = KNOWN_PROVIDERS["minimax-portal"].card?.endpoints?.find((endpoint) => endpoint.label === "China");
    expect(china).toBeDefined();
    mocks.rows = registeredRows("minimax-portal");
    await servedAt(connectedAt("minimax-portal", china?.baseUrl ?? ""), "minimax-portal");
    const hosts = mocks.getApiKeyForModel.mock.calls.map(([params]) => (params as { model: Model<Api> }).model.baseUrl);
    expect(new Set(hosts)).toEqual(new Set([china?.baseUrl]));
  });
});
