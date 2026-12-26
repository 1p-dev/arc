import type { SsrFPolicy } from "../infra/net/ssrf.js";
import { resolveEmbeddingModel } from "./catalogue.js";
import type { EmbeddingProvider, EmbeddingProviderOptions } from "./provider.js";
import type { EmbeddingConnection } from "./remote-client.js";
import { createRemoteEmbeddingProvider, resolveRemoteEmbeddingClient } from "./remote-provider.js";

export type MistralEmbeddingClient = {
  baseUrl: string;
  headers: Record<string, string>;
  ssrfPolicy?: SsrFPolicy;
  fetchFn?: typeof fetch;
  model: string;
  /** The id the request sends, when it is not `model`: a router's own spelling of it (`a1/<model>`). */
  wireModelId?: string;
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
