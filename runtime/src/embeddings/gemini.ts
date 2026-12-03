import { parseGeminiAuth } from "../infra/gemini-auth.js";
import type { SsrFPolicy } from "../infra/net/ssrf.js";
import { embeddingModelRow, resolveEmbeddingModel } from "./catalogue.js";
import { debugEmbeddingsLog } from "./debug.js";
import type { EmbeddingInput } from "./inputs.js";
import type { EmbeddingProvider, EmbeddingProviderOptions } from "./provider.js";
import type { EmbeddingConnection } from "./remote-client.js";
import { buildRemoteBaseUrlPolicy, withRemoteHttpResponse } from "./remote-http.js";
import { sanitizeAndNormalizeEmbedding } from "./vectors.js";

export type GeminiEmbeddingClient = {
  baseUrl: string;
  /** The connection's key as Gemini takes it (`x-goog-api-key`), which the batch requests send too. */
  headers: Record<string, string>;
  ssrfPolicy?: SsrFPolicy;
  fetchFn?: typeof fetch;
  model: string;
  modelPath: string;
  outputDimensionality?: number;
  /** False when the model's catalogue row takes no task type (Gemini Embedding 2 refuses one). */
  sendsTaskType: boolean;
};

export type GeminiTaskType =
  | "RETRIEVAL_QUERY"
  | "RETRIEVAL_DOCUMENT"
  | "SEMANTIC_SIMILARITY"
  | "CLASSIFICATION"
  | "CLUSTERING"
  | "QUESTION_ANSWERING"
  | "FACT_VERIFICATION";

export type GeminiTextPart = { text: string };
export type GeminiInlinePart = {
  inlineData: { mimeType: string; data: string };
};
export type GeminiPart = GeminiTextPart | GeminiInlinePart;
export type GeminiEmbeddingRequest = {
  content: { parts: GeminiPart[] };
  /** Left out for a model that takes no task type. */
  taskType?: GeminiTaskType;
  outputDimensionality?: number;
  model?: string;
};
export type GeminiTextEmbeddingRequest = GeminiEmbeddingRequest;

/** Builds the text-only Gemini embedding request shape used across direct and batch APIs. */
export function buildGeminiTextEmbeddingRequest(params: {
  text: string;
  taskType?: GeminiTaskType;
  outputDimensionality?: number;
  modelPath?: string;
}): GeminiTextEmbeddingRequest {
  return buildGeminiEmbeddingRequest({
    input: { text: params.text },
    taskType: params.taskType,
    outputDimensionality: params.outputDimensionality,
    modelPath: params.modelPath,
  });
}

export function buildGeminiEmbeddingRequest(params: {
  input: EmbeddingInput;
  taskType?: GeminiTaskType;
  outputDimensionality?: number;
  modelPath?: string;
}): GeminiEmbeddingRequest {
  const request: GeminiEmbeddingRequest = {
    content: {
      parts: params.input.parts?.map((part) =>
        part.type === "text"
          ? ({ text: part.text } satisfies GeminiTextPart)
          : ({
              inlineData: { mimeType: part.mimeType, data: part.data },
            } satisfies GeminiInlinePart),
      ) ?? [{ text: params.input.text }],
    },
    ...(params.taskType ? { taskType: params.taskType } : {}),
  };
  if (params.modelPath) {
    request.model = params.modelPath;
  }
  if (params.outputDimensionality != null) {
    request.outputDimensionality = params.outputDimensionality;
  }
  return request;
}

/**
 * The `outputDimensionality` to send: a configured length, checked against the
 * lengths the model's catalogue row lists. Undefined when none is configured
 * (the model's default length applies) or the row lists no options.
 */
export function resolveGeminiOutputDimensionality(model: string, requested?: number): number | undefined {
  const options = embeddingModelRow("gemini", model)?.dimensionOptions;
  if (!options || requested == null) {
    return undefined;
  }
  if (!options.includes(requested)) {
    throw new Error(`Invalid outputDimensionality ${requested} for ${model}. Valid values: ${options.join(", ")}`);
  }
  return requested;
}

/** Whether a task type goes with a request: yes unless the model's catalogue row says it takes none. */
function geminiSendsTaskType(model: string): boolean {
  const row = embeddingModelRow("gemini", model);
  return row ? row.taskTypes === true : true;
}
/** The configured model (without a `models/`, `gemini/` or `google/` prefix, as the catalogue's current id), else the catalogue's Gemini default. */
export function normalizeGeminiModel(model: string): string {
  return resolveEmbeddingModel({
    provider: "gemini",
    model: model.trim().replace(/^models\//, ""),
    prefixes: ["gemini/", "google/"],
  });
}

async function fetchGeminiEmbeddingPayload(params: {
  client: GeminiEmbeddingClient;
  endpoint: string;
  body: unknown;
}): Promise<{
  embedding?: { values?: number[] };
  embeddings?: Array<{ values?: number[] }>;
}> {
  return await withRemoteHttpResponse({
    url: params.endpoint,
    ssrfPolicy: params.client.ssrfPolicy,
    ...(params.client.fetchFn ? { fetchFn: params.client.fetchFn } : {}),
    init: {
      method: "POST",
      headers: { "Content-Type": "application/json", ...params.client.headers },
      body: JSON.stringify(params.body),
    },
    onResponse: async (res) => {
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`gemini embeddings failed: ${res.status} ${text}`);
      }
      return (await res.json()) as {
        embedding?: { values?: number[] };
        embeddings?: Array<{ values?: number[] }>;
      };
    },
  });
}

