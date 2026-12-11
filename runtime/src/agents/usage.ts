export type UsageLike = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
  // Common alternates across providers/SDKs.
  inputTokens?: number;
  outputTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  // Anthropic ephemeral prompt-cache write split (5m vs 1h TTL tiers).
  cache_creation?: {
    ephemeral_5m_input_tokens?: number;
    ephemeral_1h_input_tokens?: number;
  };
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  // Moonshot/Kimi uses cached_tokens for cache read count (explicit caching API).
  cached_tokens?: number;
  // OpenAI-compatible providers expose automatic prefix caching in token-detail objects.
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  // Some agents/logs emit alternate naming.
  totalTokens?: number;
  total_tokens?: number;
  cache_read?: number;
  cache_write?: number;
};

export type NormalizedUsage = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Optional split of `cacheWrite` attributed to 5-minute ephemeral cache writes. */
  cacheWrite5m?: number;
  /** Optional split of `cacheWrite` attributed to 1-hour ephemeral cache writes. */
  cacheWrite1h?: number;
  total?: number;
};

export type AssistantUsageSnapshot = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
};

export function makeZeroUsageSnapshot(): AssistantUsageSnapshot {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };
}

const asFiniteNumber = (value: unknown): number | undefined => {
  if (typeof value !== "number") {
    return undefined;
  }
  if (!Number.isFinite(value)) {
    return undefined;
  }
  return value;
};

/** Output missing from the final provider prompt snapshot, or undefined without a final call. */
export function deriveLastCallOutputTokens(usage?: Pick<NormalizedUsage, "output"> | null): number | undefined {
  if (!usage) {
    return undefined;
  }
  const output = asFiniteNumber(usage.output);
  return output === undefined || output < 0 ? undefined : Math.floor(output);
}

export function hasNonzeroUsage(usage?: NormalizedUsage | null): usage is NormalizedUsage {
  if (!usage) {
    return false;
  }
  return [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.total].some(
    (v) => typeof v === "number" && Number.isFinite(v) && v > 0,
  );
}

export function normalizeUsage(raw?: UsageLike | null): NormalizedUsage | undefined {
  if (!raw) {
    return undefined;
  }

  const rawInput = asFiniteNumber(
    raw.input ?? raw.inputTokens ?? raw.input_tokens ?? raw.promptTokens ?? raw.prompt_tokens,
  );
  // Raw OpenAI Responses and Chat Completions usage reports input/prompt tokens
  // inclusively. Normalise those nested-detail shapes into mutually exclusive
  // input, cache-read and cache-write buckets. Pi's flat input/inputTokens shape
  // is already exclusive, so it must not be adjusted again.
  const openAiInputDetails =
    raw.input === undefined && raw.inputTokens === undefined && raw.input_tokens !== undefined
      ? raw.input_tokens_details
      : raw.input === undefined &&
          raw.inputTokens === undefined &&
          raw.input_tokens === undefined &&
          raw.promptTokens === undefined &&
          raw.prompt_tokens !== undefined
        ? raw.prompt_tokens_details
        : undefined;
  const inclusiveCacheRead = asFiniteNumber(openAiInputDetails?.cached_tokens) ?? 0;
  const inclusiveCacheWrite = asFiniteNumber(openAiInputDetails?.cache_write_tokens) ?? 0;
  // Some providers pre-subtract cache tokens upstream and can produce a
  // negative remainder. Clamp all normalised input values to zero.
  const input = rawInput === undefined ? undefined : Math.max(0, rawInput - inclusiveCacheRead - inclusiveCacheWrite);
  const output = asFiniteNumber(
    raw.output ?? raw.outputTokens ?? raw.output_tokens ?? raw.completionTokens ?? raw.completion_tokens,
  );
  const cacheRead = asFiniteNumber(
    raw.cacheRead ??
      raw.cache_read ??
      raw.cache_read_input_tokens ??
      raw.cached_tokens ??
      raw.prompt_tokens_details?.cached_tokens ??
      raw.input_tokens_details?.cached_tokens,
  );
  const cacheWrite5m = asFiniteNumber(raw.cacheWrite5m ?? raw.cache_creation?.ephemeral_5m_input_tokens);
  const cacheWrite1h = asFiniteNumber(raw.cacheWrite1h ?? raw.cache_creation?.ephemeral_1h_input_tokens);
  const rawCacheWrite = asFiniteNumber(
    raw.cacheWrite ??
      raw.cache_write ??
      raw.cache_creation_input_tokens ??
      raw.prompt_tokens_details?.cache_write_tokens ??
      raw.input_tokens_details?.cache_write_tokens,
  );
  const cacheWrite =
    rawCacheWrite !== undefined
      ? rawCacheWrite
      : cacheWrite5m !== undefined || cacheWrite1h !== undefined
        ? (cacheWrite5m ?? 0) + (cacheWrite1h ?? 0)
        : undefined;
  const total = asFiniteNumber(raw.total ?? raw.totalTokens ?? raw.total_tokens);

  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined &&
    total === undefined
  ) {
    return undefined;
  }

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(cacheWrite5m !== undefined ? { cacheWrite5m } : {}),
    ...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
    total,
  };
}

