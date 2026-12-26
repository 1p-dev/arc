import { type ProviderAccessUse, rowUse } from "../agents/providers/provider-access.js";
import { logKindRouteDecision } from "../agents/routing/decision-log.js";
import { describeKindPoolLack } from "../agents/routing/kind-pool-refusal.js";
import type { PlayerOneConfig } from "../config/config.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { RemoteEmbeddingProviderId } from "./catalogue.js";
import type { GeminiEmbeddingClient, GeminiTaskType } from "./gemini.js";
import type { EmbeddingInput } from "./inputs.js";
import { embeddingKindOrder, embeddingRowTarget, offeredDimensions } from "./kind.js";
import type { MistralEmbeddingClient } from "./mistral.js";
import { createOllamaEmbeddingProvider, OllamaAccessRefusedError, type OllamaEmbeddingClient } from "./ollama.js";
import { createRemoteEmbeddingOnConnection, type RemoteEmbeddingCreated } from "./on-connection.js";
import type { OpenAiEmbeddingClient } from "./openai.js";
import type { PerplexityEmbeddingClient } from "./perplexity.js";
import { embeddingModelOff } from "./turned-off.js";
import { describeEmbeddingUnavailable, type EmbeddingUnavailable } from "./unavailable.js";
import type { VoyageEmbeddingClient } from "./voyage.js";

export type { GeminiEmbeddingClient } from "./gemini.js";
export type { MistralEmbeddingClient } from "./mistral.js";
export type { OpenAiEmbeddingClient } from "./openai.js";
export type { PerplexityEmbeddingClient } from "./perplexity.js";
export type { VoyageEmbeddingClient } from "./voyage.js";
export type { OllamaEmbeddingClient } from "./ollama.js";
export type { EmbeddingUnavailable } from "./unavailable.js";

export type EmbeddingProvider = {
  id: string;
  model: string;
  maxInputTokens?: number;
  embedQuery: (text: string) => Promise<number[]>;
  embedBatch: (texts: string[]) => Promise<number[][]>;
  embedBatchInputs?: (inputs: EmbeddingInput[]) => Promise<number[][]>;
};

export type EmbeddingProviderId = RemoteEmbeddingProviderId | "ollama";
/**
 * The provider asked for: one of the adapters (catalogue.ts), `ollama`, `auto`
 * (the embeddings list chooses), or the id of a custom provider connection
 * that embeds on OpenAI's wire.
 */
export type EmbeddingProviderRequest = string;
export type EmbeddingProviderResult = {
  provider: EmbeddingProvider | null;
  requestedProvider: EmbeddingProviderRequest;
  /** Why there is no provider, as a value; `providerUnavailableReason` is its sentence. */
  unavailable?: EmbeddingUnavailable;
  providerUnavailableReason?: string;
  openAi?: OpenAiEmbeddingClient;
  gemini?: GeminiEmbeddingClient;
  voyage?: VoyageEmbeddingClient;
  mistral?: MistralEmbeddingClient;
  perplexity?: PerplexityEmbeddingClient;
  ollama?: OllamaEmbeddingClient;
};

export type EmbeddingProviderOptions = {
  config: PlayerOneConfig;
  agentDir?: string;
  provider: EmbeddingProviderRequest;
  model: string;
  /** Gemini embedding-2: output vector dimensions (768, 1536, or 3072). */
  outputDimensionality?: number;
  /** Gemini: override the default task type sent with embedding requests. */
  taskType?: GeminiTaskType;
};

type Created = Omit<EmbeddingProviderResult, "requestedProvider">;

/** A provider made, or the reason the connection gives none; a setup fault (no model for Ollama) throws. */
type Attempt = { ok: true; created: Created } | { ok: false; unavailable: EmbeddingUnavailable };

function fromRemote(created: RemoteEmbeddingCreated): Attempt {
  return created.ok ? { ok: true, created: created.result } : created;
}

