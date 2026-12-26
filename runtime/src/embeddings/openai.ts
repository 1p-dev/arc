import type { SsrFPolicy } from "../infra/net/ssrf.js";
import { resolveEmbeddingModel } from "./catalogue.js";
import type { EmbeddingProvider, EmbeddingProviderOptions } from "./provider.js";
import type { EmbeddingConnection } from "./remote-client.js";
import { createRemoteEmbeddingProvider, resolveRemoteEmbeddingClient } from "./remote-provider.js";

export type OpenAiEmbeddingClient = {
  baseUrl: string;
  headers: Record<string, string>;
  ssrfPolicy?: SsrFPolicy;
  fetchFn?: typeof fetch;
  model: string;
  /** The id the request sends, when it is not `model`: a router's own spelling of it (`a1/<model>`). */
  wireModelId?: string;
};

/** The configured model (as the catalogue's current id), else the catalogue's OpenAI embedding default. */
export function normalizeOpenAiModel(model: string): string {
  return resolveEmbeddingModel({ provider: "openai", model, prefixes: ["openai/"] });
}

export function createOpenAiEmbeddingProvider(
  options: EmbeddingProviderOptions,
  connection: EmbeddingConnection,
): { provider: EmbeddingProvider; client: OpenAiEmbeddingClient } {
  const client = resolveOpenAiEmbeddingClient(options, connection);

  return {
    provider: createRemoteEmbeddingProvider({
      id: "openai",
      client,
      errorPrefix: "openai embeddings failed",
    }),
    client,
  };
}

export function resolveOpenAiEmbeddingClient(
  options: EmbeddingProviderOptions,
  connection: EmbeddingConnection,
): OpenAiEmbeddingClient {
  return resolveRemoteEmbeddingClient({ connection, options, normalizeModel: normalizeOpenAiModel });
}
