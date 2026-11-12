import {
  type CuratedKindModel,
  curatedDefaultFor,
  curatedKindDispatchId,
  curatedKindModel,
} from "../catalog/curated-models.js";

/**
 * Memory search's embedding models are the model catalogue's: each provider
 * file's `embedding` block, read when asked. This is the one place memory code
 * meets the catalogue: the provider it reads, the default, a model's row (its
 * input kinds, vector length, length options, input token limit and whether it
 * takes a task type) and the id to send.
 */

/**
 * THE ONE LIST of the remote embedding adapters memory search has: memory's
 * own id for each (the value `agents.*.memorySearch.provider` takes), the
 * catalogue provider whose `embedding` block and connection it uses, in the
 * order `provider: "auto"` tries them. An adapter is code for a wire format;
 * which providers embed is the catalogue's, and a test holds the two together
 * (every provider file with an `embedding` block has an adapter here, and
 * every adapter a block). OpenAI, Google, Voyage and Mistral keep the order
 * "auto" always had, so an install that embedded on one keeps it; Perplexity
 * (catalogue revision 204) comes last. Ollama and `local` are not here: they
 * are chosen by name, have no catalogue rows and no connection to share.
 *
 * Memory calls Google `gemini`: a spelling of the provider, not a second store.
 */
export const MEMORY_EMBEDDING_ADAPTERS = [
  { id: "openai", provider: "openai" },
  { id: "gemini", provider: "google" },
  { id: "voyage", provider: "voyage" },
  { id: "mistral", provider: "mistral" },
  { id: "perplexity", provider: "perplexity" },
] as const;

export type MemoryEmbeddingAdapter = (typeof MEMORY_EMBEDDING_ADAPTERS)[number];
export type RemoteEmbeddingProviderId = MemoryEmbeddingAdapter["id"];

/** Memory's ids for its remote adapters, in "auto" order. */
export const MEMORY_REMOTE_EMBEDDING_PROVIDERS: readonly RemoteEmbeddingProviderId[] = MEMORY_EMBEDDING_ADAPTERS.map(
  (adapter) => adapter.id,
);

/** The adapter memory's id (or the catalogue's id, `google`) names, or undefined for local, Ollama and a custom connection. */
export function memoryEmbeddingAdapter(provider: string): MemoryEmbeddingAdapter | undefined {
  const id = provider.trim().toLowerCase();
  return MEMORY_EMBEDDING_ADAPTERS.find((adapter) => adapter.id === id || adapter.provider === id);
}

/** The catalogue provider whose embedding block (and connection) a memory embedding provider uses: memory calls Google `gemini`. */
export function embeddingCatalogueProvider(provider: string): string {
  const id = provider.trim().toLowerCase();
  return memoryEmbeddingAdapter(id)?.provider ?? id;
}

/** The provider's `embedding` default in the catalogue in hand, or undefined when it has none. */
export function defaultEmbeddingModelFor(provider: string): string | undefined {
  return curatedDefaultFor(embeddingCatalogueProvider(provider), "embedding");
}

/** The catalogue row an embedding model names (its id, an other id or a dated snapshot), or undefined. */
export function embeddingModelRow(provider: string, model: string): CuratedKindModel<"embedding"> | undefined {
  return curatedKindModel("embedding", embeddingCatalogueProvider(provider), model);
}

/** The id to send for an embedding model: a spelling as its row's id, a superseded id as its successor. */
export function embeddingModelToSend(provider: string, model: string): string {
  return curatedKindDispatchId("embedding", embeddingCatalogueProvider(provider), model);
}

/**
 * The model memory search embeds with on `provider`: the configured one
 * (without any of `prefixes`), sent as the catalogue's current id for it, else
 * the catalogue's default. Throws, naming the setting, when there is neither:
 * a self-hosted provider (Ollama) has no catalogue default, so its model must
 * be configured.
 */
export function resolveEmbeddingModel(params: { provider: string; model: string; prefixes: string[] }): string {
  let model = params.model.trim();
  for (const prefix of params.prefixes) {
    if (model.startsWith(prefix)) {
      model = model.slice(prefix.length);
      break;
    }
  }
  if (!model) {
    const fallback = defaultEmbeddingModelFor(params.provider);
    if (!fallback) {
      throw new Error(
        `No ${params.provider} embedding model: none is configured and the model catalogue names none; set agents.defaults.memorySearch.model`,
      );
    }
    return fallback;
  }
  return embeddingModelToSend(params.provider, model);
}
