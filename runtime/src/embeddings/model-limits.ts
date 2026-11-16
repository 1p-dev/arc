import { embeddingModelRow } from "./catalogue.js";
import type { EmbeddingProvider } from "./provider.js";

const DEFAULT_EMBEDDING_MAX_INPUT_TOKENS = 8192;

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
  return DEFAULT_EMBEDDING_MAX_INPUT_TOKENS;
}
