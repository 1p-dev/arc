import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  ProviderHeaders,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { ThinkLevel } from "../auto-reply/thinking.js";
import { clampEffortLevel, curatedTokenizerFamily } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { retryAsync } from "../infra/retry.js";
import { resolveProviderMessagesForward } from "../plugins/provider-runtime.js";
import { recordCalibrationObservation } from "../sessions/tokenizer-calibration.js";
import { DEFAULT_CHECKPOINT_OUTPUT_ALLOWANCE_TOKENS, resolveCompactorInputBudget } from "./compaction-policy.js";
import { completeSimple } from "./pi-api-registry.js";
import { isLikelyContextOverflowError } from "./pi-embedded-helpers.js";
import { extractAssistantText } from "./pi-embedded-utils.js";
import { type CliProxyRouterTrace, readCliProxyTraceFromHeaders, routerTraceOf } from "./providers/cliproxy-trace.js";
import { resolveEffectiveEffortSpecOrDerived } from "./providers/delegated-effort.js";
import { readInternalServedAccount, withStreamAuthProfileId } from "./providers/served-model-capture.js";
import { parseVirtualAccountProfileId } from "./providers/virtual-account-adapter.js";
import { prepareModelForSimpleCompletion } from "./simple-completion-transport.js";
import { reportSystemUsage } from "./usage-sink.js";

/**
 * The cheapest reasoning this model will actually accept.
 *
 * Summarising needs no deep reasoning, so the compactor asks for the bottom of
 * the ladder -- but "minimal" is not a universal rung. Sending it to a model
 * whose catalogue row omits it is a hard 400 that kills the compaction before
 * a single token is summarised: a Codex row whose ladder starts at `none` answers
 * "Unsupported value: 'minimal' ... Supported values are: 'none', 'low',
 * 'medium', 'high', 'xhigh', and 'max'". The catalogue already records each
 * model's ladder, and `clampEffortLevel` already snaps onto it without
 * silently disabling reasoning, so ask rather than assume.
 *
 * A model with no reasoning surface at all resolves to "off", which is correct
 * rather than a fallback.
 */
export function resolveCompactorReasoningLevel(model: Model<Api>, cfg?: PlayerOneConfig): string {
  const spec = resolveEffectiveEffortSpecOrDerived({
    provider: model.provider,
    modelId: model.id,
    api: model.api,
    reasoning: model.reasoning,
    ...(cfg !== undefined ? { cfg } : {}),
  });
  return clampEffortLevel("minimal", spec);
}

export type PlayerOneCompactorRequest = {
  systemPrompt: string;
  userMessage: string;
  estimatedFixedInputTokens: number;
  estimatedSourceInputTokens: number;
};

export function buildPlayerOneCompactorRequest(params: {
  systemInstruction: string;
  instructionBlocks?: readonly string[];
  userEnvelope: string;
  estimatedFixedInputTokens: number;
  estimatedSourceInputTokens: number;
}): PlayerOneCompactorRequest {
  const systemPrompt = [params.systemInstruction, ...(params.instructionBlocks ?? [])]
    .map((block) => block.trim())
    .filter(Boolean)
    .join("\n\n");
  return {
    systemPrompt,
    userMessage: params.userEnvelope,
    estimatedFixedInputTokens: Math.max(0, Math.floor(params.estimatedFixedInputTokens)),
    estimatedSourceInputTokens: Math.max(0, Math.floor(params.estimatedSourceInputTokens)),
  };
}

export class SummaryRequestOverflowError extends Error {
  readonly reason = "summary_request_overflow" as const;
  readonly phase: "preflight" | "provider";

  constructor(message: string, phase: "preflight" | "provider", options?: ErrorOptions) {
    super(message, options);
    this.name = "SummaryRequestOverflowError";
    this.phase = phase;
  }
}

/**
 * The provider answered, but with nothing.
 *
 * Typed because dividing can clear it. Live 2026-08-05: an oversized source was
 * correctly refused and halved, then one half came back empty -- a plain Error,
 * which the summariser could not recognise as divisible, so halving stopped and
 * the whole compaction died on a job it was one more split away from doing.
 */
