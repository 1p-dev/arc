import type { SsrFPolicy } from "../infra/net/ssrf.js";
import { resolveEmbeddingModel } from "./embedding-catalogue.js";
import { resolveRemoteEmbeddingBearerClient } from "./embeddings-remote-client.js";
import type { EmbeddingProvider, EmbeddingProviderOptions } from "./embeddings.js";
import { postJson } from "./post-json.js";

export type PerplexityEmbeddingClient = {
  baseUrl: string;
  headers: Record<string, string>;
  ssrfPolicy?: SsrFPolicy;
  model: string;
};

const DEFAULT_PERPLEXITY_BASE_URL = "https://api.perplexity.ai/v1";
const PERPLEXITY_API_HOST = "api.perplexity.ai";

/** The configured model (as the catalogue's current id), else the catalogue's Perplexity embedding default. */
export function normalizePerplexityModel(model: string): string {
  return resolveEmbeddingModel({ provider: "perplexity", model, prefixes: ["perplexity/"] });
}

/**
 * One vector from Perplexity's direct route: a base64 string of signed int8
 * bytes, one per dimension, each read as a value in [-1, 1) by dividing by 128.
 * This is the same vector an OpenRouter route returns as floats (cosine 1.0
 * on 24 texts), so an index built on one route can be queried on the other.
 * A float array (a base URL that is not Perplexity's) passes through as it is.
 */
export function decodePerplexityEmbedding(embedding: unknown): number[] {
  if (Array.isArray(embedding)) {
    return embedding as number[];
  }
  if (typeof embedding !== "string") {
    return [];
  }
  const bytes = new Int8Array(Buffer.from(embedding, "base64"));
  const vector = new Array<number>(bytes.length);
  for (let index = 0; index < bytes.length; index += 1) {
    vector[index] = bytes[index] / 128;
  }
  return vector;
}

/** True when the request goes to Perplexity itself, which answers only int8; another host (OpenRouter) is left to its default. */
function asksPerplexityHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === PERPLEXITY_API_HOST;
  } catch {
    return false;
  }
}

export async function createPerplexityEmbeddingProvider(
  options: EmbeddingProviderOptions,
): Promise<{ provider: EmbeddingProvider; client: PerplexityEmbeddingClient }> {
  const client = await resolvePerplexityEmbeddingClient(options);
  const url = `${client.baseUrl.replace(/\/$/, "")}/embeddings`;
  const int8 = asksPerplexityHost(client.baseUrl);

  const embed = async (input: string[]): Promise<number[][]> => {
    if (input.length === 0) {
      return [];
    }
    const body: { model: string; input: string[]; encoding_format?: "base64_int8" } = { model: client.model, input };
    if (int8) {
      body.encoding_format = "base64_int8";
    }
    return await postJson({
      url,
      headers: client.headers,
      ssrfPolicy: client.ssrfPolicy,
      body,
      errorPrefix: "perplexity embeddings failed",
      parse: (payload) => {
        const data = (payload as { data?: Array<{ embedding?: unknown }> }).data ?? [];
        return data.map((entry) => decodePerplexityEmbedding(entry.embedding));
      },
    });
  };

  return {
    provider: {
      id: "perplexity",
      model: client.model,
      embedQuery: async (text) => {
        const [vec] = await embed([text]);
        return vec ?? [];
      },
      embedBatch: embed,
    },
    client,
  };
}

export async function resolvePerplexityEmbeddingClient(
  options: EmbeddingProviderOptions,
): Promise<PerplexityEmbeddingClient> {
  const { baseUrl, headers, ssrfPolicy } = await resolveRemoteEmbeddingBearerClient({
    provider: "perplexity",
    options,
    defaultBaseUrl: DEFAULT_PERPLEXITY_BASE_URL,
  });
  const model = normalizePerplexityModel(options.model);
  return { baseUrl, headers, ssrfPolicy, model };
}
