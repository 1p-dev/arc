import type { SsrFPolicy } from "../infra/net/ssrf.js";
import { resolveEmbeddingModel } from "./catalogue.js";
import { postJson } from "./post-json.js";
import type { EmbeddingProvider, EmbeddingProviderOptions } from "./provider.js";
import { type EmbeddingConnection, remoteEmbeddingBearerClient } from "./remote-client.js";

export type PerplexityEmbeddingClient = {
  baseUrl: string;
  headers: Record<string, string>;
  ssrfPolicy?: SsrFPolicy;
  fetchFn?: typeof fetch;
  model: string;
  /** The id the request sends, when it is not `model`: a router's own spelling of it (`a1/<model>`). */
  wireModelId?: string;
};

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
  return Array.from(new Int8Array(Buffer.from(embedding, "base64")), (byte) => byte / 128);
}

/** True when the request goes to Perplexity itself, which answers only int8; another host (OpenRouter) is left to its default. */
function asksPerplexityHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === PERPLEXITY_API_HOST;
  } catch {
    return false;
  }
}

export function createPerplexityEmbeddingProvider(
  options: EmbeddingProviderOptions,
  connection: EmbeddingConnection,
): { provider: EmbeddingProvider; client: PerplexityEmbeddingClient } {
  const client = resolvePerplexityEmbeddingClient(options, connection);
  const url = `${client.baseUrl.replace(/\/$/, "")}/embeddings`;
  const int8 = asksPerplexityHost(client.baseUrl);

  const embed = async (input: string[]): Promise<number[][]> => {
    if (input.length === 0) {
      return [];
    }
    const body: { model: string; input: string[]; encoding_format?: "base64_int8" } = {
      model: client.wireModelId ?? client.model,
      input,
    };
    if (int8) {
      body.encoding_format = "base64_int8";
    }
    return await postJson({
      url,
      headers: client.headers,
      ssrfPolicy: client.ssrfPolicy,
      ...(client.fetchFn ? { fetchFn: client.fetchFn } : {}),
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

export function resolvePerplexityEmbeddingClient(
  options: EmbeddingProviderOptions,
  connection: EmbeddingConnection,
): PerplexityEmbeddingClient {
  const { baseUrl, headers, ssrfPolicy, fetchFn, wireModelId } = remoteEmbeddingBearerClient(connection);
  const model = normalizePerplexityModel(options.model);
  return {
    baseUrl,
    headers,
    ssrfPolicy,
    ...(fetchFn ? { fetchFn } : {}),
    model,
    ...(wireModelId ? { wireModelId } : {}),
  };
}
