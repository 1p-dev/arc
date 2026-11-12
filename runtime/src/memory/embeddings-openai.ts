import type { SsrFPolicy } from "../infra/net/ssrf.js";
import { resolveEmbeddingModel } from "./embedding-catalogue.js";
import type { EmbeddingConnection } from "./embeddings-remote-client.js";
import { createRemoteEmbeddingProvider, resolveRemoteEmbeddingClient } from "./embeddings-remote-provider.js";
import type { EmbeddingProvider, EmbeddingProviderOptions } from "./embeddings.js";

export type OpenAiEmbeddingClient = {
  baseUrl: string;
  headers: Record<string, string>;
  ssrfPolicy?: SsrFPolicy;
  model: string;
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
