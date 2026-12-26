import type { KindEmbedderResult } from "../../embeddings/kind-embedder.js";
import type { EmbeddingModelOff } from "../../embeddings/turned-off.js";

const MODEL_OFF: readonly EmbeddingModelOff[] = ["turned-off", "ignored", "turned-off-and-ignored"];

/**
 * What the operator did to the model the vectors are bound to that pauses them: turned it off for Memory search,
 * ignored it, or both. Undefined when neither, whatever else keeps the model from serving.
 */
export function indexModelOff(opened: KindEmbedderResult): EmbeddingModelOff | undefined {
  const unavailable = opened.ok ? undefined : opened.unavailable;
  return unavailable?.reason === "index-bound" ? MODEL_OFF.find((off) => off === unavailable.cause) : undefined;
}
