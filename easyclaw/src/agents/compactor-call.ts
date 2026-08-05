import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  ProviderHeaders,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { retryAsync } from "../infra/retry.js";
import { resolveCompactorInputBudget } from "./compaction-policy.js";
import { completeSimple } from "./pi-api-registry.js";
import { curatedTokenizerFamily } from "../catalog/curated-models.js";
import { isLikelyContextOverflowError } from "./pi-embedded-helpers.js";
import { recordCalibrationObservation } from "../sessions/tokenizer-calibration.js";
import { extractAssistantText } from "./pi-embedded-utils.js";

export type EasyCompactorRequest = {
  systemPrompt: string;
  userMessage: string;
  estimatedFixedInputTokens: number;
  estimatedSourceInputTokens: number;
};

export function buildEasyCompactorRequest(params: {
  systemInstruction: string;
  instructionBlocks?: readonly string[];
  userEnvelope: string;
  estimatedFixedInputTokens: number;
  estimatedSourceInputTokens: number;
}): EasyCompactorRequest {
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

export type EasyCompactorCallResult = {
  text: string;
  inputTokens: number;
  outputTokens: number;
  summaryNotSmaller: boolean;
  budget: Extract<ReturnType<typeof resolveCompactorInputBudget>, { ok: true }>;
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

export async function runEasyCompactorCall(params: {
  request: EasyCompactorRequest;
  model: Model<Api>;
  apiKey?: string;
  headers?: ProviderHeaders;
  signal: AbortSignal;
  contextWindowTokens: number;
  providerInputAllowanceTokens?: number;
  checkpointOutputAllowanceTokens?: number;
  reportOutputAllowanceTokens?: number;
  complete?: CompleteSimpleLike;
}): Promise<EasyCompactorCallResult> {
  const budget = resolveCompactorInputBudget({
    contextWindowTokens: params.contextWindowTokens,
    providerInputAllowanceTokens: params.providerInputAllowanceTokens,
    providerMaxOutputTokens: params.model.maxTokens,
    fixedInputTokens: params.request.estimatedFixedInputTokens,
    checkpointOutputAllowanceTokens: params.checkpointOutputAllowanceTokens,
    reportOutputAllowanceTokens: params.reportOutputAllowanceTokens,
  });
  if (!budget.ok || params.request.estimatedSourceInputTokens > budget.inputBudgetTokens) {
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
  const requestOutputLimitTokens = Math.min(
    budget.physicalOutputLimitTokens,
    Math.max(
      1,
      budget.providerContractTokens -
        budget.fixedInputTokens -
        params.request.estimatedSourceInputTokens -
        budget.headroomTokens,
    ),
  );
  let response: AssistantMessage;
  try {
    response = await retryAsync(
      () =>
        invoke(params.model, context, {
          apiKey: params.apiKey,
          headers: params.headers,
          signal: params.signal,
          maxTokens: requestOutputLimitTokens, // secret-scan-ok -- provider output limit
          maxRetries: 0,
          reasoning: "minimal",
        }),
      {
        attempts: 3,
        minDelayMs: 500,
        maxDelayMs: 5_000,
        jitter: 0.2,
        label: "compaction/one-shot",
        shouldRetry: (error) =>
          !isAbortError(error) && !isLikelyContextOverflowError(errorText(error)),
      },
    );
  } catch (error) {
    if (isLikelyContextOverflowError(errorText(error))) {
      throw new SummaryRequestOverflowError(errorText(error), "provider", { cause: error });
    }
    throw error;
  }

  if (response.stopReason === "error" || response.stopReason === "aborted") {
    const message = response.errorMessage || `Compactor stopped with ${response.stopReason}.`;
    if (isLikelyContextOverflowError(message)) {
      throw new SummaryRequestOverflowError(message, "provider");
    }
    throw new Error(message);
  }
  const text = extractAssistantText(response).trim();
  if (!text) {
    throw new Error("Compactor returned an empty summary.");
  }
  const inputTokens = Math.max(
    0,
    response.usage?.input ??
      params.request.estimatedFixedInputTokens + params.request.estimatedSourceInputTokens,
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
  return {
    text,
    inputTokens,
    outputTokens,
    summaryNotSmaller: outputTokens >= params.request.estimatedSourceInputTokens,
    budget,
  };
}
