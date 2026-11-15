// The lazy boundary for the embedding stack: the embeddings tool, meaning search and its back-fill load it when they
// embed, so a module that only registers them does not pull the provider adapters into its graph.
export { embedDocuments, embedQueryText, embeddingModelKey, openKindEmbedder } from "./kind-embedder.js";
export type { KindEmbedder, KindEmbedderResult } from "./kind-embedder.js";
