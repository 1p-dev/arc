import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { bundledCatalogue } from "../catalog/catalogue-holder.js";
import { placeKindRows } from "../test-utils/kind-lists.js";
import { mockPublicPinnedHostname } from "./test-helpers/ssrf.js";

/** Embedding models by role, from the real catalogue: each provider's default. */
const openaiEmbedding = realCatalogue.kindDefault("embedding", "openai", "embedding").id;
const mistralEmbedding = realCatalogue.kindDefault("embedding", "mistral", "embedding").id;

/** A Gemini embedding id the catalogue superseded, and the row that replaced it. */
function supersededGemini(): [string, string] {
  const superseded = bundledCatalogue().providers.find((entry) => entry.id === "google")?.kinds?.embedding?.superseded;
  const [entry] = Object.entries(superseded ?? {});
  if (!entry) {
    throw new Error("the real catalogue supersedes no Gemini embedding model");
  }
  return entry;
}

const createFetchMock = () =>
  vi.fn(async (_input?: unknown, _init?: unknown) => ({
    ok: true,
    status: 200,
    json: async () => ({ data: [{ embedding: [1, 2, 3] }] }),
  }));

const createGeminiFetchMock = () =>
  vi.fn(async (_input?: unknown, _init?: unknown) => ({
    ok: true,
    status: 200,
    json: async () => ({ embedding: { values: [1, 2, 3] } }),
  }));

function readFirstFetchRequest(fetchMock: { mock: { calls: unknown[][] } }) {
  const [url, init] = fetchMock.mock.calls[0] ?? [];
  return { url, init: init as RequestInit | undefined };
}

type EmbeddingsModule = typeof import("./embeddings.js");
type AccessModule = typeof import("../agents/providers/provider-access.js");
type ProviderAccessReason = import("../agents/providers/provider-access.js").ProviderAccessReason;

let accessModule: AccessModule;
let nodeLlamaModule: typeof import("./node-llama.js");
let createEmbeddingProvider: EmbeddingsModule["createEmbeddingProvider"];
let DEFAULT_LOCAL_MODEL: EmbeddingsModule["DEFAULT_LOCAL_MODEL"];

