import type { Api, AssistantMessageEventStream, Context, Model, ProviderStreamOptions } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import { TEST_HARNESS_PROVIDER_ID } from "../agents/test-harness/catalog.js";
import { accountPlanMetadata } from "../canon/account-plan.js";

const mocks = vi.hoisted(() => ({
  applyLocalNoAuthHeaderOverride: vi.fn((model: unknown) => model),
  discoverAuthStorage: vi.fn(() => ({ credentials: true })),
  discoverModels: vi.fn(),
  find: vi.fn(),
  getAll: vi.fn(),
  getApiKeyForModel: vi.fn(),
  getBuiltInApiProvider: vi.fn(),
  resolveModelAuthMode: vi.fn(),
  authStore: undefined as AuthProfileStore | undefined,
}));

vi.mock("../agents/agent-paths.js", () => ({
  resolvePlayerOneCodingAgentDir: () => "/test/agent",
}));

vi.mock("../agents/model-auth.js", () => ({
  applyLocalNoAuthHeaderOverride: mocks.applyLocalNoAuthHeaderOverride,
  getApiKeyForModel: mocks.getApiKeyForModel,
  resolveModelAuthMode: mocks.resolveModelAuthMode,
}));

// The account-plan cost seam reads the auth store for a provider whose
// catalogue declares the plan switch; everything else here never reaches it.
vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: () => mocks.authStore,
}));

vi.mock("../agents/pi-api-registry.js", () => ({
  getBuiltInApiProvider: mocks.getBuiltInApiProvider,
}));

vi.mock("../agents/pi-model-discovery.js", () => ({
  discoverAuthStorage: mocks.discoverAuthStorage,
  discoverModels: mocks.discoverModels,
}));