function normalizeGeminiBaseUrl(raw: string): string {
  const trimmed = raw.replace(/\/+$/, "");
  const openAiIndex = trimmed.indexOf("/openai");
  if (openAiIndex > -1) {
    return trimmed.slice(0, openAiIndex);
  }
  return trimmed;
}

function buildGeminiModelPath(model: string): string {
  return model.startsWith("models/") ? model : `models/${model}`;
}

export function createGeminiEmbeddingProvider(
  options: EmbeddingProviderOptions,
  connection: EmbeddingConnection,
): { provider: EmbeddingProvider; client: GeminiEmbeddingClient } {
  const client = resolveGeminiEmbeddingClient(options, connection);
  const baseUrl = client.baseUrl.replace(/\/$/, "");
  const embedUrl = `${baseUrl}/${client.modelPath}:embedContent`;
  const batchUrl = `${baseUrl}/${client.modelPath}:batchEmbedContents`;
  const outputDimensionality = client.outputDimensionality;
  const taskTypeFor = (fallback: GeminiTaskType) => (client.sendsTaskType ? (options.taskType ?? fallback) : undefined);

  const embedQuery = async (text: string): Promise<number[]> => {
    if (!text.trim()) {
      return [];
    }
    const payload = await fetchGeminiEmbeddingPayload({
      client,
      endpoint: embedUrl,
      body: buildGeminiTextEmbeddingRequest({
        text,
        taskType: taskTypeFor("RETRIEVAL_QUERY"),
        outputDimensionality,
      }),
    });
    return sanitizeAndNormalizeEmbedding(payload.embedding?.values ?? []);
  };

  const embedBatchInputs = async (inputs: EmbeddingInput[]): Promise<number[][]> => {
    if (inputs.length === 0) {
      return [];
    }
    const payload = await fetchGeminiEmbeddingPayload({
      client,
      endpoint: batchUrl,
      body: {
        requests: inputs.map((input) =>
          buildGeminiEmbeddingRequest({
            input,
            modelPath: client.modelPath,
            taskType: taskTypeFor("RETRIEVAL_DOCUMENT"),
            outputDimensionality,
          }),
        ),
      },
    });
    const embeddings = Array.isArray(payload.embeddings) ? payload.embeddings : [];
    return inputs.map((_, index) => sanitizeAndNormalizeEmbedding(embeddings[index]?.values ?? []));
  };

  const embedBatch = async (texts: string[]): Promise<number[][]> => {
    return await embedBatchInputs(
      texts.map((text) => ({
        text,
      })),
    );
  };

  return {
    provider: {
      id: "gemini",
      model: client.model,
      embedQuery,
      embedBatch,
      embedBatchInputs,
    },
    client,
  };
}

/**
 * The Gemini client on the Google connection: its one key, as the connection's
 * chosen account holds it, and its endpoint. No environment key list and no
 * rotation across keys: which account serves is the provider access seam's.
 */
export function resolveGeminiEmbeddingClient(
  options: EmbeddingProviderOptions,
  connection: EmbeddingConnection,
): GeminiEmbeddingClient {
  const rawBaseUrl = connection.baseUrl.trim();
  const baseUrl = normalizeGeminiBaseUrl(rawBaseUrl);
  const ssrfPolicy = buildRemoteBaseUrlPolicy(baseUrl);
  // Only the key's own header: the content type goes with each request, so
  // the client's headers (which the index's provider key reads, auth left
  // out) stay what they were before the key moved to the connection.
  const headers = Object.fromEntries(
    Object.entries(parseGeminiAuth(connection.apiKey).headers).filter(
      ([name]) => name.toLowerCase() !== "content-type",
    ),
  );
  const model = normalizeGeminiModel(options.model);
  const modelPath = buildGeminiModelPath(model);
  const outputDimensionality = resolveGeminiOutputDimensionality(model, options.outputDimensionality);
  debugEmbeddingsLog("embeddings: gemini client", {
    rawBaseUrl,
    baseUrl,
    model,
    modelPath,
    outputDimensionality,
    embedEndpoint: `${baseUrl}/${modelPath}:embedContent`,
    batchEndpoint: `${baseUrl}/${modelPath}:batchEmbedContents`,
  });
  return {
    baseUrl,
    headers,
    ssrfPolicy,
    ...(connection.fetch ? { fetchFn: connection.fetch } : {}),
    model,
    modelPath,
    outputDimensionality,
    sendsTaskType: geminiSendsTaskType(model),
  };
}