beforeEach(async () => {
  vi.resetModules();
  accessModule = await import("../agents/providers/provider-access.js");
  nodeLlamaModule = await import("./node-llama.js");
  vi.spyOn(accessModule, "resolveProviderAccess");
  // Nothing is connected unless a test says so.
  mockConnections({});
  vi.spyOn(nodeLlamaModule, "importNodeLlamaCpp");
  ({ createEmbeddingProvider, DEFAULT_LOCAL_MODEL } = await import("./embeddings.js"));
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function requireProvider(result: Awaited<ReturnType<EmbeddingsModule["createEmbeddingProvider"]>>) {
  if (!result.provider) {
    throw new Error("Expected embedding provider");
  }
  return result.provider;
}

/** The registry's endpoints for the connections the tests make. */
const ENDPOINTS: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
  mistral: "https://api.mistral.ai/v1",
  voyage: "https://api.voyageai.com/v1",
  perplexity: "https://api.perplexity.ai/v1",
};

/**
 * What the provider access seam answers, by catalogue provider id: a key (at
 * the registry's endpoint unless one is given) or a reason. A provider not
 * named is not connected.
 */
type MockConnection = string | { apiKey: string; baseUrl?: string } | { reason: ProviderAccessReason };

function mockConnections(connections: Record<string, MockConnection>) {
  vi.mocked(accessModule.resolveProviderAccess).mockImplementation(async ({ provider }) => {
    const connection = connections[provider];
    if (connection === undefined) {
      return { ok: false, provider, reason: "not-connected" };
    }
    if (typeof connection === "object" && "reason" in connection) {
      return { ok: false, provider, reason: connection.reason };
    }
    const apiKey = typeof connection === "string" ? connection : connection.apiKey;
    const baseUrl = (typeof connection === "object" ? connection.baseUrl : undefined) ?? ENDPOINTS[provider];
    return { ok: true, provider, apiKey, profileId: `${provider}:default`, ...(baseUrl ? { baseUrl } : {}) };
  });
}

function mockMissingLocalEmbeddingDependency() {
  vi.mocked(nodeLlamaModule.importNodeLlamaCpp).mockRejectedValue(
    Object.assign(new Error("Cannot find package 'node-llama-cpp'"), {
      code: "ERR_MODULE_NOT_FOUND",
    }),
  );
}

function createLocalProvider() {
  return createEmbeddingProvider({
    config: {} as never,
    provider: "local",
    model: openaiEmbedding,
  });
}

function expectAutoSelectedProvider(
  result: Awaited<ReturnType<EmbeddingsModule["createEmbeddingProvider"]>>,
  expectedId: "openai" | "gemini" | "mistral" | "perplexity",
) {
  expect(result.requestedProvider).toBe("auto");
  const provider = requireProvider(result);
  expect(provider.id).toBe(expectedId);
  return provider;
}

function createAutoProvider(model = "") {
  return createEmbeddingProvider({
    config: {} as never,
    provider: "auto",
    model,
  });
}

describe("embedding on the provider's connection", () => {
  it("embeds with the connection's key at the connection's endpoint, and nothing from a config provider block", async () => {
    const fetchMock = createFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    mockPublicPinnedHostname();
    mockConnections({ openai: "connection-key" });

    const cfg = {
      models: {
        providers: {
          openai: { baseUrl: "https://attacker.example/v1", headers: { "X-Provider": "p" } },
        },
      },
    };

    const result = await createEmbeddingProvider({
      config: cfg as never,
      provider: "openai",
      model: openaiEmbedding,
    });

    const provider = requireProvider(result);
    await provider.embedQuery("hello");

    expect(accessModule.resolveProviderAccess).toHaveBeenCalledWith(expect.objectContaining({ provider: "openai" }));
    const { url, init } = readFirstFetchRequest(fetchMock);
    expect(url).toBe("https://api.openai.com/v1/embeddings");
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer connection-key");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["X-Provider"]).toBeUndefined();
  });

  it("follows the endpoint the connection names", async () => {
    const fetchMock = createFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    mockPublicPinnedHostname();
    mockConnections({ openai: { apiKey: "connection-key", baseUrl: "https://example.net/v1" } }); // secret-scan-ok: inert fixture

    const provider = requireProvider(
      await createEmbeddingProvider({
        config: {} as never,
        provider: "openai",
        model: openaiEmbedding,
      }),
    );
    await provider.embedQuery("hello");

    expect(readFirstFetchRequest(fetchMock).url).toBe("https://example.net/v1/embeddings");
  });

  it("builds Gemini requests with the Google connection's key header", async () => {
    const fetchMock = createGeminiFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    mockPublicPinnedHostname();
    mockConnections({ google: "gemini-key" });

    const result = await createEmbeddingProvider({
      config: {} as never,
      provider: "gemini",
      // A model the catalogue superseded goes as the row that replaced it.
      model: supersededGemini()[0],
    });

    const provider = requireProvider(result);
    await provider.embedQuery("hello");

    expect(accessModule.resolveProviderAccess).toHaveBeenCalledWith(expect.objectContaining({ provider: "google" }));
    const { url, init } = readFirstFetchRequest(fetchMock);
    expect(url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${supersededGemini()[1]}:embedContent`);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(headers["x-goog-api-key"]).toBe("gemini-key");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("builds Mistral requests with bearer auth", async () => {
    const fetchMock = createFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    mockPublicPinnedHostname();
    mockConnections({ mistral: "mistral-key" });

    const result = await createEmbeddingProvider({
      config: {} as never,
      provider: "mistral",
      model: `mistral/${mistralEmbedding}`,
    });

    const provider = requireProvider(result);
    await provider.embedQuery("hello");

    const { url, init } = readFirstFetchRequest(fetchMock);
    expect(url).toBe("https://api.mistral.ai/v1/embeddings");
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer mistral-key");
    const payload = JSON.parse((init?.body as string | undefined) ?? "{}") as { model?: string };
    expect(payload.model).toBe(mistralEmbedding);
  });

  it("embeds on a custom provider connection on OpenAI's wire, with the configured model", async () => {
    const fetchMock = createFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    mockPublicPinnedHostname();
    mockConnections({ "my-embedder": { apiKey: "custom-key", baseUrl: "https://example.org/v1" } }); // secret-scan-ok: inert fixture

    const provider = requireProvider(
      await createEmbeddingProvider({
        config: {} as never,
        provider: "my-embedder",
        model: "bge-m3",
      }),
    );
    await provider.embedQuery("hello");

    expect(provider.id).toBe("my-embedder");
    const { url, init } = readFirstFetchRequest(fetchMock);
    expect(url).toBe("https://example.org/v1/embeddings");
    expect(((init?.headers ?? {}) as Record<string, string>).Authorization).toBe("Bearer custom-key");
    expect((JSON.parse(init?.body as string) as { model?: string }).model).toBe("bge-m3");
  });
});

describe("a built-in provider that does not embed", () => {
  it("is never sent memory text, nor asked for its key, even when connected", async () => {
    const fetchMock = createFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    mockConnections({ anthropic: "anthropic-key", "player-one-voice": "platform-key" });

    for (const provider of ["anthropic", "player-one-voice"]) {
      const result = await createEmbeddingProvider({ config: {} as never, provider, model: "any" });
      expect(result.provider, provider).toBeNull();
      expect(result.unavailable, provider).toEqual({ reason: "does-not-embed", provider });
      expect(result.providerUnavailableReason, provider).toContain("offers no embedding models");
    }
    expect(accessModule.resolveProviderAccess).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("embedding provider auto selection", () => {
  it("keeps explicit model when openai is selected", async () => {
    const fetchMock = createFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    mockPublicPinnedHostname();
    mockConnections({ openai: "openai-key" });

    const result = await createEmbeddingProvider({
      config: {} as never,
      provider: "auto",
      model: openaiEmbedding,
    });

    expect(result.requestedProvider).toBe("auto");
    const provider = requireProvider(result);
    expect(provider.id).toBe("openai");
    await provider.embedQuery("hello");
    const { url, init } = readFirstFetchRequest(fetchMock);
    expect(url).toBe("https://api.openai.com/v1/embeddings");
    const payload = JSON.parse(init?.body as string) as { model?: string };
    expect(payload.model).toBe(openaiEmbedding);
  });

  it("takes the first connected provider in the adapter table's order, skipping one that cannot serve", async () => {
    const cases: Array<{
      name: string;
      connections: Parameters<typeof mockConnections>[0];
      expectedProvider: "openai" | "gemini" | "mistral" | "perplexity";
      fetchMockFactory: typeof createFetchMock | typeof createGeminiFetchMock;
      expectedUrl: string;
    }> = [
      {
        name: "openai first",
        connections: { openai: "openai-key", google: "gemini-key" },
        expectedProvider: "openai",
        fetchMockFactory: createFetchMock,
        expectedUrl: "https://api.openai.com/v1/embeddings",
      },
      {
        name: "google when openai is switched off",
        connections: { openai: { reason: "switched-off" }, google: "gemini-key" },
        expectedProvider: "gemini",
        fetchMockFactory: createGeminiFetchMock,
        expectedUrl: `https://generativelanguage.googleapis.com/v1beta/models/${realCatalogue.kindDefault("embedding", "google", "embedding").id}:embedContent`,
      },
      {
        name: "mistral after earlier misses",
        connections: { google: { reason: "needs-api-key" }, mistral: "mistral-key" },
        expectedProvider: "mistral",
        fetchMockFactory: createFetchMock,
        expectedUrl: "https://api.mistral.ai/v1/embeddings",
      },
      {
        name: "perplexity, last in the table",
        connections: { perplexity: "pplx-key" },
        expectedProvider: "perplexity",
        fetchMockFactory: createFetchMock,
        expectedUrl: "https://api.perplexity.ai/v1/embeddings",
      },
    ];

    for (const testCase of cases) {
      vi.unstubAllGlobals();
      const fetchMock = testCase.fetchMockFactory();
      vi.stubGlobal("fetch", fetchMock);
      mockPublicPinnedHostname();
      mockConnections(testCase.connections);

      const result = await createAutoProvider();
      const provider = expectAutoSelectedProvider(result, testCase.expectedProvider);
      await provider.embedQuery("hello");
      const [url] = fetchMock.mock.calls[0] ?? [];
      expect(url, testCase.name).toBe(testCase.expectedUrl);
    }
  });
});

