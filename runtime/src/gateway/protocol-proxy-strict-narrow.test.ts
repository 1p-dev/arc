import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { protocolProxyEndpointById } from "./protocol-proxy-endpoints.js";

const mocks = vi.hoisted(() => ({
  models: [] as Model<Api>[],
  getApiKeyForModel: vi.fn(),
  resolveModelAuthMode: vi.fn(() => "api-key"),
  ensureAuthProfileStore: vi.fn(() => ({ version: 1, profiles: {} })),
  findCalls: 0,
  getAllCalls: 0,
}));

vi.mock("../agents/agent-paths.js", () => ({
  resolvePlayerOneCodingAgentDir: () => "/test/agent",
}));

vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: mocks.ensureAuthProfileStore,
}));

vi.mock("../agents/model-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/model-auth.js")>()),
  getApiKeyForModel: mocks.getApiKeyForModel,
  resolveModelAuthMode: mocks.resolveModelAuthMode,
}));

vi.mock("../agents/pi-model-discovery.js", () => ({
  discoverAuthStorage: () => ({}),
  discoverModels: () => ({
    find: (provider: string, id: string) => {
      mocks.findCalls += 1;
      return mocks.models.find((m) => m.provider === provider && m.id === id) ?? null;
    },
    getAll: () => {
      mocks.getAllCalls += 1;
      return mocks.models;
    },
  }),
}));

vi.mock("../agents/providers/provider-dispatch-prepare.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/providers/provider-dispatch-prepare.js")>()),
  prepareProviderDispatch: vi.fn(async () => undefined),
}));

vi.mock("../agents/account-plan-cost.js", () => ({
  applyAccountPlanCost: (model: Model<Api>) => model,
}));

function makeModel(provider: string, id: string, api: Api): Model<Api> {
  return {
    provider,
    id,
    name: `${provider} ${id}`,
    api,
    baseUrl: `https://api.${provider}.example`,
    reasoning: false,
    input: ["text"],
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  } as Model<Api>;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findCalls = 0;
  mocks.getAllCalls = 0;
  const manyProviders: Model<Api>[] = [
    makeModel("anthropic", "claude-sonnet-4-6", "anthropic-messages"),
    makeModel("anthropic", "claude-opus-4-6", "anthropic-messages"),
  ];
  for (let i = 0; i < 20; i++) {
    manyProviders.push(makeModel(`provider-${i}`, `model-${i}`, "openai-completions"));
  }
  mocks.models = manyProviders;
  mocks.getApiKeyForModel.mockImplementation(async ({ model }: { model: Model<Api> }) => ({
    apiKey: `sk-${model.provider}-secret`, // secret-scan-ok: test fixture
    mode: "api-key",
    profileId: `${model.provider}:default`,
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("strict Anthropic proxy narrows model resolution to the requested model", () => {
  it("authenticates only the matching provider on a qualified request without walking registry.getAll()", async () => {
    const { resolveStrictAnthropicModel } = await import("./protocol-proxy-anthropic-strict.js");
    const target = await resolveStrictAnthropicModel({ requested: "anthropic/claude-sonnet-4-6" });

    expect(target.resolved.id).toBe("anthropic/claude-sonnet-4-6");
    expect(target.rewritten).toBe(true);
    expect(mocks.findCalls).toBe(1);
    expect(mocks.getAllCalls).toBe(0);
    expect(mocks.getApiKeyForModel).toHaveBeenCalledTimes(1);
  });

  it("authenticates only providers serving the bare model id instead of all 21 providers", async () => {
    const { resolveStrictAnthropicModel } = await import("./protocol-proxy-anthropic-strict.js");
    const target = await resolveStrictAnthropicModel({ requested: "claude-sonnet-4-6" });

    expect(target.resolved.id).toBe("anthropic/claude-sonnet-4-6");
    expect(target.rewritten).toBe(false);
    expect(mocks.getApiKeyForModel).toHaveBeenCalledTimes(1);
  });

  it("distinguishes unknown model 404 from no-account 404 without authenticating non-Anthropic providers", async () => {
    const { resolveStrictAnthropicModel } = await import("./protocol-proxy-anthropic-strict.js");
    await expect(resolveStrictAnthropicModel({ requested: "model-0" })).rejects.toMatchObject({
      status: 404,
      message: expect.stringContaining('Requested model "model-0" is unavailable'),
    });
    // Only the stopAtFirst Anthropic existence probe ran — zero non-Anthropic providers touched.
    expect(mocks.getApiKeyForModel).toHaveBeenCalledTimes(1);
    expect(mocks.getApiKeyForModel.mock.calls[0]?.[0]?.model?.provider).toBe("anthropic");
  });

  it("narrows strict /proxy/anthropic/v1/models to anthropic-messages providers only", async () => {
    const { handleProtocolProxyAnthropicModelsRequest } = await import("./protocol-proxy-anthropic.js");
    let body = "";
    const res = {
      statusCode: 200,
      setHeader: vi.fn(),
      end: vi.fn((chunk?: string) => {
        body = String(chunk ?? "");
      }),
    };
    await handleProtocolProxyAnthropicModelsRequest(res as never, {
      endpoint: protocolProxyEndpointById("anthropic"),
    });
    expect(JSON.parse(body).data.map((r: { id: string }) => r.id)).toEqual(["claude-opus-4-6", "claude-sonnet-4-6"]);
    // Only anthropic authenticated, not the 20 OpenAI-wire providers.
    expect(mocks.getApiKeyForModel).toHaveBeenCalledTimes(1);
  });
});
