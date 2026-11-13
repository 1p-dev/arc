import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Context,
  Model,
  StreamOptions,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  complete,
  completeSimple,
  getBuiltInApiProvider,
  getApiProvider,
  getApiProviders,
  registerApiProvider,
  registerBuiltInApiProviders,
  resetApiProviders,
  stream,
  streamSimple,
  unregisterApiProviders,
} from "./pi-api-registry.js";

const BUILTIN_API_ORDER = [
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "azure-openai-responses",
  "google-generative-ai",
  "google-vertex",
  "mistral-conversations",
  "bedrock-converse-stream",
  "pi-messages",
] as const;

function testModel(api: Api, provider = "openai"): Model<Api> {
  return {
    api,
    baseUrl: "https://example.test",
    contextWindow: 16_000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    id: "test-model",
    input: ["text"],
    maxTokens: 1_024,
    name: "Test model",
    provider,
    reasoning: false,
  };
}

const context: Context = { messages: [] };

function testMessage(): AssistantMessage {
  return {
    api: "test-api",
    content: [{ type: "text", text: "ok" }],
    model: "test-model",
    provider: "test-provider",
    role: "assistant",
    stopReason: "stop",
    timestamp: 1,
    usage: {
      cacheRead: 0,
      cacheWrite: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      input: 1,
      output: 1,
      totalTokens: 2,
    },
  };
}

function testStream(message: AssistantMessage): AssistantMessageEventStream {
  return {
    result: async () => message,
  } as AssistantMessageEventStream;
}

describe("Player One Pi API registry", () => {
  beforeEach(() => {
    resetApiProviders();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetApiProviders();
  });

  it("registers the exact ten builtin APIs in compatibility order", () => {
    expect(getApiProviders().map((provider) => provider.api)).toEqual(BUILTIN_API_ORDER);
  });

  it("keeps an existing provider when builtin registration runs again", () => {
    const customStream = testStream(testMessage());
    registerApiProvider(
      {
        api: "openai-responses",
        stream: () => customStream,
        streamSimple: () => customStream,
      },
      "test-override",
    );
    const override = getApiProvider("openai-responses");

    registerBuiltInApiProviders();

    expect(getApiProvider("openai-responses")).toBe(override);
    expect(override?.stream(testModel("openai-responses"), context)).toBe(customStream);
  });

  it("keeps the immutable builtin resolver separate from compatibility overrides", () => {
    const builtin = getBuiltInApiProvider("openai-responses");
    const customStream = testStream(testMessage());
    registerApiProvider(
      {
        api: "openai-responses",
        stream: () => customStream,
        streamSimple: () => customStream,
      },
      "test-override",
    );

    expect(getApiProvider("openai-responses")?.stream).not.toBe(builtin?.stream);
    expect(getBuiltInApiProvider("openai-responses")?.stream).toBe(builtin?.stream);
    expect(getBuiltInApiProvider("test-extra-api")).toBeUndefined();
  });

  it("reset removes overrides and restores builtin order", () => {
    registerApiProvider({
      api: "test-extra-api",
      stream: () => testStream(testMessage()),
      streamSimple: () => testStream(testMessage()),
    });
    registerApiProvider({
      api: "openai-responses",
      stream: () => testStream(testMessage()),
      streamSimple: () => testStream(testMessage()),
    });
    const override = getApiProvider("openai-responses");

    resetApiProviders();

    expect(getApiProvider("test-extra-api")).toBeUndefined();
    expect(getApiProvider("openai-responses")).not.toBe(override);
    expect(getApiProviders().map((provider) => provider.api)).toEqual(BUILTIN_API_ORDER);
  });

  it("removes only providers registered by the requested source", () => {
    const register = (api: Api, sourceId: string) =>
      registerApiProvider(
        {
          api,
          stream: () => testStream(testMessage()),
          streamSimple: () => testStream(testMessage()),
        },
        sourceId,
      );
    register("test-source-a", "source-one");
    register("test-source-b", "source-one");
    register("test-source-c", "source-two");

    unregisterApiProviders("source-one");

    expect(getApiProvider("test-source-a")).toBeUndefined();
    expect(getApiProvider("test-source-b")).toBeUndefined();
    expect(getApiProvider("test-source-c")).toBeDefined();
  });

  it("rejects a model whose API does not match the selected provider", () => {
    registerApiProvider({
      api: "test-api",
      stream: () => testStream(testMessage()),
      streamSimple: () => testStream(testMessage()),
    });

    const provider = getApiProvider("test-api");
    expect(() => provider?.stream(testModel("wrong-api"), context)).toThrow(
      "Mismatched api: wrong-api expected test-api",
    );
    expect(() => provider?.streamSimple(testModel("wrong-api"), context)).toThrow(
      "Mismatched api: wrong-api expected test-api",
    );
  });

  it("never fills a key from the environment: a call carries its connection's key or none", () => {
    const seenOptions: Array<StreamOptions | undefined> = [];
    const response = testStream(testMessage());
    registerApiProvider({
      api: "test-api",
      stream: (_model, _context, options) => {
        seenOptions.push(options);
        return response;
      },
      streamSimple: (_model, _context, options) => {
        seenOptions.push(options);
        return response;
      },
    });
    vi.stubEnv("OPENAI_API_KEY", "ambient-key");
    const model = testModel("test-api");

    stream(model, context, { env: { OPENAI_API_KEY: "override-key" } }); // secret-scan-ok: test fixture
    streamSimple(model, context, { apiKey: "explicit-key", env: { OPENAI_API_KEY: "ignored" } }); // secret-scan-ok: test fixture

    // A key in the environment is never used to call a provider (one-provider-connection, phase 7).
    expect(seenOptions[0]?.apiKey).toBeUndefined();
    expect(seenOptions[1]?.apiKey).toBe("explicit-key");
  });

  it("passes the ambient-auth marker through without injecting a key into stream options", () => {
    const seenOptions: Array<StreamOptions | undefined> = [];
    const env = { AWS_PROFILE: "test" };
    registerApiProvider({
      api: "test-api",
      stream: (_model, _context, options) => {
        seenOptions.push(options);
        return testStream(testMessage());
      },
      streamSimple: () => testStream(testMessage()),
    });

    stream(testModel("test-api", "amazon-bedrock"), context, { env });
    stream(testModel("test-api", "amazon-bedrock"), context, {
      apiKey: "<authenticated>",
      env,
    });

    expect(seenOptions[0]).toEqual({ env });
    expect(seenOptions[0]?.apiKey).toBeUndefined();
    expect(seenOptions[1]?.apiKey).toBe("<authenticated>");
  });

  it("rejects an API without a registered provider", () => {
    expect(() => stream(testModel("missing-api"), context)).toThrow("No API provider registered for api: missing-api");
  });

  it("delegates stream and completion variants to the registered provider", async () => {
    const message = testMessage();
    const regularStream = testStream(message);
    const simpleStream = testStream(message);
    const regular = vi.fn(() => regularStream);
    const simple = vi.fn(() => simpleStream);
    registerApiProvider({ api: "test-api", stream: regular, streamSimple: simple });
    const model = testModel("test-api");

    expect(stream(model, context)).toBe(regularStream);
    await expect(complete(model, context)).resolves.toBe(message);
    expect(streamSimple(model, context)).toBe(simpleStream);
    await expect(completeSimple(model, context)).resolves.toBe(message);
    expect(regular).toHaveBeenCalledTimes(2);
    expect(simple).toHaveBeenCalledTimes(2);
  });
});
