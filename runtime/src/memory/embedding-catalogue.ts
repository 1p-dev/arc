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
 * The remote providers memory search can embed with, by memory's own ids, in
 * the order `provider: "auto"` tries them. Ollama is left out on purpose, so
 * "auto" never assumes a local Ollama is running; it and `local` are chosen
 * by name and have no catalogue rows.
 */
export const MEMORY_REMOTE_EMBEDDING_PROVIDERS = ["openai", "gemini", "voyage", "mistral"] as const;

/** The catalogue provider whose embedding block a memory embedding provider reads: memory calls Google `gemini`. */
export function embeddingCatalogueProvider(provider: string): string {
  const id = provider.trim().toLowerCase();
  return id === "gemini" ? "google" : id;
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