/** Ollama, or why the operator's switches keep it out: a value, so a list goes on to its next row. */
async function attemptOllama(options: EmbeddingProviderOptions): Promise<Attempt> {
  try {
    const { provider, client } = await createOllamaEmbeddingProvider(options);
    return { ok: true, created: { provider, ollama: client } };
  } catch (err) {
    if (err instanceof OllamaAccessRefusedError) {
      return { ok: false, unavailable: err.unavailable };
    }
    throw err;
  }
}

/**
 * The one way to get an embedding provider. A remote provider embeds on its
 * provider's connection, through the provider access seam, and on nothing
 * else: no key, endpoint or header of its own, and no environment key. A
 * provider that cannot be used is a value (`unavailable`); only a setup fault
 * (no model for Ollama, a network failure) throws.
 *
 * `auto` takes the first row of the embeddings list that can serve (routable
 * model lists plan, phase 7): it is what a NEW index is built on. A named
 * provider is the one provider, never another: there is no fallback here or
 * anywhere, since a model that changes under an index blinds its search
 * (binding.ts).
 *
 * The account is chosen for the `embedding` kind. A row `auto` takes by itself
 * never embeds on a key kept out of embeddings, so nothing bills a key the
 * operator kept for when they pick it; a named provider (an index's own model,
 * the Test button) is chosen on purpose, and takes a key kept out only when
 * none of its provider's other keys can serve.
 */
export async function createEmbeddingProvider(options: EmbeddingProviderOptions): Promise<EmbeddingProviderResult> {
  const requestedProvider = options.provider;

  const attempt = async (id: string, using: EmbeddingProviderOptions, use: ProviderAccessUse): Promise<Attempt> => {
    if (id === "ollama") {
      return await attemptOllama(using);
    }
    return fromRemote(await createRemoteEmbeddingOnConnection(id, using, use));
  };

  if (requestedProvider === "auto") {
    // The routable rows in the list's order. Whether a row's provider can serve is asked when it is tried, through
    // the provider access seam (an answer that costs a key lookup, and the one a call would get), so a row the seam
    // refuses is passed over here as it was in the table; a model the operator ignored is never tried.
    const order = embeddingKindOrder({
      cfg: options.config,
      agentDir: options.agentDir,
      blockOf: () => undefined,
    });
    logKindRouteDecision("embedding", order);
    for (const state of order.routable) {
      const target = embeddingRowTarget(state.row);
      if (!target || embeddingModelOff(target)) {
        continue;
      }
      // A row is a model: its own, not the caller's. A vector length the model does not offer is not asked for.
      const using: EmbeddingProviderOptions = {
        ...options,
        model: target.model,
        outputDimensionality: offeredDimensions(target.provider, target.model, options.outputDimensionality),
      };
      // The operator allowed the row: chosen by itself, it takes a kept-out account only if it cannot bill.
      const result = await attempt(
        target.provider,
        using,
        rowUse("embedding", { named: false, allowed: state.decidedBy === "allowed", modelId: target.model }),
      );
      if (result.ok) {
        return { ...result.created, requestedProvider };
      }
    }
    const poolRefusal = describeKindPoolLack("embedding", { agentDir: options.agentDir });
    const unavailable: EmbeddingUnavailable = {
      reason: "no-provider",
      ...(poolRefusal ? { message: poolRefusal } : {}),
    };
    return {
      provider: null,
      requestedProvider,
      unavailable,
      providerUnavailableReason: describeEmbeddingUnavailable(unavailable),
    };
  }

  let primary: Attempt | undefined;
  let primaryError: unknown;
  try {
    primary = await attempt(requestedProvider, options, { kind: "embedding", onPurpose: true });
  } catch (err) {
    primaryError = err;
  }
  if (primary?.ok) {
    return { ...primary.created, requestedProvider };
  }
  if (primary) {
    return {
      provider: null,
      requestedProvider,
      unavailable: primary.unavailable,
      providerUnavailableReason: describeEmbeddingUnavailable(primary.unavailable),
    };
  }
  throw withCause(formatErrorMessage(primaryError), primaryError);
}

function withCause(message: string, cause: unknown): Error {
  const wrapped = new Error(message) as Error & { cause?: unknown };
  wrapped.cause = cause;
  return wrapped;
}