export class CompactorEmptyResponseError extends Error {
  readonly reason = "empty_summary" as const;

  constructor() {
    super("Compactor returned an empty summary.");
    this.name = "CompactorEmptyResponseError";
  }
}

/**
 * Hard request cap as a multiple of the soft checkpoint target. Ten, by
 * operator decision (2026-08-22): a cut checkpoint is worth nothing and a long
 * one is merely logged, so the cap is a safety bound, not a budget.
 */
export const CHECKPOINT_HARD_CAP_MULTIPLIER = 10;

/**
 * Window headroom left unclaimed between the estimated input and the cap,
 * because the input figure is our estimate and the provider counts exactly.
 */
export const CHECKPOINT_HEADROOM_MARGIN_TOKENS = 5_000;

export type PlayerOneCompactorCallResult = {
  text: string;
  /** "length" means the provider cut the reply at the output cap. */
  stopReason: AssistantMessage["stopReason"];
  inputTokens: number;
  outputTokens: number;
  summaryNotSmaller: boolean;
  /** Diagnostics only. The call no longer refuses on it unless asked to. */
  budget: ReturnType<typeof resolveCompactorInputBudget>;
};

export type CompleteSimpleLike = (
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
) => Promise<AssistantMessage>;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export async function runPlayerOneCompactorCall(params: {
  request: PlayerOneCompactorRequest;
  model: Model<Api>;
  apiKey?: string;
  headers?: ProviderHeaders;
  signal: AbortSignal;
  contextWindowTokens: number;
  providerInputAllowanceTokens?: number;
  checkpointOutputAllowanceTokens?: number;
  reportOutputAllowanceTokens?: number;
  /**
   * Let our own estimate refuse this request before it is sent.
   *
   * OFF by default, and that is the point. A compactor request carries no base
   * prompt, no tools and no skills, so when the model and its window have not
   * changed the source demonstrably fits and an estimate can only be wrongly
   * pessimistic. On 2026-08-05 it was: 228,437 estimated against a 187,667
   * budget refused a job the model would have done, in 76ms, every time.
   *
   * The caller turns it on only when a hardcoded catalogue fact changed --
   * a different tokeniser family, or a smaller context window -- because that
   * is when the earlier fit stops proving anything.
   */
  enforceSourcePreflight?: boolean;
  complete?: CompleteSimpleLike;
  /** Optional config for resolving configured custom provider effort/thinking rows. */
  cfg?: PlayerOneConfig;
  /** The session being compacted: the call's usage is recorded under it. */
  sessionKey?: string;
  /** Resolved auth profile id for the compactor call, carried to the transport seam for plan masking. */
  authProfileId?: string;
}): Promise<PlayerOneCompactorCallResult> {
  const budget = resolveCompactorInputBudget({
    contextWindowTokens: params.contextWindowTokens,
    providerInputAllowanceTokens: params.providerInputAllowanceTokens,
    providerMaxOutputTokens: params.model.maxTokens,
    fixedInputTokens: params.request.estimatedFixedInputTokens,
    checkpointOutputAllowanceTokens: params.checkpointOutputAllowanceTokens,
    reportOutputAllowanceTokens: params.reportOutputAllowanceTokens,
  });
  if (
    params.enforceSourcePreflight === true &&
    (!budget.ok || params.request.estimatedSourceInputTokens > budget.inputBudgetTokens)
  ) {
    throw new SummaryRequestOverflowError(
      `Compactor request needs ${params.request.estimatedSourceInputTokens} source tokens; ` +
        `budget is ${budget.inputBudgetTokens}.`,
      "preflight",
    );
  }

  const context: Context = {
    systemPrompt: params.request.systemPrompt,
    messages: [
      {
        role: "user",
        content: params.request.userMessage,
        timestamp: Date.now(),
      },
    ],
  };
  const invoke = params.complete ?? (completeSimple as CompleteSimpleLike);
  const reasoning = resolveCompactorReasoningLevel(params.model, params.cfg);
  // The request is shaped from the row at the compactor's level, as every
  // other one-shot call's is (simple-completion-transport.ts): pi-ai alone
  // sends an adaptive Claude row a thinking budget, which Opus 5.5 and the
  // Fable rows refuse on Anthropic's API as on Bedrock. On Bedrock the Converse
  // shaper also drops the models.json marker a SigV4 host's registry hands back
  // as its "key", pins the request to its endpoint's region and refuses a key
  // bound for any other host. Ollama is left on the registration compaction
  // makes for it (compact.ts), which carries the provider's configured URL: the
  // simple route would build its URL from the model's alone, and Ollama never
  // took a budget. The request contract holds every route at the seam.
  const sendModel =
    params.model.api === "ollama"
      ? params.model
      : prepareModelForSimpleCompletion({
          model: params.model,
          thinking: reasoning as ThinkLevel,
          ...(params.cfg !== undefined ? { cfg: params.cfg } : {}),
        });
  // Ask for the target, bounded only by what the model can physically emit.
  //
  // This used to shrink the answer by subtracting our ESTIMATE of the source
  // from the window, which put a guess in the main path and made the reply
  // smaller exactly when the source was large -- the opposite of useful. The
  // provider rejects an impossible combination itself, and a rejection is
  // recoverable where a silently truncated checkpoint is not.
  //
  // The allowance is the SOFT target the instructions hand the model, and the
  // instructions say so: "preserve important history and continuation state
  // rather than dropping it solely to meet the target." It used to be sent as
  // the provider's HARD maxTokens as well -- we told the model to exceed the
  // target rather than drop history, then cut it off for obeying. The cut
  // reply lost its closing tag and the whole checkpoint was discarded as "no
  // checkpoint" (150 s of Opus 5 on a 673k-char source, 2026-08-22, #579).
  //
  // So the hard cap carries generous headroom over the target, bounded by the
  // two limits that are real: what the model can physically emit, and what
  // the window has left after the input -- a provider rejects input plus
  // max_tokens above the window UP FRONT as "prompt is too long", which reads
  // as overflow here and would needlessly halve a source that fitted. The
  // input figure is our estimate, so a margin is left unclaimed and the soft
  // target is the floor: a pessimistic estimate can never make this ask for
  // less than the old code did. The provider still decides what fits.
  const softTargetTokens = params.checkpointOutputAllowanceTokens ?? DEFAULT_CHECKPOINT_OUTPUT_ALLOWANCE_TOKENS; // secret-scan-ok -- token target
  const estimatedInputTokens = params.request.estimatedFixedInputTokens + params.request.estimatedSourceInputTokens; // secret-scan-ok -- token estimate
  const windowHeadroomTokens = params.contextWindowTokens - estimatedInputTokens - CHECKPOINT_HEADROOM_MARGIN_TOKENS; // secret-scan-ok -- token budget
  // The model's physical ceiling bounds EVERYTHING, the floor included: a
  // provider rejects max_tokens above what the model can emit outright, so a
  // 10k floor on an 8k model would fail the request the old code got right.
  const requestOutputLimitTokens = Math.max(
    // secret-scan-ok -- provider output limit
    1,
    Math.min(
      params.model.maxTokens ?? Number.MAX_SAFE_INTEGER,
      Math.max(softTargetTokens, Math.min(softTargetTokens * CHECKPOINT_HARD_CAP_MULTIPLIER, windowHeadroomTokens)),
    ),
  );
  let response: AssistantMessage;
  let lastResponseTrace: CliProxyRouterTrace | undefined;
  try {
    response = await retryAsync(
      async () => {
        lastResponseTrace = undefined;
        const sendOptions: SimpleStreamOptions = {
          apiKey: params.apiKey,
          // The client version for this model, when the catalogue raises it.
          headers:
            params.model.api === "anthropic-messages" && params.apiKey
              ? (resolveProviderMessagesForward({
                  provider: params.model.provider,
                  api: params.model.api,
                  credential: params.apiKey, // secret-scan-ok: handed to provider hook, never logged
                })?.signInClaimHeaders?.({
                  model: params.model,
                  credential: params.apiKey, // secret-scan-ok: handed to provider hook, never logged
                  headers: params.headers,
                }) ?? params.headers)
              : params.headers,
          signal: params.signal,
          maxTokens: requestOutputLimitTokens, // secret-scan-ok -- provider output limit
          maxRetries: 0,
          reasoning: reasoning as SimpleStreamOptions["reasoning"],
          onResponse: (res) => {
            lastResponseTrace = readCliProxyTraceFromHeaders(res?.headers);
          },
        };
        const attempt = await invoke(sendModel, context, withStreamAuthProfileId(sendOptions, params.authProfileId));
        // completeSimple RESOLVES provider failures as a response with
        // stopReason "error" rather than throwing. Mapping that to a throw
        // used to happen AFTER this retry block, so the three attempts never
        // saw it and a single transient 529 during compaction failed the
        // whole run in one shot -- caught live by the fake-32k acceptance,
        // whose overload injection landed exactly while a compaction ran.
        if (attempt.stopReason === "error" || attempt.stopReason === "aborted") {
          const message = attempt.errorMessage || `Compactor stopped with ${attempt.stopReason}.`;
          if (attempt.stopReason === "aborted") {
            const abort = new Error(message);
            abort.name = "AbortError";
            throw abort;
          }
          throw new Error(message);
        }
        return attempt;
      },
      {
        attempts: 3,
        minDelayMs: 500,
        maxDelayMs: 5_000,
        jitter: 0.2,
        label: "compaction/one-shot",
        shouldRetry: (error) => !isAbortError(error) && !isLikelyContextOverflowError(errorText(error)),
      },
    );
  } catch (error) {
    if (isLikelyContextOverflowError(errorText(error))) {
      throw new SummaryRequestOverflowError(errorText(error), "provider", { cause: error });
    }
    throw error;
  }

  const text = extractAssistantText(response).trim();
  if (!text) {
    throw new CompactorEmptyResponseError();
  }
  const inputTokens = Math.max(
    0,
    response.usage?.input ?? params.request.estimatedFixedInputTokens + params.request.estimatedSourceInputTokens,
  );
  const outputTokens = Math.max(0, response.usage?.output ?? 0);
  // One free calibration sample per compactor call: we know exactly how many
  // characters went out and the provider just told us what it charged.
  //
  // ONLY on a real provider figure. `inputTokens` above falls back to our own
  // estimate when usage is missing, and feeding that back would calibrate the
  // estimator against itself -- a loop that silently locks in the seed and
  // looks like convergence.
  const measuredInputTokens = response.usage?.input; // secret-scan-ok -- token count
  if (typeof measuredInputTokens === "number" && measuredInputTokens > 0) {
    recordCalibrationObservation({
      family: curatedTokenizerFamily(params.model.provider, params.model.id),
      chars: params.request.systemPrompt.length + params.request.userMessage.length,
      tokens: measuredInputTokens, // secret-scan-ok -- token count
    });
  }
  // Compaction bills a provider but writes no transcript message, so without
  // this it spends invisibly: every usage figure the platform showed excluded
  // it. Reported, never thrown from -- see usage-sink.ts.
  const accountProfileId = readInternalServedAccount(response) ?? (params.authProfileId?.trim() || undefined);
  const routerTrace = routerTraceOf(response).routerTrace ?? lastResponseTrace;
  const routerProvider = routerTrace
    ? ((accountProfileId ? parseVirtualAccountProfileId(accountProfileId)?.adapter : undefined) ??
      (typeof response.provider === "string" && response.provider.trim() ? response.provider : params.model.provider))
    : undefined;
  reportSystemUsage({
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    ...(accountProfileId ? { accountProfileId } : {}),
    ...(routerTrace ? { routerTrace } : {}),
    ...(routerProvider ? { routerProvider } : {}),
    purpose: "compaction",
    model: params.model.id,
    inputTokens: response.usage?.input ?? 0, // secret-scan-ok: token count
    outputTokens,
    cacheReadTokens: response.usage?.cacheRead ?? 0, // secret-scan-ok: token count
    cacheWriteTokens: response.usage?.cacheWrite ?? 0, // secret-scan-ok: token count
    costUsd: response.usage?.cost?.total ?? 0,
  });

  return {
    text,
    stopReason: response.stopReason,
    inputTokens,
    outputTokens,
    summaryNotSmaller: outputTokens >= params.request.estimatedSourceInputTokens,
    budget,
  };
}