export function derivePromptTokens(usage?: {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
}): number | undefined {
  if (!usage) {
    return undefined;
  }
  const input = normalizeOptionalUsageTokenCount(usage.input) ?? 0;
  const cacheRead = normalizeOptionalUsageTokenCount(usage.cacheRead) ?? 0;
  const cacheWrite = normalizeOptionalUsageTokenCount(usage.cacheWrite) ?? 0;
  const sum = Math.min(Number.MAX_SAFE_INTEGER, input + cacheRead + cacheWrite);
  return sum > 0 ? sum : undefined;
}

export function deriveSessionTotalTokens(params: {
  usage?: {
    input?: number;
    output?: number;
    total?: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
  contextTokens?: number;
  promptTokens?: number;
}): number | undefined {
  const promptOverride = params.promptTokens;
  const hasPromptOverride = typeof promptOverride === "number" && Number.isFinite(promptOverride) && promptOverride > 0;

  const usage = params.usage;
  if (!usage && !hasPromptOverride) {
    return undefined;
  }

  // NOTE: SessionEntry.totalTokens is used as a prompt/context snapshot.
  // It intentionally excludes completion/output tokens.
  const promptTokens = hasPromptOverride
    ? promptOverride
    : derivePromptTokens({
        input: usage?.input,
        cacheRead: usage?.cacheRead,
        cacheWrite: usage?.cacheWrite,
      });

  if (!(typeof promptTokens === "number") || !Number.isFinite(promptTokens) || promptTokens <= 0) {
    return undefined;
  }

  // Keep this value unclamped; display layers are responsible for capping
  // percentages for terminal output.
  return promptTokens;
}

export type SessionTokenUsageSnapshot = {
  inputTokens?: number;
  outputTokens?: number;
  lastCallOutputTokens?: number;
  totalTokens?: number;
  totalTokensFresh: boolean;
  cacheRead?: number;
  cacheWrite?: number;
  /**
   * The provider/model pair that produced this snapshot. Token counts do not
   * transfer across tokenizer families, so a stored number without its own
   * provenance cannot be validated against a target model.
   */
  usageModelProvider?: string;
  usageModel?: string;
  /**
   * The account that produced this snapshot was on a plan, so the run was
   * priced at zero; a later estimate from these counts passes it on.
   */
  usageAccountPlan?: true;
};

function normalizeOptionalUsageTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value))
    : undefined;
}

function isSyntheticZeroUsage(usage?: NormalizedUsage | null): boolean {
  if (!usage) {
    return false;
  }
  const values = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.total].filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v),
  );
  return values.length > 0 && values.every((v) => v === 0);
}

