import type { SsrFPolicy } from "../infra/net/ssrf.js";
import { resolveEmbeddingModel } from "./embedding-catalogue.js";
import type { EmbeddingConnection } from "./embeddings-remote-client.js";
import { createRemoteEmbeddingProvider, resolveRemoteEmbeddingClient } from "./embeddings-remote-provider.js";
import type { EmbeddingProvider, EmbeddingProviderOptions } from "./embeddings.js";

export type MistralEmbeddingClient = {
  baseUrl: string;
  headers: Record<string, string>;
  ssrfPolicy?: SsrFPolicy;
  model: string;
};

/** The configured model (as the catalogue's current id), else the catalogue's Mistral embedding default. */
export function normalizeMistralModel(model: string): string {
  return resolveEmbeddingModel({ provider: "mistral", model, prefixes: ["mistral/"] });
}

export function createMistralEmbeddingProvider(
  options: EmbeddingProviderOptions,
  connection: EmbeddingConnection,
): { provider: EmbeddingProvider; client: MistralEmbeddingClient } {
  const client = resolveMistralEmbeddingClient(options, connection);

  return {
    provider: createRemoteEmbeddingProvider({
      id: "mistral",
      client,
      errorPrefix: "mistral embeddings failed",
    }),
    client,
  };
}

export function resolveMistralEmbeddingClient(
  options: EmbeddingProviderOptions,
  connection: EmbeddingConnection,
): MistralEmbeddingClient {
  return resolveRemoteEmbeddingClient({ connection, options, normalizeModel: normalizeMistralModel });
}
