/**
 * The model was turned off for Memory search, or ignored, after its embedder was opened, so the call was not made. A
 * module of its own, with no imports, so the chat index's jobs can tell it from a failed call without loading the
 * embedding stack.
 */
export class EmbeddingModelTurnedOffError extends Error {
  constructor(model: string) {
    super(`${model} is turned off for Memory search, or ignored.`);
    this.name = "EmbeddingModelTurnedOffError";
  }
}
