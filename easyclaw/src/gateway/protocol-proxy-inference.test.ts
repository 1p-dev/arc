import type {
  Api,
  AssistantMessageEventStream,
  Context,
  Model,
  ProviderStreamOptions,
} from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_HARNESS_PROVIDER_ID } from "../agents/test-harness/catalog.js";

const mocks = vi.hoisted(() => ({
  applyLocalNoAuthHeaderOverride: vi.fn((model: unknown) => model),
  discoverAuthStorage: vi.fn(() => ({ credentials: true })),
  discoverModels: vi.fn(),
  find: vi.fn(),
  getAll: vi.fn(),
  getApiKeyForModel: vi.fn(),
  getBuiltInApiProvider: vi.fn(),
  resolveModelAuthMode: vi.fn(),
}));

vi.mock("../agents/agent-paths.js", () => ({
  resolveEasyCodingAgentDir: () => "/test/agent",
}));

vi.mock("../agents/model-auth.js", () => ({
  applyLocalNoAuthHeaderOverride: mocks.applyLocalNoAuthHeaderOverride,
  getApiKeyForModel: mocks.getApiKeyForModel,
  resolveModelAuthMode: mocks.resolveModelAuthMode,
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

  it("lists only immutable, API-key-backed models", async () => {
    const callable = model("openai", "gpt-test");
    const pluginApi = model("plugin", "plugin-test", "plugin-api");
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
    const { listProtocolProxyModels, resolveProtocolProxyModel } =
      await import("./protocol-proxy-inference.js");

    await expect(listProtocolProxyModels()).resolves.toEqual([]);
    await expect(
      resolveProtocolProxyModel({ requested: `${ambient.provider}/${ambient.id}` }),
    ).resolves.toBeUndefined();
    await expect(
      resolveProtocolProxyModel({ requested: `${harness.provider}/${harness.id}` }),
    ).resolves.toBeUndefined();
  });

  it("requires an exact qualified provider/model and never falls back", async () => {
    const callable = model("openai", "gpt-test");
    mocks.find.mockImplementation((provider: string, id: string) =>
      provider === "openai" && id === "gpt-test" ? callable : null,
    );
    const { resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    await expect(
      resolveProtocolProxyModel({ requested: "openai/gpt-test" }),
    ).resolves.toMatchObject({ id: "openai/gpt-test", apiKey: "provider-secret" });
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
