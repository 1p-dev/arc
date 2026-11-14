import { getKnownProvider } from "../agents/providers/known-providers.js";
import { type ProviderAccessUse, resolveProviderAccess } from "../agents/providers/provider-access.js";
import { curatedProviderIds } from "../catalog/curated-models.js";
import { memoryEmbeddingAdapter, resolveEmbeddingModel } from "./embedding-catalogue.js";
import type { EmbeddingUnavailable } from "./embedding-unavailable.js";
import { createGeminiEmbeddingProvider } from "./embeddings-gemini.js";
import { createMistralEmbeddingProvider } from "./embeddings-mistral.js";
import { createOpenAiEmbeddingProvider } from "./embeddings-openai.js";
import { createPerplexityEmbeddingProvider } from "./embeddings-perplexity.js";
import type { EmbeddingConnection } from "./embeddings-remote-client.js";
import { createRemoteEmbeddingProvider, resolveRemoteEmbeddingClient } from "./embeddings-remote-provider.js";
import { createVoyageEmbeddingProvider } from "./embeddings-voyage.js";
import type { EmbeddingProviderOptions, EmbeddingProviderResult } from "./embeddings.js";

export type RemoteEmbeddingCreated =
  | { ok: true; result: Omit<EmbeddingProviderResult, "requestedProvider"> }
  | { ok: false; unavailable: EmbeddingUnavailable };

/**
 * A remote embedding provider on its provider's connection: the one place
 * memory search asks the provider access seam for a key and an endpoint. `id`
 * is memory's name for the provider (an adapter in embedding-catalogue.ts) or
 * the id of a custom provider connection, which embeds on OpenAI's wire with
 * the configured model, since a custom endpoint has no catalogue rows.
 *
 * `use` is how the provider was chosen for memory search: a key kept out of it
 * is passed over, and a provider the list chose for a new index by itself
 * (`automatic`) never embeds on one.
 */
export async function createRemoteEmbeddingOnConnection(
  id: string,
  options: EmbeddingProviderOptions,
  use: ProviderAccessUse,
): Promise<RemoteEmbeddingCreated> {
  const adapter = memoryEmbeddingAdapter(id);
  const provider = adapter?.provider ?? id.trim().toLowerCase();
  if (!adapter && isBuiltInProvider(provider)) {
    // Only a custom connection embeds without an adapter: a built-in provider
    // with no embedding block (a chat-only provider, or Player One Provider,
    // which holds the platform's own voice key) is never sent memory text.
    return { ok: false, unavailable: { reason: "does-not-embed", provider } };
  }
  const access = await resolveProviderAccess({ ...use, provider, cfg: options.config, agentDir: options.agentDir });
  if (!access.ok) {
    return { ok: false, unavailable: { reason: access.reason, provider } };
  }
  if (!access.baseUrl) {
    // A connection with no endpoint of its own and none in the registry: not
    // one that can be called.
    return { ok: false, unavailable: { reason: "not-connected", provider } };
  }
  const connection: EmbeddingConnection = { apiKey: access.apiKey, baseUrl: access.baseUrl }; // secret-scan-ok: the connection's key, passed through
  switch (adapter?.id) {
    case "openai": {
      const { provider: made, client } = createOpenAiEmbeddingProvider(options, connection);
      return { ok: true, result: { provider: made, openAi: client } };
    }
    case "gemini": {
      const { provider: made, client } = createGeminiEmbeddingProvider(options, connection);
      return { ok: true, result: { provider: made, gemini: client } };
    }
    case "voyage": {
      const { provider: made, client } = createVoyageEmbeddingProvider(options, connection);
      return { ok: true, result: { provider: made, voyage: client } };
    }
    case "mistral": {
      const { provider: made, client } = createMistralEmbeddingProvider(options, connection);
      return { ok: true, result: { provider: made, mistral: client } };
    }
    case "perplexity": {
      const { provider: made, client } = createPerplexityEmbeddingProvider(options, connection);
      return { ok: true, result: { provider: made, perplexity: client } };
    }
    case undefined: {
      const client = resolveRemoteEmbeddingClient({
        connection,
        options,
        normalizeModel: (model) => resolveEmbeddingModel({ provider, model, prefixes: [`${provider}/`] }),
      });
      return {
        ok: true,
        result: {
          provider: createRemoteEmbeddingProvider({
            id: provider,
            client,
            errorPrefix: `${provider} embeddings failed`,
          }),
        },
      };
    }
  }
}

/** A provider the catalogue or the known-providers registry names: built in, so never a custom connection. */
function isBuiltInProvider(provider: string): boolean {
  return getKnownProvider(provider) !== undefined || curatedProviderIds().includes(provider);
}
