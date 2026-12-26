import { noteNeedsOk } from "../agents/routing/consent-held.js";
import { kindAccountFacts, type KindAccountFacts } from "../agents/routing/kind-sources.js";
import type { PlayerOneConfig } from "../config/config.js";
import { formatErrorMessage } from "../infra/errors.js";
import { embeddingCatalogueProvider } from "./catalogue.js";
import { offeredDimensions } from "./kind.js";
import { createEmbeddingProvider, type EmbeddingProviderResult } from "./provider.js";
import { embeddingModelOff } from "./turned-off.js";
import { describeEmbeddingUnavailable, type BoundCause, type EmbeddingUnavailable } from "./unavailable.js";

/**
 * A vector index is bound to the model that made its vectors (routable model
 * lists plan, phase 7, "the bound kinds"). A search across two models finds
 * nothing, and moving an index to another model re-embeds everything, which
 * bills the provider and blinds search until it finishes. So an index that is
 * built never changes model by itself: not when the first routable row of the
 * embeddings list changes, not when its provider is switched off or another
 * one connects, and not when an embedding call fails. Only the operator's
 * confirmed rebuild moves it, and building that is the index owner's job.
 *
 * Staying on its model is no way past the operator: a model turned off for
 * Memory search, or ignored, embeds nothing, for the index built on it too.
 * The index is paused, with its model and its vectors kept, and goes on from
 * there once that is undone.
 *
 * This module is the one decision every index makes: which provider embeds
 * for it now. An index that is not built takes the first routable row that can
 * serve (`provider: "auto"`); an index that is built takes its own model,
 * re-created from what it recorded, or no provider and the reason.
 */

/** What an index records about the model its vectors came from. */
export type EmbeddingBinding = {
  provider: string;
  model: string;
  /** The vector length the index asked for (Gemini), so the model is re-created as it was built. */
  outputDimensionality?: number;
  /** The length of the vectors the index holds, for an index that recorded no asked-for length. */
  vectorDims?: number;
};

/** Whether two bindings name the same model on the same provider, whichever spelling of the provider each uses. */
export function sameEmbeddingModel(
  a: Pick<EmbeddingBinding, "provider" | "model">,
  b: Pick<EmbeddingBinding, "provider" | "model">,
): boolean {
  return embeddingCatalogueProvider(a.provider) === embeddingCatalogueProvider(b.provider) && a.model === b.model;
}

const BOUND_CAUSES: readonly BoundCause[] = [
  "not-connected",
  "switched-off",
  "unavailable",
  "needs-api-key",
  "kept-out",
  "not-in-pool",
  "does-not-embed",
];

function causeOf(unavailable: EmbeddingUnavailable | undefined): BoundCause {
  const reason = unavailable?.reason;
  return BOUND_CAUSES.find((cause) => cause === reason) ?? "unavailable";
}

/**
 * The embedding provider for an index: the first routable row of the
 * embeddings list for one not built yet (`binding: null`), else the index's own
 * model, never another. When that model cannot serve, the answer is no provider
 * and an `index-bound` reason; a setup fault is the same answer, never a throw.
 */
export async function loadEmbeddingProvider(params: {
  cfg: PlayerOneConfig;
  agentDir?: string;
  binding: EmbeddingBinding | null;
  /** The account level for embeddings. Absent: the agent's own store (`kindAccountFacts`). */
  account?: Pick<KindAccountFacts, "accountReason" | "accountCanBill">;
}): Promise<EmbeddingProviderResult> {
  const { cfg, agentDir, binding } = params;
  if (!binding) {
    return await createEmbeddingProvider({ config: cfg, agentDir, provider: "auto", model: "" });
  }
  const held = (cause: BoundCause, message?: string): EmbeddingProviderResult => {
    // Named as the Accounts page names it (`google`, where the adapter says `gemini`).
    const unavailable: EmbeddingUnavailable = {
      reason: "index-bound",
      provider: embeddingCatalogueProvider(binding.provider),
      model: binding.model,
      cause,
    };
    return {
      provider: null,
      requestedProvider: binding.provider,
      unavailable,
      providerUnavailableReason: message ?? describeEmbeddingUnavailable(unavailable),
    };
  };
  const off = embeddingModelOff(binding);
  if (off) {
    return held(off);
  }
  // Searching an index runs by itself, so its model is not named on purpose by anyone each time: an account that bills
  // and is not allowed for embeddings is not used for it (Frank, 2026-11-16). The index stays bound; nothing re-embeds.
  const account = params.account ?? kindAccountFacts({ kind: "embedding", agentDir });
  const accountRow = { provider: embeddingCatalogueProvider(binding.provider) };
  if (account.accountReason(accountRow) && account.accountCanBill(accountRow)) {
    noteNeedsOk("embedding", `${accountRow.provider}/${binding.model}`);
    return held("needs-ok");
  }
  let result: EmbeddingProviderResult;
  try {
    result = await createEmbeddingProvider({
      config: cfg,
      agentDir,
      provider: binding.provider,
      model: binding.model,
      // The vector length an index was built with is its own. One built before the length was recorded keeps the
      // length of the vectors it holds.
      outputDimensionality:
        binding.outputDimensionality ?? offeredDimensions(binding.provider, binding.model, binding.vectorDims),
    });
  } catch (err) {
    // A setup fault (a model id the provider refuses, a store that would not read): the index stays as it is.
    return held("unavailable", formatErrorMessage(err));
  }
  const made = result.provider;
  if (made && made.id === binding.provider && made.model === binding.model) {
    return result;
  }
  // The provider in hand embeds with another model than the index's (a catalogue id that moved on), or none can serve.
  // An account this turn may not use is named by the seam's own sentence (T-1207), never as the model failing.
  const refusedForTurn =
    !made && result.unavailable && "message" in result.unavailable && result.unavailable.message
      ? describeEmbeddingUnavailable(result.unavailable)
      : undefined;
  return held(made ? "model-changed" : causeOf(result.unavailable), refusedForTurn);
}