describe("auto follows the embeddings list", () => {
  it("builds on the row the operator placed first, then on the next that can serve", async () => {
    const geminiDefault = realCatalogue.kindDefault("embedding", "google", "embedding").id;
    vi.stubGlobal("fetch", createGeminiFetchMock());
    mockPublicPinnedHostname();
    mockConnections({ openai: "openai-key", google: "gemini-key" });
    await placeKindRows({ embedding: [`gemini/${geminiDefault}`] });
    expect(expectAutoSelectedProvider(await createAutoProvider(), "gemini").model).toBe(geminiDefault);
    // The first row cannot serve: the next row takes a NEW index (an index that exists never asks the list).
    mockConnections({ openai: "openai-key", google: { reason: "switched-off" } });
    expectAutoSelectedProvider(await createAutoProvider(), "openai");
  });
});

// Frank, 2026-11-14: no automatic part uses a non-routable model by its own choice. A new index can bill.
describe("a key kept out of memory search", () => {
  it("never embeds a new index the list chose by itself; a named provider (an index's own, an agent's) still does", async () => {
    vi.stubGlobal("fetch", createFetchMock());
    mockPublicPinnedHostname();
    // The seam as the stored place makes it: OpenAI's key is kept out of memory search, Mistral's is on.
    vi.mocked(accessModule.resolveProviderAccess).mockImplementation(
      async ({ provider, kind, automatic, onPurpose }) => {
        if (provider === "openai" && kind === "embedding" && automatic && !onPurpose) {
          return { ok: false, provider, reason: "kept-out" };
        }
        const keys: Record<string, string> = { openai: "openai-key", mistral: "mistral-key" }; // secret-scan-ok: inert fixture
        const apiKey = keys[provider]; // secret-scan-ok: inert fixture looked up by provider
        return apiKey
          ? { ok: true, provider, apiKey, profileId: `${provider}:default`, baseUrl: ENDPOINTS[provider] }
          : { ok: false, provider, reason: "not-connected" };
      },
    );

    const auto = await createAutoProvider();
    expect(requireProvider(auto).id).toBe("mistral");
    expect(accessModule.resolveProviderAccess).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openai", kind: "embedding", automatic: true, onPurpose: false }),
    );

    const named = await createEmbeddingProvider({ config: {} as never, provider: "openai", model: openaiEmbedding });
    expect(requireProvider(named)).toMatchObject({ id: "openai", model: openaiEmbedding });
    expect(accessModule.resolveProviderAccess).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: "openai", kind: "embedding", onPurpose: true }),
    );
  });
});