function model(provider: string, id: string, api: Api = "openai-completions"): Model<Api> {
  return {
    provider,
    id,
    name: id,
    api,
    baseUrl: "https://provider.example/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  };
}

describe("raw protocol model resolution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.discoverModels.mockResolvedValue({
      find: mocks.find,
      getAll: mocks.getAll,
    });
    mocks.getBuiltInApiProvider.mockImplementation((api: Api) =>
      api === "openai-completions" ? { stream: vi.fn(), streamSimple: vi.fn() } : undefined,
    );
    mocks.resolveModelAuthMode.mockReturnValue("api-key");
    mocks.getApiKeyForModel.mockResolvedValue({
      apiKey: "provider-secret", // secret-scan-ok: test fixture
      source: "test",
      mode: "api-key",
    });
  });

  it("lists only immutable models whose credential can reach their upstream", async () => {
    const callable = model("openai", "gpt-test");
    const pluginApi = model("plugin", "plugin-test", "plugin-api");
    // An OAuth credential on an api whose adapter would put it in `x-api-key`.
    // Still refused after the 2026-09-04 ruling: "any type of connected
    // anthropic account" is about the Anthropic WIRE, not about every provider.
    const oauth = model("anthropic", "claude-test", "openai-completions");
    mocks.getAll.mockReturnValue([callable, pluginApi, oauth]);
    mocks.resolveModelAuthMode.mockImplementation((provider: string) =>
      provider === "anthropic" ? "oauth" : "api-key",
    );
    const { listProtocolProxyModels } = await import("./protocol-proxy-inference.js");

    const listed = await listProtocolProxyModels();

    expect(listed.map((entry) => entry.id)).toEqual(["openai/gpt-test"]);
    expect(mocks.discoverModels).toHaveBeenCalledWith(expect.anything(), "/test/agent", {
      apiProviderResolver: mocks.getBuiltInApiProvider,
      refreshProviderDiscovery: false,
    });
    expect(mocks.getApiKeyForModel).toHaveBeenCalledTimes(1);
    expect(mocks.getApiKeyForModel).toHaveBeenCalledWith(
      expect.objectContaining({ allowProviderPlugins: false, apiKeyOnly: true }),
    );
  });

  it("excludes ambient credential markers and the loopback test harness", async () => {
    const ambient = model("google-vertex", "gemini-test");
    const harness = model(TEST_HARNESS_PROVIDER_ID, "echo-test");
    mocks.getAll.mockReturnValue([ambient, harness]);
    mocks.find.mockImplementation((provider: string, id: string) =>
      provider === ambient.provider && id === ambient.id
        ? ambient
        : provider === harness.provider && id === harness.id
          ? harness
          : null,
    );
    mocks.getApiKeyForModel.mockResolvedValue({
      apiKey: "gcp-vertex-credentials",
      source: "gcloud adc",
      mode: "api-key",
    });
    const { listProtocolProxyModels, resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    await expect(listProtocolProxyModels()).resolves.toEqual([]);
    await expect(
      resolveProtocolProxyModel({ requested: `${ambient.provider}/${ambient.id}` }),
    ).resolves.toBeUndefined();
    await expect(
      resolveProtocolProxyModel({ requested: `${harness.provider}/${harness.id}` }),
    ).resolves.toBeUndefined();
  });

  it("lists an Anthropic-wire model held by a subscription, and asks for no key", async () => {
    // Any connected Anthropic account serves Anthropic models. RED at the parent commit, where
    // `apiKeyOnly` was passed unconditionally and an oauth mode was refused
    // before the resolver was even called.
    const claude = model("anthropic", "claude-sonnet-4-6", "anthropic-messages");
    mocks.getAll.mockReturnValue([claude]);
    mocks.getBuiltInApiProvider.mockImplementation((api: Api) =>
      api === "anthropic-messages" ? { stream: vi.fn(), streamSimple: vi.fn() } : undefined,
    );
    mocks.resolveModelAuthMode.mockReturnValue("oauth");
    mocks.getApiKeyForModel.mockResolvedValue({
      apiKey: "sk-ant-oat01-subscription", // secret-scan-ok: test fixture
      source: "profile:anthropic-sub",
      mode: "oauth",
    });
    const { listProtocolProxyModels } = await import("./protocol-proxy-inference.js");

    const listed = await listProtocolProxyModels();

    expect(listed.map((entry) => entry.id)).toEqual(["anthropic/claude-sonnet-4-6"]);
    expect(mocks.getApiKeyForModel).toHaveBeenCalledWith(expect.not.objectContaining({ apiKeyOnly: true }));
  });

  it("lists an Anthropic-wire model held by a setup token, and one held by a key", async () => {
    // A mixed instance: three accounts of different kinds, one list.
    const claude = model("anthropic", "claude-sonnet-4-6", "anthropic-messages");
    mocks.getAll.mockReturnValue([claude]);
    mocks.getBuiltInApiProvider.mockImplementation((api: Api) =>
      api === "anthropic-messages" ? { stream: vi.fn(), streamSimple: vi.fn() } : undefined,
    );
    const { listProtocolProxyModels } = await import("./protocol-proxy-inference.js");

    for (const mode of ["token", "mixed", "api-key"]) {
      mocks.resolveModelAuthMode.mockReturnValue(mode);
      mocks.getApiKeyForModel.mockResolvedValue({
        apiKey: "sk-ant-oat01-setup", // secret-scan-ok: test fixture
        source: `profile:${mode}`,
        mode: mode === "mixed" ? "oauth" : mode,
      });
      await expect(listProtocolProxyModels()).resolves.toHaveLength(1);
    }
  });

  it("still refuses an ambient credential on the Anthropic wire", async () => {
    // The control that the widening is about credential KIND, not about
    // skipping the filter: aws-sdk carries no forwardable secret at all, and a
    // marker is an inert placeholder, so neither becomes a listed model.
    const claude = model("anthropic", "claude-sonnet-4-6", "anthropic-messages");
    mocks.getAll.mockReturnValue([claude]);
    mocks.getBuiltInApiProvider.mockImplementation((api: Api) =>
      api === "anthropic-messages" ? { stream: vi.fn(), streamSimple: vi.fn() } : undefined,
    );
    const { listProtocolProxyModels } = await import("./protocol-proxy-inference.js");

    mocks.resolveModelAuthMode.mockReturnValue("aws-sdk");
    mocks.getApiKeyForModel.mockResolvedValue({ source: "aws-sdk default chain", mode: "aws-sdk" });
    await expect(listProtocolProxyModels()).resolves.toEqual([]);

    mocks.resolveModelAuthMode.mockReturnValue("oauth");
    mocks.getApiKeyForModel.mockResolvedValue({ apiKey: "oauth:anthropic", source: "marker", mode: "oauth" });
    await expect(listProtocolProxyModels()).resolves.toEqual([]);
  });

  it("requires an exact qualified provider/model and never falls back", async () => {
    const callable = model("openai", "gpt-test");
    mocks.find.mockImplementation((provider: string, id: string) =>
      provider === "openai" && id === "gpt-test" ? callable : null,
    );
    const { resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    await expect(resolveProtocolProxyModel({ requested: "openai/gpt-test" })).resolves.toMatchObject({
      id: "openai/gpt-test",
      apiKey: "provider-secret",
    });
    for (const requested of [undefined, "", "gpt-test", "agent:main", "openai/missing"]) {
      await expect(resolveProtocolProxyModel({ requested })).resolves.toBeUndefined();
    }

    expect(mocks.find).toHaveBeenCalledWith("openai", "gpt-test");
    expect(mocks.find).toHaveBeenCalledWith("openai", "missing");
    expect(mocks.find).not.toHaveBeenCalledWith("agent:main", expect.anything());
  });

  it("passes the stored provider key only in immutable stream options", async () => {
    const stream = vi.fn(() => ({ result: vi.fn() }) as unknown as AssistantMessageEventStream);
    const resolved = {
      id: "openai/gpt-test",
      model: model("openai", "gpt-test"),
      apiKey: "provider-secret", // secret-scan-ok: test fixture
      stream,
    };
    const context: Context = {
      systemPrompt: "caller system",
      messages: [{ role: "user", content: "caller input", timestamp: 1 }],
    };
    const { runProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    runProtocolProxyModel({
      resolved,
      context,
      options: {
        temperature: 0.2,
        apiKey: "attacker-value", // secret-scan-ok: deliberate runtime boundary fixture
      } as Omit<ProviderStreamOptions, "apiKey">,
    });

    expect(stream).toHaveBeenCalledWith(resolved.model, context, {
      temperature: 0.2,
      apiKey: "provider-secret",
    });
  });
});

describe("the proxy prices an account on a plan at zero", () => {
  useFixtureCatalogue();

  const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const LISTED = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.discoverModels.mockResolvedValue({ find: mocks.find, getAll: mocks.getAll });
    mocks.getBuiltInApiProvider.mockImplementation((api: Api) =>
      api === "openai-completions" ? { stream: vi.fn(), streamSimple: vi.fn() } : undefined,
    );
    mocks.resolveModelAuthMode.mockReturnValue("api-key");
  });

  it("hands the upstream call a zero-cost model when the resolved account is on a plan, and the listed one otherwise", async () => {
    // The fixture's priced provider with the plan switch.
    const plan = fixtureModel("plan-priced");
    const planModel = { ...model(plan.provider, plan.id), cost: { ...LISTED } };
    mocks.getAll.mockReturnValue([planModel]);
    mocks.find.mockImplementation((provider: string, id: string) =>
      provider === plan.provider && id === plan.id ? planModel : null,
    );
    mocks.authStore = {
      version: 1,
      profiles: {
        [`${plan.provider}:flat`]: { type: "api_key", provider: plan.provider, metadata: accountPlanMetadata(true) },
        [`${plan.provider}:metered`]: {
          type: "api_key",
          provider: plan.provider,
          metadata: accountPlanMetadata(false),
        },
      } as AuthProfileStore["profiles"],
    };
    const { listProtocolProxyModels, resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    for (const [account, cost] of [
      ["flat", ZERO],
      ["metered", LISTED],
    ] as const) {
      mocks.getApiKeyForModel.mockResolvedValue({
        apiKey: "provider-secret", // secret-scan-ok: test fixture
        source: `profile:${plan.provider}:${account}`,
        mode: "api-key",
        profileId: `${plan.provider}:${account}`,
      });
      const resolved = await resolveProtocolProxyModel({ requested: `${plan.provider}/${plan.id}` });
      expect(resolved?.model.cost, account).toEqual(cost);
      const listed = await listProtocolProxyModels();
      expect(
        listed.map((entry) => entry.model.cost),
        account,
      ).toEqual([cost]);
    }
    // The registry's own row is never changed: the next resolution starts from the listed price.
    expect(planModel.cost).toEqual(LISTED);
  });
});
