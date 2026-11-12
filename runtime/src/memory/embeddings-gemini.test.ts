import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { bundledCatalogue } from "../catalog/catalogue-holder.js";
import { mockPublicPinnedHostname } from "./test-helpers/ssrf.js";

/** The Google connection the provider access seam hands over: a key and the registry's endpoint. */
const GOOGLE_CONNECTION = {
  apiKey: "test-key", // secret-scan-ok: inert fixture
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
};

const createGeminiFetchMock = (embeddingValues = [1, 2, 3]) =>
  vi.fn(async (_input?: unknown, _init?: unknown) => ({
    ok: true,
    status: 200,
    json: async () => ({ embedding: { values: embeddingValues } }),
  }));

const createGeminiBatchFetchMock = (count: number, embeddingValues = [1, 2, 3]) =>
  vi.fn(async (_input?: unknown, _init?: unknown) => ({
    ok: true,
    status: 200,
    json: async () => ({
      embeddings: Array.from({ length: count }, () => ({ values: embeddingValues })),
    }),
  }));

function readFirstFetchRequest(fetchMock: { mock: { calls: unknown[][] } }) {
  const [url, init] = fetchMock.mock.calls[0] ?? [];
  return { url, init: init as RequestInit | undefined };
}

function parseFetchBody(fetchMock: { mock: { calls: unknown[][] } }, callIndex = 0) {
  const init = fetchMock.mock.calls[callIndex]?.[1] as RequestInit | undefined;
  return JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
}

function magnitude(values: number[]) {
  return Math.sqrt(values.reduce((sum, value) => sum + value * value, 0));
}

let buildGeminiEmbeddingRequest: typeof import("./embeddings-gemini.js").buildGeminiEmbeddingRequest;
let buildGeminiTextEmbeddingRequest: typeof import("./embeddings-gemini.js").buildGeminiTextEmbeddingRequest;
let createGeminiEmbeddingProvider: typeof import("./embeddings-gemini.js").createGeminiEmbeddingProvider;
let resolveGeminiOutputDimensionality: typeof import("./embeddings-gemini.js").resolveGeminiOutputDimensionality;

beforeEach(async () => {
  vi.useRealTimers();
  vi.doUnmock("undici");
  vi.resetModules();
  ({
    buildGeminiEmbeddingRequest,
    buildGeminiTextEmbeddingRequest,
    createGeminiEmbeddingProvider,
    resolveGeminiOutputDimensionality,
  } = await import("./embeddings-gemini.js"));
});

