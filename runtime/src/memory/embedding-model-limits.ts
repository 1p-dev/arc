import { embeddingModelRow } from "./embedding-catalogue.js";
import type { EmbeddingProvider } from "./embeddings.js";

const DEFAULT_EMBEDDING_MAX_INPUT_TOKENS = 8192;
const DEFAULT_LOCAL_EMBEDDING_MAX_INPUT_TOKENS = 2048;

export function resolveEmbeddingMaxInputTokens(provider: EmbeddingProvider): number {
  if (typeof provider.maxInputTokens === "number") {
    return provider.maxInputTokens;
  }

  // The model's catalogue row knows its limit.
  const row = embeddingModelRow(provider.id, provider.model);
  if (row) {
    return row.maxInputTokens;
  }

  // For a model the catalogue does not list, provider-specific conservative
  // fallbacks, so a provider with much smaller limits never gets the general one.
  if (provider.id.toLowerCase() === "gemini") {
    return 2048;
  }
  if (provider.id.toLowerCase() === "local") {
    return DEFAULT_LOCAL_EMBEDDING_MAX_INPUT_TOKENS;
  }

  return DEFAULT_EMBEDDING_MAX_INPUT_TOKENS;
}
