import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FetchMock, withFetchPreconnect } from "../test-utils/fetch-mock.js";
import { mockPublicPinnedHostname } from "./test-helpers/ssrf.js";

vi.mock("../agents/model-auth.js", async () => {
  const { createModelAuthMockModule } = await import("../test-utils/model-auth-mock.js");
  return createModelAuthMockModule();
});

/** Signed int8 bytes as Perplexity sends them: base64, one byte per dimension. */
const int8Base64 = (values: number[]) => Buffer.from(Int8Array.from(values).buffer).toString("base64");

const createFetchMock = (embeddings: unknown[]) => {
  const fetchMock = vi.fn<FetchMock>(
    async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(
        JSON.stringify({ object: "list", data: embeddings.map((embedding, index) => ({ index, embedding })) }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      ),
  );
  return withFetchPreconnect(fetchMock);
};

let authModule: typeof import("../agents/model-auth.js");
let createPerplexityEmbeddingProvider: typeof import("./embeddings-perplexity.js").createPerplexityEmbeddingProvider;
let decodePerplexityEmbedding: typeof import("./embeddings-perplexity.js").decodePerplexityEmbedding;
let normalizePerplexityModel: typeof import("./embeddings-perplexity.js").normalizePerplexityModel;

beforeEach(async () => {
  vi.useRealTimers();
  vi.doUnmock("undici");
  vi.resetModules();
  authModule = await import("../agents/model-auth.js");
  ({ createPerplexityEmbeddingProvider, decodePerplexityEmbedding, normalizePerplexityModel } =
    await import("./embeddings-perplexity.js"));
});

function mockPerplexityApiKey() {
  vi.mocked(authModule.resolveApiKeyForProvider).mockResolvedValue({
    apiKey: "perplexity-test-key", // pragma: allowlist secret secret-scan-ok
    mode: "api-key",
    source: "test",
  });
}

async function createProvider(
  fetchMock: ReturnType<typeof createFetchMock>,
  extra: { remote?: { baseUrl?: string } } = {},
) {
  vi.stubGlobal("fetch", fetchMock);
  mockPublicPinnedHostname();
  mockPerplexityApiKey();
  return createPerplexityEmbeddingProvider({
    config: {} as never,
    provider: "perplexity",
    model: "pplx-embed-v1-4b",
    fallback: "none",
    ...extra,
  });
}

describe("decodePerplexityEmbedding", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads each byte as a signed int8 divided by 128", () => {
    expect(decodePerplexityEmbedding(int8Base64([0, 64, 127, -1, -64, -128]))).toEqual([
      0,
      0.5,
      127 / 128,
      -1 / 128,
      -0.5,
      -1,
    ]);
  });

  it("passes a float array through, and reads anything else as no vector", () => {
    expect(decodePerplexityEmbedding([0.25, -0.5])).toEqual([0.25, -0.5]);
    expect(decodePerplexityEmbedding(undefined)).toEqual([]);
    expect(decodePerplexityEmbedding(12)).toEqual([]);
  });
});

describe("perplexity embedding provider", () => {
  afterEach(() => {
    vi.doUnmock("undici");
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  });

  it("asks Perplexity for base64 int8 and returns the decoded vectors in order", async () => {
    const fetchMock = createFetchMock([int8Base64([64, -64]), int8Base64([-128, 127])]);
    const { provider } = await createProvider(fetchMock);

    const vectors = await provider.embedBatch(["first", "second"]);

    expect(authModule.resolveApiKeyForProvider).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "perplexity" }),
    );
    const [url, init] = fetchMock.mock.calls[0] as [RequestInfo | URL, RequestInit | undefined];
    expect(url).toBe("https://api.perplexity.ai/v1/embeddings");
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer perplexity-test-key");
    expect(JSON.parse(init?.body as string)).toEqual({
      model: "pplx-embed-v1-4b",
      input: ["first", "second"],
      encoding_format: "base64_int8",
    });
    expect(vectors).toEqual([
      [0.5, -0.5],
      [-1, 127 / 128],
    ]);
  });

  it("embeds a query as one text", async () => {
    const fetchMock = createFetchMock([int8Base64([128 - 256, 32])]);
    const { provider } = await createProvider(fetchMock);

    expect(await provider.embedQuery("hello")).toEqual([-1, 0.25]);
    const [, init] = fetchMock.mock.calls[0] as [RequestInfo | URL, RequestInit | undefined];
    expect(JSON.parse(init?.body as string).input).toEqual(["hello"]);
  });

  it("sends nothing for no texts", async () => {
    const fetchMock = createFetchMock([]);
    const { provider } = await createProvider(fetchMock);

    expect(await provider.embedBatch([])).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("leaves the encoding to another host and reads the floats it returns", async () => {
    const fetchMock = createFetchMock([[0.1, 0.2, 0.3]]);
    const { provider } = await createProvider(fetchMock, { remote: { baseUrl: "https://openrouter.ai/api/v1" } });

    expect(await provider.embedQuery("hello")).toEqual([0.1, 0.2, 0.3]);
    const [url, init] = fetchMock.mock.calls[0] as [RequestInfo | URL, RequestInit | undefined];
    expect(url).toBe("https://openrouter.ai/api/v1/embeddings");
    expect(JSON.parse(init?.body as string)).toEqual({ model: "pplx-embed-v1-4b", input: ["hello"] });
  });

  it("names the model it sends: the catalogue default for an empty one, the row for a prefixed one", () => {
    expect(normalizePerplexityModel("")).toBe("pplx-embed-v1-4b");
    expect(normalizePerplexityModel("perplexity/pplx-embed-v1-0.6b")).toBe("pplx-embed-v1-0.6b");
  });
});