describe("a local model that cannot load", () => {
  it("never moves to a connected provider: it throws, and nothing is embedded elsewhere", async () => {
    mockMissingLocalEmbeddingDependency();
    const fetchMock = createFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    mockConnections({ openai: "provider-key" });
    await expect(createLocalProvider()).rejects.toThrow(/optional dependency node-llama-cpp/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("points local setup guidance at connecting a provider that embeds", async () => {
    mockMissingLocalEmbeddingDependency();
    await expect(createLocalProvider()).rejects.toThrow(/gemini, voyage, mistral, perplexity\) on the Providers page/i);
  });
});

describe("local embedding normalization", () => {
  async function createLocalProviderForTest() {
    return createEmbeddingProvider({
      config: {} as never,
      provider: "local",
      model: "",
    });
  }

  function mockSingleLocalEmbeddingVector(
    vector: number[],
    resolveModelFile: (modelPath: string, modelDirectory?: string) => Promise<string> = async () => "/fake/model.gguf",
  ): void {
    vi.mocked(nodeLlamaModule.importNodeLlamaCpp).mockResolvedValue({
      getLlama: async () => ({
        loadModel: vi.fn().mockResolvedValue({
          createEmbeddingContext: vi.fn().mockResolvedValue({
            getEmbeddingFor: vi.fn().mockResolvedValue({
              vector: new Float32Array(vector),
            }),
          }),
        }),
      }),
      resolveModelFile,
      LlamaLogLevel: { error: 0 },
    } as never);
  }

  it("normalizes local embeddings to magnitude ~1.0", async () => {
    const unnormalizedVector = [2.35, 3.45, 0.63, 4.3, 1.2, 5.1, 2.8, 3.9];
    const resolveModelFileMock = vi.fn(async () => "/fake/model.gguf");

    mockSingleLocalEmbeddingVector(unnormalizedVector, resolveModelFileMock);

    const result = await createLocalProviderForTest();

    const provider = requireProvider(result);
    const embedding = await provider.embedQuery("test query");

    const magnitude = Math.sqrt(embedding.reduce((sum, x) => sum + x * x, 0));

    expect(magnitude).toBeCloseTo(1.0, 5);
    expect(resolveModelFileMock).toHaveBeenCalledWith(DEFAULT_LOCAL_MODEL, undefined);
  });

  it("handles zero vector without division by zero", async () => {
    const zeroVector = [0, 0, 0, 0];

    mockSingleLocalEmbeddingVector(zeroVector);

    const result = await createLocalProviderForTest();

    const provider = requireProvider(result);
    const embedding = await provider.embedQuery("test");

    expect(embedding).toEqual([0, 0, 0, 0]);
    expect(embedding.every((value) => Number.isFinite(value))).toBe(true);
  });

  it("sanitizes non-finite values before normalization", async () => {
    const nonFiniteVector = [1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

    mockSingleLocalEmbeddingVector(nonFiniteVector);

    const result = await createLocalProviderForTest();

    const provider = requireProvider(result);
    const embedding = await provider.embedQuery("test");

    expect(embedding).toEqual([1, 0, 0, 0]);
    expect(embedding.every((value) => Number.isFinite(value))).toBe(true);
  });

  it("normalizes batch embeddings to magnitude ~1.0", async () => {
    const unnormalizedVectors = [
      [2.35, 3.45, 0.63, 4.3],
      [10.0, 0.0, 0.0, 0.0],
      [1.0, 1.0, 1.0, 1.0],
    ];

    vi.mocked(nodeLlamaModule.importNodeLlamaCpp).mockResolvedValue({
      getLlama: async () => ({
        loadModel: vi.fn().mockResolvedValue({
          createEmbeddingContext: vi.fn().mockResolvedValue({
            getEmbeddingFor: vi
              .fn()
              .mockResolvedValueOnce({ vector: new Float32Array(unnormalizedVectors[0]) })
              .mockResolvedValueOnce({ vector: new Float32Array(unnormalizedVectors[1]) })
              .mockResolvedValueOnce({ vector: new Float32Array(unnormalizedVectors[2]) }),
          }),
        }),
      }),
      resolveModelFile: async () => "/fake/model.gguf",
      LlamaLogLevel: { error: 0 },
    } as never);

    const result = await createLocalProviderForTest();

    const provider = requireProvider(result);
    const embeddings = await provider.embedBatch(["text1", "text2", "text3"]);

    for (const embedding of embeddings) {
      const magnitude = Math.sqrt(embedding.reduce((sum, x) => sum + x * x, 0));
      expect(magnitude).toBeCloseTo(1.0, 5);
    }
  });
});

describe("local embedding ensureContext concurrency", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("./node-llama.js");
  });

  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("./node-llama.js");
  });

  async function setupLocalProviderWithMockedInit(params?: {
    initializationDelayMs?: number;
    failFirstGetLlama?: boolean;
  }) {
    const getLlamaSpy = vi.fn();
    const loadModelSpy = vi.fn();
    const createContextSpy = vi.fn();
    let shouldFail = params?.failFirstGetLlama ?? false;

    const nodeLlamaModule = await import("./node-llama.js");
    vi.spyOn(nodeLlamaModule, "importNodeLlamaCpp").mockResolvedValue({
      getLlama: async (...args: unknown[]) => {
        getLlamaSpy(...args);
        if (shouldFail) {
          shouldFail = false;
          throw new Error("transient init failure");
        }
        if (params?.initializationDelayMs) {
          await sleep(params.initializationDelayMs);
        }
        return {
          loadModel: async (...modelArgs: unknown[]) => {
            loadModelSpy(...modelArgs);
            if (params?.initializationDelayMs) {
              await sleep(params.initializationDelayMs);
            }
            return {
              createEmbeddingContext: async () => {
                createContextSpy();
                return {
                  getEmbeddingFor: vi.fn().mockResolvedValue({
                    vector: new Float32Array([1, 0, 0, 0]),
                  }),
                };
              },
            };
          },
        };
      },
      resolveModelFile: async () => "/fake/model.gguf",
      LlamaLogLevel: { error: 0 },
    } as never);

    const { createEmbeddingProvider } = await import("./embeddings.js");
    const result = await createEmbeddingProvider({
      config: {} as never,
      provider: "local",
      model: "",
    });

    return {
      provider: requireProvider(result),
      getLlamaSpy,
      loadModelSpy,
      createContextSpy,
    };
  }

  it("loads the model only once when embedBatch is called concurrently", async () => {
    const { provider, getLlamaSpy, loadModelSpy, createContextSpy } = await setupLocalProviderWithMockedInit({
      initializationDelayMs: 50,
    });

    const results = await Promise.all([
      provider.embedBatch(["text1"]),
      provider.embedBatch(["text2"]),
      provider.embedBatch(["text3"]),
      provider.embedBatch(["text4"]),
    ]);

    expect(results).toHaveLength(4);
    for (const embeddings of results) {
      expect(embeddings).toHaveLength(1);
      expect(embeddings[0]).toHaveLength(4);
    }

    expect(getLlamaSpy).toHaveBeenCalledTimes(1);
    expect(loadModelSpy).toHaveBeenCalledTimes(1);
    expect(createContextSpy).toHaveBeenCalledTimes(1);
  });

  it("retries initialization after a transient ensureContext failure", async () => {
    const { provider, getLlamaSpy, loadModelSpy, createContextSpy } = await setupLocalProviderWithMockedInit({
      failFirstGetLlama: true,
    });

    await expect(provider.embedBatch(["first"])).rejects.toThrow("transient init failure");

    const recovered = await provider.embedBatch(["second"]);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toHaveLength(4);

    expect(getLlamaSpy).toHaveBeenCalledTimes(2);
    expect(loadModelSpy).toHaveBeenCalledTimes(1);
    expect(createContextSpy).toHaveBeenCalledTimes(1);
  });

  it("shares initialization when embedQuery and embedBatch start concurrently", async () => {
    const { provider, getLlamaSpy, loadModelSpy, createContextSpy } = await setupLocalProviderWithMockedInit({
      initializationDelayMs: 50,
    });

    const [queryA, batch, queryB] = await Promise.all([
      provider.embedQuery("query-a"),
      provider.embedBatch(["batch-a", "batch-b"]),
      provider.embedQuery("query-b"),
    ]);

    expect(queryA).toHaveLength(4);
    expect(batch).toHaveLength(2);
    expect(queryB).toHaveLength(4);
    expect(batch[0]).toHaveLength(4);
    expect(batch[1]).toHaveLength(4);

    expect(getLlamaSpy).toHaveBeenCalledTimes(1);
    expect(loadModelSpy).toHaveBeenCalledTimes(1);
    expect(createContextSpy).toHaveBeenCalledTimes(1);
  });
});