afterEach(() => {
  vi.doUnmock("undici");
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

type GeminiFetchMock = ReturnType<typeof createGeminiFetchMock> | ReturnType<typeof createGeminiBatchFetchMock>;

async function createProviderWithFetch(
  fetchMock: GeminiFetchMock,
  options: Partial<Parameters<typeof createGeminiEmbeddingProvider>[0]> & { model: string },
) {
  vi.stubGlobal("fetch", fetchMock);
  mockPublicPinnedHostname();
  const { provider } = createGeminiEmbeddingProvider(
    {
      config: {} as never,
      provider: "gemini",
      fallback: "none",
      ...options,
    },
    GOOGLE_CONNECTION,
  );
  return provider;
}

function expectNormalizedThreeFourVector(embedding: number[]) {
  expect(embedding[0]).toBeCloseTo(0.6, 5);
  expect(embedding[1]).toBeCloseTo(0.8, 5);
  expect(magnitude(embedding)).toBeCloseTo(1, 5);
}

describe("buildGeminiTextEmbeddingRequest", () => {
  it("builds a text embedding request with optional model and dimensions", () => {
    expect(
      buildGeminiTextEmbeddingRequest({
        text: "hello",
        taskType: "RETRIEVAL_DOCUMENT",
        modelPath: "models/fixture-embed",
        outputDimensionality: 1536,
      }),
    ).toEqual({
      model: "models/fixture-embed",
      content: { parts: [{ text: "hello" }] },
      taskType: "RETRIEVAL_DOCUMENT",
      outputDimensionality: 1536,
    });
  });
});

describe("buildGeminiTextEmbeddingRequest without a task type", () => {
  it("leaves the task type out, for a model that takes none", () => {
    expect(buildGeminiTextEmbeddingRequest({ text: "hello", modelPath: "models/fixture-embed" })).toEqual({
      model: "models/fixture-embed",
      content: { parts: [{ text: "hello" }] },
    });
  });
});

describe("buildGeminiEmbeddingRequest", () => {
  it("builds a multimodal request from structured input parts", () => {
    expect(
      buildGeminiEmbeddingRequest({
        input: {
          text: "Image file: diagram.png",
          parts: [
            { type: "text", text: "Image file: diagram.png" },
            { type: "inline-data", mimeType: "image/png", data: "abc123" },
          ],
        },
        taskType: "RETRIEVAL_DOCUMENT",
        modelPath: "models/fixture-embed",
        outputDimensionality: 1536,
      }),
    ).toEqual({
      model: "models/fixture-embed",
      content: {
        parts: [{ text: "Image file: diagram.png" }, { inlineData: { mimeType: "image/png", data: "abc123" } }],
      },
      taskType: "RETRIEVAL_DOCUMENT",
      outputDimensionality: 1536,
    });
  });
});

// ---------- The catalogue's Gemini embedding rows, by what each is ----------

// The text default takes task types; the multimodal row embeds images and
// audio and takes no task type. Both list the output lengths they can be asked
// for. Each fact below is read from the row, never written here.
const geminiDefault = () => realCatalogue.kindDefault("embedding", "google", "embedding");
const geminiMultimodal = () => {
  const row = realCatalogue
    .kindRows("embedding", "google")
    .find((candidate) => candidate.row.input.includes("image") && candidate.row.input.includes("audio"));
  if (!row) {
    throw new Error("the real catalogue has no multimodal Gemini embedding row");
  }
  return row;
};
const supersededGemini = (): [string, string] => {
  const superseded = bundledCatalogue().providers.find((entry) => entry.id === "google")?.kinds?.embedding?.superseded;
  const [entry] = Object.entries(superseded ?? {});
  if (!entry) {
    throw new Error("the real catalogue supersedes no Gemini embedding model");
  }
  return entry;
};

describe("resolveGeminiOutputDimensionality", () => {
  it("asks for no length unless one is configured, so the model's default applies", () => {
    expect(resolveGeminiOutputDimensionality(geminiDefault().id)).toBeUndefined();
    expect(resolveGeminiOutputDimensionality(geminiMultimodal().id)).toBeUndefined();
  });

  it("accepts each length a row lists", () => {
    for (const { id, row } of [geminiDefault(), geminiMultimodal()]) {
      expect(row.dimensionOptions?.length, id).toBeGreaterThan(0);
      for (const length of row.dimensionOptions ?? []) {
        expect(resolveGeminiOutputDimensionality(id, length), `${id} ${length}`).toBe(length);
      }
    }
  });

  it("throws for a length the row does not list, naming the ones it does", () => {
    const { id, row } = geminiMultimodal();
    expect(() => resolveGeminiOutputDimensionality(id, 512)).toThrow(/Invalid outputDimensionality 512/);
    expect(() => resolveGeminiOutputDimensionality(id, 1024)).toThrow(
      `Valid values: ${(row.dimensionOptions ?? []).join(", ")}`,
    );
  });

  it("asks for no length for a model the catalogue does not list", () => {
    expect(resolveGeminiOutputDimensionality("custom-embedding-model", 768)).toBeUndefined();
  });
});

// ---------- Provider: the text default ----------

describe("the Gemini text embedding default", () => {
  it("sends a task type and no length", async () => {
    const fetchMock = createGeminiFetchMock();
    const provider = await createProviderWithFetch(fetchMock, { model: geminiDefault().id });

    await provider.embedQuery("test query");

    const body = parseFetchBody(fetchMock);
    expect(body).not.toHaveProperty("outputDimensionality");
    expect(body.taskType).toBe("RETRIEVAL_QUERY");
    expect(body.content).toEqual({ parts: [{ text: "test query" }] });
  });

  it("sends no length in a batch", async () => {
    const fetchMock = createGeminiBatchFetchMock(2);
    const provider = await createProviderWithFetch(fetchMock, { model: geminiDefault().id });

    await provider.embedBatch(["text1", "text2"]);

    const body = parseFetchBody(fetchMock);
    expect(body).not.toHaveProperty("outputDimensionality");
  });

  it("sends a configured length the row lists", async () => {
    const fetchMock = createGeminiFetchMock();
    const [length] = geminiDefault().row.dimensionOptions ?? [];
    const provider = await createProviderWithFetch(fetchMock, {
      model: geminiDefault().id,
      outputDimensionality: length,
    });

    await provider.embedQuery("test");

    expect(parseFetchBody(fetchMock).outputDimensionality).toBe(length);
  });

  it("sends a task type override", async () => {
    const fetchMock = createGeminiFetchMock();
    const provider = await createProviderWithFetch(fetchMock, {
      model: geminiDefault().id,
      taskType: "SEMANTIC_SIMILARITY",
    });

    await provider.embedQuery("test");

    expect(parseFetchBody(fetchMock).taskType).toBe("SEMANTIC_SIMILARITY");
  });
});

// ---------- Provider: the multimodal row ----------

describe("the Gemini multimodal embedding model", () => {
  it("sends no task type, and no length unless one is configured", async () => {
    const fetchMock = createGeminiFetchMock();
    const provider = await createProviderWithFetch(fetchMock, {
      model: geminiMultimodal().id,
      taskType: "SEMANTIC_SIMILARITY",
    });

    await provider.embedQuery("test query");

    const body = parseFetchBody(fetchMock);
    expect(body).not.toHaveProperty("taskType");
    expect(body).not.toHaveProperty("outputDimensionality");
    expect(body.content).toEqual({ parts: [{ text: "test query" }] });
  });

  it("normalizes embedQuery response vectors", async () => {
    const fetchMock = createGeminiFetchMock([3, 4]);
    const provider = await createProviderWithFetch(fetchMock, { model: geminiMultimodal().id });

    const embedding = await provider.embedQuery("test query");

    expectNormalizedThreeFourVector(embedding);
  });

  it("builds batch requests with its model and no task type", async () => {
    const fetchMock = createGeminiBatchFetchMock(2);
    const { id } = geminiMultimodal();
    const provider = await createProviderWithFetch(fetchMock, { model: id });

    await provider.embedBatch(["text1", "text2"]);

    expect(parseFetchBody(fetchMock).requests).toEqual([
      { model: `models/${id}`, content: { parts: [{ text: "text1" }] } },
      { model: `models/${id}`, content: { parts: [{ text: "text2" }] } },
    ]);
  });

  it("normalizes embedBatch response vectors", async () => {
    const fetchMock = createGeminiBatchFetchMock(2, [3, 4]);
    const provider = await createProviderWithFetch(fetchMock, { model: geminiMultimodal().id });

    const embeddings = await provider.embedBatch(["text1", "text2"]);

    expect(embeddings).toHaveLength(2);
    for (const embedding of embeddings) {
      expectNormalizedThreeFourVector(embedding);
    }
  });

  it("respects a configured outputDimensionality", async () => {
    const fetchMock = createGeminiFetchMock();
    const [length] = geminiMultimodal().row.dimensionOptions ?? [];
    const provider = await createProviderWithFetch(fetchMock, {
      model: geminiMultimodal().id,
      outputDimensionality: length,
    });

    await provider.embedQuery("test");

    expect(parseFetchBody(fetchMock).outputDimensionality).toBe(length);
  });

  it("sanitizes and normalizes embedQuery responses", async () => {
    const fetchMock = createGeminiFetchMock([3, 4, Number.NaN]);
    const provider = await createProviderWithFetch(fetchMock, { model: geminiMultimodal().id });

    await expect(provider.embedQuery("test")).resolves.toEqual([0.6, 0.8, 0]);
  });

  it("uses a configured outputDimensionality for each embedBatch request", async () => {
    const fetchMock = createGeminiBatchFetchMock(2);
    const [length] = geminiMultimodal().row.dimensionOptions ?? [];
    const provider = await createProviderWithFetch(fetchMock, {
      model: geminiMultimodal().id,
      outputDimensionality: length,
    });

    await provider.embedBatch(["text1", "text2"]);

    expect(parseFetchBody(fetchMock).requests).toEqual([
      expect.objectContaining({ outputDimensionality: length }),
      expect.objectContaining({ outputDimensionality: length }),
    ]);
  });

  it("sanitizes and normalizes structured batch responses", async () => {
    const fetchMock = createGeminiBatchFetchMock(1, [0, Number.POSITIVE_INFINITY, 5]);
    const provider = await createProviderWithFetch(fetchMock, { model: geminiMultimodal().id });

    await expect(
      provider.embedBatchInputs?.([
        {
          text: "Image file: diagram.png",
          parts: [
            { type: "text", text: "Image file: diagram.png" },
            { type: "inline-data", mimeType: "image/png", data: "img" },
          ],
        },
      ]),
    ).resolves.toEqual([[0, 0, 1]]);
  });

  it("supports multimodal embedBatchInputs requests", async () => {
    const fetchMock = createGeminiBatchFetchMock(2);
    const { id } = geminiMultimodal();
    const provider = await createProviderWithFetch(fetchMock, { model: id });

    expect(provider.embedBatchInputs).toBeDefined();
    await provider.embedBatchInputs?.([
      {
        text: "Image file: diagram.png",
        parts: [
          { type: "text", text: "Image file: diagram.png" },
          { type: "inline-data", mimeType: "image/png", data: "img" },
        ],
      },
      {
        text: "Audio file: note.wav",
        parts: [
          { type: "text", text: "Audio file: note.wav" },
          { type: "inline-data", mimeType: "audio/wav", data: "aud" },
        ],
      },
    ]);

    expect(parseFetchBody(fetchMock).requests).toEqual([
      {
        model: `models/${id}`,
        content: {
          parts: [{ text: "Image file: diagram.png" }, { inlineData: { mimeType: "image/png", data: "img" } }],
        },
      },
      {
        model: `models/${id}`,
        content: {
          parts: [{ text: "Audio file: note.wav" }, { inlineData: { mimeType: "audio/wav", data: "aud" } }],
        },
      },
    ]);
  });

  it("throws for an outputDimensionality the row does not list", () => {
    expect(() =>
      createGeminiEmbeddingProvider(
        {
          config: {} as never,
          provider: "gemini",
          model: geminiMultimodal().id,
          fallback: "none",
          outputDimensionality: 512,
        },
        GOOGLE_CONNECTION,
      ),
    ).toThrow(/Invalid outputDimensionality 512/);
  });

  it("sanitizes non-finite values before normalization", async () => {
    const fetchMock = createGeminiFetchMock([1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]);
    const provider = await createProviderWithFetch(fetchMock, { model: geminiMultimodal().id });

    const embedding = await provider.embedQuery("test");

    expect(embedding).toEqual([1, 0, 0, 0]);
  });

  it("sends the connection's one key as x-goog-api-key, on every request of a batch too", async () => {
    const fetchMock = createGeminiBatchFetchMock(2);
    const provider = await createProviderWithFetch(fetchMock, { model: geminiMultimodal().id });

    await provider.embedBatch(["a", "b"]);

    const { init } = readFirstFetchRequest(fetchMock);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(headers["x-goog-api-key"]).toBe(GOOGLE_CONNECTION.apiKey);
    expect(headers["Content-Type"]).toBe("application/json");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses its own endpoint URL", async () => {
    const fetchMock = createGeminiFetchMock();
    const { id } = geminiMultimodal();
    const provider = await createProviderWithFetch(fetchMock, { model: id });

    await provider.embedQuery("test");

    const { url } = readFirstFetchRequest(fetchMock);
    expect(url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${id}:embedContent`);
  });
});

// ---------- Model normalization ----------

describe("gemini model normalization", () => {
  it.each([["models/"], ["gemini/"], ["google/"]])("strips a %s prefix", async (prefix) => {
    const fetchMock = createGeminiFetchMock();
    const { id } = geminiMultimodal();
    const provider = await createProviderWithFetch(fetchMock, { model: `${prefix}${id}` });

    await provider.embedQuery("test");

    expect(readFirstFetchRequest(fetchMock).url).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/${id}:embedContent`,
    );
  });

  it("sends a superseded model as the row that replaced it", async () => {
    const fetchMock = createGeminiFetchMock();
    const [dropped, successor] = supersededGemini();
    const provider = await createProviderWithFetch(fetchMock, { model: dropped });

    await provider.embedQuery("test");

    expect(provider.model).toBe(successor);
    expect(readFirstFetchRequest(fetchMock).url).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/${successor}:embedContent`,
    );
  });

  it("defaults to the catalogue's Gemini embedding default when model is empty", async () => {
    const fetchMock = createGeminiFetchMock();
    vi.stubGlobal("fetch", fetchMock);

    const { provider, client } = createGeminiEmbeddingProvider(
      { config: {} as never, provider: "gemini", model: "", fallback: "none" },
      GOOGLE_CONNECTION,
    );

    expect(client.model).toBe(geminiDefault().id);
    expect(provider.model).toBe(geminiDefault().id);
  });

  it("returns empty array for blank query text", async () => {
    const { provider } = createGeminiEmbeddingProvider(
      { config: {} as never, provider: "gemini", model: geminiMultimodal().id, fallback: "none" },
      GOOGLE_CONNECTION,
    );

    const result = await provider.embedQuery("   ");
    expect(result).toEqual([]);
  });

  it("returns empty array for empty batch", async () => {
    const { provider } = createGeminiEmbeddingProvider(
      { config: {} as never, provider: "gemini", model: geminiMultimodal().id, fallback: "none" },
      GOOGLE_CONNECTION,
    );

    const result = await provider.embedBatch([]);
    expect(result).toEqual([]);
  });
});
