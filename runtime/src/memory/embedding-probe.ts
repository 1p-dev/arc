import { resolveProviderAccess } from "../agents/providers/provider-access.js";
import type { PlayerOneConfig } from "../config/config.js";
import { TimeoutError, withTimeout } from "../infra/timeout.js";
import { safeFailureMessage } from "../logging/safe-failure-message.js";
import { memoryEmbeddingAdapter } from "./embedding-catalogue.js";
import { explainEmbeddingUnavailable, type EmbeddingUnavailable } from "./embedding-unavailable.js";
import { createEmbeddingProvider } from "./embeddings.js";

/**
 * The Test button on Admin > Embedding Models: ONE tiny embedding call to ONE
 * embedding model, through the path memory search itself uses
 * (`createEmbeddingProvider`: the provider access seam for the key and the
 * endpoint, the catalogue for the id to send), with nothing else added.
 *
 * The provider and the model are pinned and there is no fallback
 * (`fallback: "none"`): a test of one model that quietly embedded on another
 * would prove nothing. It makes one attempt (the provider's own `embedQuery`,
 * not the index's retrying `embedBatchWithRetry`) with the text "ping", the
 * input `doctor.memory.status` probes with, and a short deadline, so an
 * interactive button says "timed out" in seconds.
 *
 * A provider the seam refuses is a value, not a failed call: the result
 * carries the seam's reason and its plain sentence (not connected, needs an API
 * key, switched off, unavailable), and nothing is sent.
 *
 * The result is for a browser. A key never reaches it: the key the connection
 * gave is struck out of the provider's message, every URL loses its query and
 * fragment, and the secret patterns are redacted (logging/safe-failure-message.ts).
 */

const PROBE_INPUT = "ping";
const PROBE_DEADLINE_MS = 15_000;

/** Why a test failed: the seam's reasons, then what the provider did. */
export type EmbeddingProbeFailureKind =
  | Exclude<EmbeddingUnavailable["reason"], "no-provider">
  /** The provider refused the key (HTTP 401 or 403). */
  | "auth"
  /** No answer inside the deadline. */
  | "timeout"
  /** Any other failure of the call: the provider's message says which. */
  | "failed";

export type EmbeddingProbeResult =
  | {
      ok: true;
      provider: string;
      /** The id the provider was sent, as the catalogue spells it now. */
      model: string;
      /** The length of the vector it answered with. */
      dimensions: number;
      latencyMs: number;
    }
  | {
      ok: false;
      provider: string;
      model: string;
      kind: EmbeddingProbeFailureKind;
      /** The seam's sentence, or the provider's own words, with every key and key-bearing URL part struck out. */
      message: string;
      latencyMs: number;
    };

/** Seams a test replaces; production uses memory search's own. */
export interface EmbeddingProbeDeps {
  createProvider: typeof createEmbeddingProvider;
  resolveAccess: typeof resolveProviderAccess;
  now: () => number;
  deadlineMs: number;
}

const productionDeps: EmbeddingProbeDeps = {
  // Looked up when called, so a test that replaces either export still reaches this path.
  createProvider: (options) => createEmbeddingProvider(options),
  resolveAccess: (params) => resolveProviderAccess(params),
  now: () => Date.now(),
  deadlineMs: PROBE_DEADLINE_MS,
};

/** The status the remote client puts at the front of its message ("openai embeddings failed: 401 ..."), when it does. */
function statusOf(message: string): number | undefined {
  const match = /embeddings failed: (\d{3})\b/.exec(message);
  return match ? Number(match[1]) : undefined;
}

export async function probeEmbeddingModel(
  params: { provider: string; model: string; cfg: PlayerOneConfig; agentDir?: string },
  deps: EmbeddingProbeDeps = productionDeps,
): Promise<EmbeddingProbeResult> {
  const adapter = memoryEmbeddingAdapter(params.provider);
  const provider = adapter?.provider ?? params.provider;
  const started = deps.now();
  const failure = (kind: EmbeddingProbeFailureKind, message: string, keys: Iterable<string> = []) =>
    ({
      ok: false,
      provider,
      model: params.model,
      kind,
      message: safeFailureMessage(message, { keys }),
      latencyMs: deps.now() - started,
    }) satisfies EmbeddingProbeResult;
  if (!adapter) {
    // A local model, Ollama or a custom connection is set by hand, not offered on the page.
    return failure("unavailable", `${params.provider} is not an embedding provider this page offers.`);
  }
  // The key the call used, found only when a failure needs it struck out of the provider's message.
  const keyOfFailedCall = async (): Promise<string[]> => {
    try {
      const access = await deps.resolveAccess({ provider, cfg: params.cfg, agentDir: params.agentDir });
      return access.ok ? [access.apiKey] : [];
    } catch {
      return [];
    }
  };
  try {
    const created = await deps.createProvider({
      config: params.cfg,
      agentDir: params.agentDir,
      provider: adapter.id,
      model: params.model,
      fallback: "none",
    });
    if (!created.provider) {
      const unavailable = created.unavailable;
      return unavailable && unavailable.reason !== "no-provider"
        ? failure(unavailable.reason, explainEmbeddingUnavailable(unavailable))
        : failure("unavailable", created.providerUnavailableReason ?? `${provider} cannot embed right now.`);
    }
    const embedder = created.provider;
    const sent = deps.now();
    try {
      // The embed call takes no signal, so at the deadline the wait ends and the request is left to finish.
      const vector = await withTimeout(() => embedder.embedQuery(PROBE_INPUT), {
        timeoutMs: deps.deadlineMs,
        label: "the embedding request",
      });
      if (!Array.isArray(vector) || vector.length === 0) {
        return failure("failed", `${provider} answered without a vector.`);
      }
      return {
        ok: true,
        provider,
        model: embedder.model,
        dimensions: vector.length,
        latencyMs: deps.now() - sent,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const keys = await keyOfFailedCall();
      if (TimeoutError.is(error)) {
        return failure("timeout", message, keys);
      }
      const status = statusOf(message);
      return failure(status === 401 || status === 403 ? "auth" : "failed", message, keys);
    }
  } catch (error) {
    // The provider could not even be made (a model with no id to send, a store that would not read).
    return failure("failed", error instanceof Error ? error.message : String(error), await keyOfFailedCall());
  }
}
