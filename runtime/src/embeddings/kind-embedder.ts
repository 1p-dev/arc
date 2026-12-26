import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { accountKindServingKind } from "../agents/model-billing.js";
import { accountField } from "../canon/account-kind.js";
import type { PlayerOneConfig } from "../config/config.js";
import { type EmbeddingBinding, loadEmbeddingProvider } from "./binding.js";
import { embeddingCatalogueProvider } from "./catalogue.js";
import { offeredDimensions } from "./kind.js";
import { embeddingModelKey } from "./model-key.js";
import { resolveEmbeddingMaxInputTokens } from "./model-limits.js";
import type { EmbeddingProvider, EmbeddingUnavailable } from "./provider.js";
import { EmbeddingModelTurnedOffError } from "./turned-off-error.js";
import { embeddingModelOff } from "./turned-off.js";

/**
 * The embedding model for a use that is not a file index of its own: the
 * agents' `embeddings` tool, and meaning search over chats.
 *
 * Both go through the `embedding` kind and the provider access seam
 * (`loadEmbeddingProvider`). With no binding it is the first routable row of
 * the embeddings list that can serve, so the operator's rules hold: a
 * switched-off account, or a key kept out of embeddings, is never used by
 * itself. With a binding (meaning search's vectors are bound to the model that
 * made them) it is that model and never another; when it cannot serve the
 * answer is the reason, not a different model.
 *
 * The agent directory defaults to the one the Embedding Models page reads
 * (`models.purposes`), so the model used is the model the page names.
 */

export type KindEmbedder = {
  provider: EmbeddingProvider;
  /** The model as a binding records it, with the vector length asked for. */
  binding: EmbeddingBinding;
  /** `<adapter>/<model>`, with `@<length>` when a length was asked for: the key vectors record their model by. */
  modelKey: string;
  /** The provider as the Accounts page names it (`google`, where the adapter says `gemini`). */
  providerName: string;
  /** Who bills the call, in the words every surface shows ("API", "Subscription", "Included"). */
  account?: string;
};

export type KindEmbedderResult =
  | { ok: true; embedder: KindEmbedder }
  | { ok: false; reason: string; unavailable?: EmbeddingUnavailable };

export type KindEmbedderDeps = { load: typeof loadEmbeddingProvider };

const productionDeps: KindEmbedderDeps = { load: (params) => loadEmbeddingProvider(params) };

/**
 * The provider, asking before every call whether the operator took its model out of use. An embedder is kept between
 * searches and across the batches of a back-fill, so a model turned off or ignored meanwhile is not called again.
 */
function whileInUse(provider: EmbeddingProvider): EmbeddingProvider {
  const { embedBatchInputs } = provider;
  const checkSwitch = () => {
    if (embeddingModelOff({ provider: provider.id, model: provider.model })) {
      throw new EmbeddingModelTurnedOffError(provider.model);
    }
  };
  return {
    ...provider,
    embedQuery: async (text) => {
      checkSwitch();
      return await provider.embedQuery(text);
    },
    embedBatch: async (texts) => {
      checkSwitch();
      return await provider.embedBatch(texts);
    },
    ...(embedBatchInputs
      ? {
          embedBatchInputs: async (inputs) => {
            checkSwitch();
            return await embedBatchInputs(inputs);
          },
        }
      : {}),
  };
}

export async function openKindEmbedder(
  params: { cfg: PlayerOneConfig; binding: EmbeddingBinding | null; agentDir?: string },
  deps: KindEmbedderDeps = productionDeps,
): Promise<KindEmbedderResult> {
  const result = await deps.load({
    cfg: params.cfg,
    agentDir: params.agentDir ?? resolvePlayerOneCodingAgentDir(),
    binding: params.binding,
  });
  const made = result.provider;
  if (!made) {
    return {
      ok: false,
      reason: result.providerUnavailableReason ?? "No embedding model can serve right now.",
      ...(result.unavailable ? { unavailable: result.unavailable } : {}),
    };
  }
  const binding: EmbeddingBinding = {
    provider: made.id,
    model: made.model,
    ...(params.binding?.outputDimensionality ? { outputDimensionality: params.binding.outputDimensionality } : {}),
  };
  const providerName = embeddingCatalogueProvider(made.id);
  return {
    ok: true,
    embedder: {
      provider: whileInUse(made),
      binding,
      modelKey: embeddingModelKey(binding),
      providerName,
      ...accountField(accountKindServingKind(providerName, "embedding")),
    },
  };
}

/** The vector length a new binding asks for where the model offers it: 768 values, at little loss (Gemini). */
export const SHORT_VECTOR_LENGTH = 768;

/** A binding that asks for short vectors where its model offers them, and is unchanged where it does not. */
export function withShortVectors(binding: EmbeddingBinding): EmbeddingBinding {
  const dims = offeredDimensions(binding.provider, binding.model, SHORT_VECTOR_LENGTH);
  return dims ? { provider: binding.provider, model: binding.model, outputDimensionality: dims } : binding;
}

/** The most texts one embedding request carries: Gemini's batch call takes 100, and smaller requests fail smaller. */
export const EMBED_REQUEST_BATCH = 64;

/** The most characters of one text that are embedded, whatever the model takes. */
export const MAX_EMBED_TEXT_CHARS = 8_000;

/**
 * A text cut to what the model takes: at most `MAX_EMBED_TEXT_CHARS`, and about
 * three characters per token of the model's input limit, so a model with a short
 * input (2,048 tokens on Gemini) is not sent more than it reads.
 */
export function cutForModel(text: string, provider: EmbeddingProvider): string {
  const limit = Math.min(MAX_EMBED_TEXT_CHARS, resolveEmbeddingMaxInputTokens(provider) * 3);
  return text.length > limit ? text.slice(0, limit) : text;
}

/**
 * Every text embedded as a document, in requests of `EMBED_REQUEST_BATCH`, in
 * order. A provider that answers with a different number of vectors, or an
 * empty one, is a failure: a vector that belongs to another text is worse than none.
 */
export async function embedDocuments(provider: EmbeddingProvider, texts: readonly string[]): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += EMBED_REQUEST_BATCH) {
    const batch = texts.slice(start, start + EMBED_REQUEST_BATCH).map((text) => cutForModel(text, provider));
    const answer = await provider.embedBatch(batch);
    if (answer.length !== batch.length || answer.some((vector) => !Array.isArray(vector) || vector.length === 0)) {
      throw new Error(`the embedding model answered ${answer.length} vectors for ${batch.length} texts`);
    }
    vectors.push(...answer);
  }
  return vectors;
}

/** One text embedded as a query (Gemini asks for the task; the others embed both alike). */
export async function embedQueryText(provider: EmbeddingProvider, text: string): Promise<number[]> {
  const vector = await provider.embedQuery(cutForModel(text, provider));
  if (!Array.isArray(vector) || vector.length === 0) {
    throw new Error("the embedding model answered with an empty vector");
  }
  return vector;
}