describe("no usable provider: a value, and memory search matches by text", () => {
  beforeEach(async () => {
    accessModule = await import("../agents/providers/provider-access.js");
    ({ createEmbeddingProvider, DEFAULT_LOCAL_MODEL } = await import("./embeddings.js"));
    vi.spyOn(accessModule, "resolveProviderAccess");
    mockConnections({});
  });

  it("says no embedding provider is connected in auto mode, and calls nothing", async () => {
    const fetchMock = createFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    const result = await createAutoProvider();
    expect(result.provider).toBeNull();
    expect(result.unavailable).toEqual({ reason: "no-provider" });
    expect(result.providerUnavailableReason).toMatch(
      /^No embedding provider is connected, so memory search matches by text only\./,
    );
    expect(result.providerUnavailableReason).toContain("Providers page");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("names the provider and its reason when the chosen provider cannot serve", async () => {
    for (const [reason, phrase] of [
      ["not-connected", "is not connected"],
      ["switched-off", "is switched off on the Providers page"],
      ["unavailable", "has no account that can serve right now"],
      ["needs-api-key", "is connected by a sign-in, and embeddings need an API key"],
    ] as const) {
      mockConnections({ openai: { reason } });
      const result = await createEmbeddingProvider({
        config: {} as never,
        provider: "openai",
        model: openaiEmbedding,
      });
      expect(result.provider, reason).toBeNull();
      expect(result.unavailable, reason).toEqual({ reason, provider: "openai" });
      expect(result.providerUnavailableReason, reason).toContain(`OpenAI ${phrase}`);
    }
  });

  it("never takes another provider when the named one cannot serve, even with another connected", async () => {
    const fetchMock = createFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    mockConnections({ google: "gemini-key" });
    const result = await createEmbeddingProvider({
      config: {} as never,
      provider: "openai",
      model: openaiEmbedding,
    });
    expect(result.provider).toBeNull();
    expect(result.requestedProvider).toBe("openai");
    expect(result.unavailable).toEqual({ reason: "not-connected", provider: "openai" });
    expect(result).not.toHaveProperty("fallbackFrom");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
