import type { EmbeddingBinding } from "./binding.js";

/**
 * `<adapter>/<model>`, and `@<length>` when the binding asked for a length: the
 * key a vector records its model by, so vectors of two models, or of one model
 * at two lengths, are never compared. Kept apart from the kind embedder so a
 * caller can name a binding without loading the embedding stack.
 */
export function embeddingModelKey(
  binding: Pick<EmbeddingBinding, "provider" | "model" | "outputDimensionality">,
): string {
  const base = `${binding.provider}/${binding.model}`;
  return binding.outputDimensionality ? `${base}@${binding.outputDimensionality}` : base;
}
