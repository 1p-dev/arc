import type { SsrFPolicy } from "../infra/net/ssrf.js";
import type { EmbeddingProvider, EmbeddingProviderOptions } from "./provider.js";
import { type EmbeddingConnection, remoteEmbeddingBearerClient } from "./remote-client.js";
import { fetchRemoteEmbeddingVectors } from "./remote-fetch.js";

export type RemoteEmbeddingClient = {
  baseUrl: string;
  headers: Record<string, string>;
  ssrfPolicy?: SsrFPolicy;
  fetchFn?: typeof fetch;
  /** The model as the catalogue names it: what an index records, and what the operator's switches are asked by. */
  model: string;
  /** The id the request sends, when it is not `model`: a router's own spelling of it (`a1/<model>`). */
  wireModelId?: string;
};

export function createRemoteEmbeddingProvider(params: {
  id: string;
  client: RemoteEmbeddingClient;
  errorPrefix: string;
  maxInputTokens?: number;
}): EmbeddingProvider {
  const { client } = params;
  const url = `${client.baseUrl.replace(/\/$/, "")}/embeddings`;

  const embed = async (input: string[]): Promise<number[][]> => {
    if (input.length === 0) {
      return [];
    }
    return await fetchRemoteEmbeddingVectors({
      url,
      headers: client.headers,
      ssrfPolicy: client.ssrfPolicy,
      ...(client.fetchFn ? { fetchFn: client.fetchFn } : {}),
      body: { model: client.wireModelId ?? client.model, input },
      errorPrefix: params.errorPrefix,
    });
  };

  return {
    id: params.id,
    model: client.model,
    ...(typeof params.maxInputTokens === "number" ? { maxInputTokens: params.maxInputTokens } : {}),
    embedQuery: async (text) => {
      const [vec] = await embed([text]);
      return vec ?? [];
    },
    embedBatch: embed,
  };
}

/** The OpenAI-shaped client on a connection, with the configured model as `normalizeModel` reads it. */
export function resolveRemoteEmbeddingClient(params: {
  connection: EmbeddingConnection;
  options: EmbeddingProviderOptions;
  normalizeModel: (model: string) => string;
}): RemoteEmbeddingClient {
  const { baseUrl, headers, ssrfPolicy, fetchFn, wireModelId } = remoteEmbeddingBearerClient(params.connection);
  const model = params.normalizeModel(params.options.model);
  return {
    baseUrl,
    headers,
    ssrfPolicy,
    ...(fetchFn ? { fetchFn } : {}),
    model,
    ...(wireModelId ? { wireModelId } : {}),
  };
}
