import type { SsrFPolicy } from "../infra/net/ssrf.js";
import { resolveEmbeddingModel } from "./catalogue.js";
import type { EmbeddingProvider, EmbeddingProviderOptions } from "./provider.js";
import { type EmbeddingConnection, remoteEmbeddingBearerClient } from "./remote-client.js";
import { fetchRemoteEmbeddingVectors } from "./remote-fetch.js";

export type VoyageEmbeddingClient = {
  baseUrl: string;
  headers: Record<string, string>;
  ssrfPolicy?: SsrFPolicy;
  fetchFn?: typeof fetch;
  model: string;
  /** The id the request sends, when it is not `model`: a router's own spelling of it (`a1/<model>`). */
  wireModelId?: string;
};

/** The configured model (as the catalogue's current id), else the catalogue's Voyage embedding default. */
export function normalizeVoyageModel(model: string): string {
  return resolveEmbeddingModel({ provider: "voyage", model, prefixes: ["voyage/"] });
}

export function createVoyageEmbeddingProvider(
  options: EmbeddingProviderOptions,
  connection: EmbeddingConnection,
): { provider: EmbeddingProvider; client: VoyageEmbeddingClient } {
  const client = resolveVoyageEmbeddingClient(options, connection);
  const url = `${client.baseUrl.replace(/\/$/, "")}/embeddings`;

  const embed = async (input: string[], input_type?: "query" | "document"): Promise<number[][]> => {
    if (input.length === 0) {
      return [];
    }
    const body: { model: string; input: string[]; input_type?: "query" | "document" } = {
      model: client.wireModelId ?? client.model,
      input,
    };
    if (input_type) {
      body.input_type = input_type;
    }

    return await fetchRemoteEmbeddingVectors({
      url,
      headers: client.headers,
      ssrfPolicy: client.ssrfPolicy,
      ...(client.fetchFn ? { fetchFn: client.fetchFn } : {}),
      body,
      errorPrefix: "voyage embeddings failed",
    });
  };

  return {
    provider: {
      id: "voyage",
      model: client.model,
      embedQuery: async (text) => {
        const [vec] = await embed([text], "query");
        return vec ?? [];
      },
      embedBatch: async (texts) => embed(texts, "document"),
    },
    client,
  };
}

export function resolveVoyageEmbeddingClient(
  options: EmbeddingProviderOptions,
  connection: EmbeddingConnection,
): VoyageEmbeddingClient {
  const { baseUrl, headers, ssrfPolicy, fetchFn, wireModelId } = remoteEmbeddingBearerClient(connection);
  const model = normalizeVoyageModel(options.model);
  return {
    baseUrl,
    headers,
    ssrfPolicy,
    ...(fetchFn ? { fetchFn } : {}),
    model,
    ...(wireModelId ? { wireModelId } : {}),
  };
}
