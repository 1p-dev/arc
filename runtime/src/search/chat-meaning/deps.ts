import { loadConfig } from "../../config/config.js";
import { embeddingAccountsStamp } from "../../embeddings/accounts-stamp.js";
import type { EmbeddingBinding } from "../../embeddings/binding.js";
import type { KindEmbedder, KindEmbedderResult } from "../../embeddings/kind-embedder.js";
import { indexerVectors, type IndexerVectors } from "./indexer-vectors.js";
import { type ChatMeaningStore, fileChatMeaningStore } from "./state.js";

/**
 * What meaning search over chats reads and calls, handed in so each decision
 * is tested without a provider, an indexer or a clock. Production loads the
 * embedding stack lazily, through its `.runtime` boundary, so the context
 * search and the gateway's maintenance list do not pull the provider adapters
 * into their graphs.
 */
export type ChatMeaningDeps = {
  store: ChatMeaningStore;
  vectors: IndexerVectors;
  /** The bound model, or the first routable one for `null`, as the kind embedder opens it. */
  open: (binding: EmbeddingBinding | null) => Promise<KindEmbedderResult>;
  /** A binding that asks for short vectors where the model offers them. */
  preferShort: (binding: EmbeddingBinding) => Promise<EmbeddingBinding>;
  embedDocuments: (embedder: KindEmbedder, texts: string[]) => Promise<number[][]>;
  embedQuery: (embedder: KindEmbedder, text: string) => Promise<number[]>;
  now: () => Date;
  /** What an opened embedder was judged by; undefined: reuse none (accounts-stamp.ts). */
  accountsStamp: () => string | undefined;
};

const embedding = () => import("../../embeddings/kind-embedder.runtime.js");

export const productionChatMeaningDeps: ChatMeaningDeps = {
  store: fileChatMeaningStore,
  vectors: indexerVectors,
  open: async (binding) => (await embedding()).openKindEmbedder({ cfg: loadConfig(), binding }),
  preferShort: async (binding) => (await embedding()).withShortVectors(binding),
  embedDocuments: async (embedder, texts) => (await embedding()).embedDocuments(embedder.provider, texts),
  embedQuery: async (embedder, text) => (await embedding()).embedQueryText(embedder.provider, text),
  now: () => new Date(),
  accountsStamp: () => embeddingAccountsStamp(),
};