/** Build one safe persisted snapshot from accumulated and final-call telemetry. */
export function deriveSessionTokenUsageSnapshot(params: {
  usage?: NormalizedUsage | null;
  lastCallUsage?: NormalizedUsage | null;
  promptTokens?: number;
  contextTokens?: number;
  /**
   * The model that produced this telemetry. Stamped onto the snapshot so a
   * later fit check can tell whether the number is valid for the model it is
   * about to be compared against. Callers already hold it: this is the model
   * the run actually used, not the session's current selection.
   */
  measuredOn?: { provider?: string; model?: string; accountPlan?: boolean };
}): SessionTokenUsageSnapshot | undefined {
  const hasAccumulatedUsage = hasNonzeroUsage(params.usage);
  const accumulatedPromptTokens = derivePromptTokens(params.usage ?? undefined);
  const lastCallIsSyntheticZero = isSyntheticZeroUsage(params.lastCallUsage);
  const effectiveLastCallUsage = lastCallIsSyntheticZero ? undefined : params.lastCallUsage;
  const finalPromptTokens = derivePromptTokens(effectiveLastCallUsage ?? undefined); // secret-scan-ok -- token count
  const finalOutputTokens = deriveLastCallOutputTokens(effectiveLastCallUsage);
  const accumulatedOutputTokens = normalizeOptionalUsageTokenCount(params.usage?.output);
  const hasPromptOverride =
    typeof params.promptTokens === "number" && Number.isFinite(params.promptTokens) && params.promptTokens > 0;
  // Pi can persist internal pre-call control flow as a synthetic assistant
  // error with an all-zero usage object. That is not a provider completion and
  // must not replace the last real provider measurement on the session --
  // even when earlier sub-calls in the same run accumulated multi-call usage,
  // where falling back to accumulated `usage` would persist N-fold `cacheRead`
  // totals with `totalTokensFresh: false` and poison future context fit.
  if (lastCallIsSyntheticZero && !hasPromptOverride) {
    return undefined;
  }
  if (!hasAccumulatedUsage && finalPromptTokens === undefined && finalOutputTokens === 0 && !hasPromptOverride) {
    return undefined;
  }
  if (
    !hasAccumulatedUsage &&
    finalPromptTokens === undefined &&
    finalOutputTokens === undefined &&
    !hasPromptOverride
  ) {
    return undefined;
  }

  const promptUsage =
    finalPromptTokens !== undefined ? effectiveLastCallUsage : hasAccumulatedUsage ? params.usage : undefined;
  const hasFreshContextSnapshot = finalPromptTokens !== undefined || hasPromptOverride;
  const promptOccupancyUnknown = !hasFreshContextSnapshot && accumulatedPromptTokens === undefined;
  const completionOccupancyUnknown =
    finalOutputTokens === undefined && (effectiveLastCallUsage != null || accumulatedOutputTokens === undefined);
  const occupancyUnknown = promptOccupancyUnknown || completionOccupancyUnknown;
  const totalTokens =
    !occupancyUnknown && hasFreshContextSnapshot
      ? deriveSessionTotalTokens({
          usage: promptUsage ?? undefined,
          contextTokens: params.contextTokens,
          promptTokens: params.promptTokens,
        })
      : undefined;

  // Incomplete final-call telemetry cannot be repaired from an aggregate: the
  // missing completion may be larger than every earlier completion. Force the
  // next admission through compaction instead of inventing an exact zero.
  return {
    inputTokens: occupancyUnknown
      ? Number.MAX_SAFE_INTEGER
      : hasAccumulatedUsage
        ? (normalizeOptionalUsageTokenCount(params.usage?.input) ?? 0)
        : normalizeOptionalUsageTokenCount(promptUsage?.input),
    outputTokens: accumulatedOutputTokens ?? finalOutputTokens,
    lastCallOutputTokens: finalOutputTokens,
    totalTokens,
    totalTokensFresh: totalTokens !== undefined,
    cacheRead: occupancyUnknown ? undefined : (normalizeOptionalUsageTokenCount(promptUsage?.cacheRead) ?? 0),
    cacheWrite: occupancyUnknown ? undefined : (normalizeOptionalUsageTokenCount(promptUsage?.cacheWrite) ?? 0),
    usageModelProvider: normalizeUsageModelField(params.measuredOn?.provider),
    usageModel: normalizeUsageModelField(params.measuredOn?.model),
    usageAccountPlan: params.measuredOn?.accountPlan === true ? true : undefined,
  };
}

function normalizeUsageModelField(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
