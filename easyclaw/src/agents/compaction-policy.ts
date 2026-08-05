import {
  COMPACTOR_HEADROOM_TOKENS,
  DEFAULT_CHECKPOINT_OUTPUT_ALLOWANCE_TOKENS,
  MINIMUM_REPLY_HEADROOM_TOKENS,
} from "./compaction-boundaries.js";

export {
  DEFAULT_CHECKPOINT_OUTPUT_ALLOWANCE_TOKENS,
  MINIMUM_REPLY_HEADROOM_TOKENS,
} from "./compaction-boundaries.js";
export const DEFAULT_REPORT_OUTPUT_ALLOWANCE_TOKENS = 15_000;
export const COMPACTOR_OUTPUT_FRAMING_ALLOWANCE_TOKENS = 64;
export const MIN_COMPACTOR_SOURCE_INPUT_RATIO = 0.2;

export const COMPACTION_MECHANISMS = [
  "local_easy",
  "manual",
  "overflow_recovery",
  "openai_server",
] as const;

export type CompactionMechanism = (typeof COMPACTION_MECHANISMS)[number];

export type CompactionPolicyFailureReason =
  | "no_real_history"
  | "keep_recent_consumed_history"
  | "base_prompt_exceeds_model_window"
  | "newest_turn_exceeds_model_window"
  | "summary_request_overflow";

export type CompactionImpossibleFitReason = Extract<
  CompactionPolicyFailureReason,
  "base_prompt_exceeds_model_window" | "newest_turn_exceeds_model_window"
>;

export function isCompactionImpossibleFitReason(
  value: unknown,
): value is CompactionImpossibleFitReason {
  return (
    value === "base_prompt_exceeds_model_window" || value === "newest_turn_exceeds_model_window"
  );
}

export type CompactionClamp = {
  field:
    | "reserveTokens"
    | "keepRecentTokens"
    | "checkpointOutputAllowanceTokens"
    | "reportOutputAllowanceTokens"
    | "compactablePrefixTokens";
  configured: number;
  effective: number;
  reason: string;
};

export type CompactableTurnSpan = {
  /** Stable caller-owned identity for diagnostics and exact cut hand-off. */
  turnId: string;
  /** Estimated tokens for this whole raw branch span. */
  tokens: number;
  /** False while the span is an open user/tool-loop turn. Open spans are never compacted. */
  complete: boolean;
};

export type CompactionTurnCut = {
  throughTurnIndex: number;
  throughTurnId: string;
  compactedTurns: number;
  compactedTokens: number;
  retainedTurns: number;
  retainedTokens: number;
};

export type CompactionPolicyDiagnostics = {
  contextWindowTokens: number;
  observedContextTokens?: number;
  immutablePromptTokens: number;
  immutablePromptSource: "caller" | "observed_minus_transcript";
  compactableTranscriptTokens: number;
  configuredReserveTokens: number;
  effectiveReserveTokens: number;
  configuredKeepRecentTokens: number;
  effectiveKeepRecentTokens: number;
  compactablePrefixTokens: number;
  minimumReplyHeadroomTokens: number;
  clamps: CompactionClamp[];
  cut?: CompactionTurnCut;
};

export type CompactionPolicyResult =
  | ({ ok: true } & CompactionPolicyDiagnostics & { cut: CompactionTurnCut })
  | ({ ok: false; reason: CompactionPolicyFailureReason } & CompactionPolicyDiagnostics);

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function nonNegativeInteger(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function pushClamp(params: {
  clamps: CompactionClamp[];
  field: CompactionClamp["field"];
  configured: number;
  effective: number;
  reason: string;
}): void {
  if (params.configured === params.effective) {
    return;
  }
  params.clamps.push({
    field: params.field,
    configured: params.configured,
    effective: params.effective,
    reason: params.reason,
  });
}

function normalizeTurns(turns: readonly CompactableTurnSpan[]): CompactableTurnSpan[] {
  return turns
    .map((turn) => ({
      turnId: turn.turnId,
      tokens: nonNegativeInteger(turn.tokens),
      complete: turn.complete === true,
    }))
    .filter((turn) => turn.turnId.length > 0 && turn.tokens > 0);
}

function selectCompleteTurnSuffix(params: {
  turns: readonly CompactableTurnSpan[];
  protectedSuffixStartIndex: number;
  keepTargetTokens: number;
  maximumRetainedTokens: number;
  /**
   * Retention the caller REQUIRES, as opposed to the amount it prefers. The
   * compactor budget floor lives here: keeping more recent history is the only
   * lever that shrinks the compactable prefix, and it has to outrank the early
   * return below or it is silently discarded.
   */
  minimumRetainedTokens?: number;
  force: boolean;
}): { retainedTurns: number; retainedTokens: number } {
  let retainedTurns = params.turns.length - params.protectedSuffixStartIndex;
  let retainedTokens = params.turns // secret-scan-ok
    .slice(params.protectedSuffixStartIndex)
    .reduce((sum, turn) => sum + turn.tokens, 0);
  const hasIncompleteSuffix = params.turns.some((turn) => !turn.complete);

  const minimumRetainedTokens = Math.max(0, Math.floor(params.minimumRetainedTokens ?? 0));
  const pinnedToProtectedSuffix = params.force || hasIncompleteSuffix;

  // A live user/tool-loop suffix is the exact verbatim continuation boundary,
  // so the retained target is normally pinned to it: expanding for preference
  // would move the cut and hide it.
  //
  // A REQUIRED minimum is different and must still be honoured. Retaining more
  // keeps that suffix intact and adds whole completed turns in front of it, so
  // the continuation boundary survives either way. Without this the compactor
  // budget floor is discarded exactly when it matters, on a session with an
  // open trailing turn. Live 2026-08-05: the floor was computed, logged, and
  // thrown away here, leaving the prefix at 231,158 against a 187,667 budget.
  if (pinnedToProtectedSuffix && retainedTokens >= minimumRetainedTokens) {
    return { retainedTurns, retainedTokens };
  }

  const expansionTarget = pinnedToProtectedSuffix
    ? minimumRetainedTokens
    : Math.max(params.keepTargetTokens, minimumRetainedTokens);

  for (let index = params.protectedSuffixStartIndex - 1; index >= 0; index -= 1) {
    const candidateTokens = params.turns[index]?.tokens ?? 0;
    const wouldExceedTarget = retainedTokens + candidateTokens > expansionTarget;
    const wouldExceedMaximum = retainedTokens + candidateTokens > params.maximumRetainedTokens;
    if (wouldExceedMaximum) {
      break;
    }
    // Overshooting the target is allowed only while still under a REQUIRED
    // floor: stopping short of it leaves a prefix the compactor cannot accept.
    if (wouldExceedTarget && retainedTokens >= minimumRetainedTokens) {
      break;
    }
    retainedTokens += candidateTokens;
    retainedTurns += 1;
    if (pinnedToProtectedSuffix && retainedTokens >= minimumRetainedTokens) {
      break;
    }
  }

  return { retainedTurns, retainedTokens };
}

export function resolveCompactionPolicy(params: {
  contextWindowTokens: number;
  configuredReserveTokens: number;
  configuredKeepRecentTokens: number;
  /** Caller estimate. Observed-minus-transcript refines it when a larger observation exists. */
  immutablePromptTokens: number;
  observedContextTokens?: number;
  /** Oldest to newest raw branch turns. Incomplete spans form a protected verbatim suffix. */
  compactableTurns: readonly CompactableTurnSpan[];
  /**
   * What ONE compactor request can carry as source, in the same tokens as
   * `compactableTurns`.
   *
   * Without this the policy can select a prefix larger than the compactor is
   * able to accept, which the compactor then rejects at preflight. That is not
   * recoverable: nothing tells the policy its choice was impossible, so the
   * next attempt makes the identical one. Live on 2026-08-05, a 230,447-token
   * prefix against a 187,223-token budget failed in 76ms, every time, forever.
   *
   * Omit it to keep the previous behaviour exactly.
   */
  compactorInputBudgetTokens?: number;
  /** Overflow recovery may reduce the keep preference to the newest complete turn. */
  force: boolean;
  minimumReplyHeadroomTokens?: number;
}): CompactionPolicyResult {
  const contextWindowTokens = positiveInteger(params.contextWindowTokens, 1);
  const configuredReserveTokens = positiveInteger(params.configuredReserveTokens, 1);
  const configuredKeepRecentTokens = positiveInteger(params.configuredKeepRecentTokens, 1);
  const turns = normalizeTurns(params.compactableTurns);
  const compactableTranscriptTokens = turns.reduce((sum, turn) => sum + turn.tokens, 0);
  const observedContextTokens =
    typeof params.observedContextTokens === "number" &&
    Number.isFinite(params.observedContextTokens) &&
    params.observedContextTokens > 0
      ? Math.floor(params.observedContextTokens)
      : undefined;
  const callerImmutablePromptTokens = nonNegativeInteger(params.immutablePromptTokens);
  const observedImmutablePromptTokens =
    observedContextTokens === undefined
      ? undefined
      : Math.max(0, observedContextTokens - compactableTranscriptTokens);
  const useObservedImmutablePrompt =
    observedImmutablePromptTokens !== undefined &&
    observedImmutablePromptTokens > callerImmutablePromptTokens;
  const immutablePromptTokens = useObservedImmutablePrompt
    ? observedImmutablePromptTokens
    : callerImmutablePromptTokens;
  const immutablePromptSource = useObservedImmutablePrompt
    ? ("observed_minus_transcript" as const)
    : ("caller" as const);
  const minimumReplyHeadroomTokens = Math.min(
    Math.max(1, positiveInteger(params.minimumReplyHeadroomTokens, MINIMUM_REPLY_HEADROOM_TOKENS)),
    Math.max(1, contextWindowTokens - 1),
  );
  const clamps: CompactionClamp[] = [];
  const availableAfterBasePrompt = contextWindowTokens - immutablePromptTokens;
  const maximumReserveWithoutHistory = Math.max(0, availableAfterBasePrompt);
  const preliminaryReserveTokens = Math.min(
    Math.max(configuredReserveTokens, minimumReplyHeadroomTokens),
    maximumReserveWithoutHistory,
  );
  pushClamp({
    clamps,
    field: "reserveTokens",
    configured: configuredReserveTokens,
    effective: preliminaryReserveTokens,
    reason:
      configuredReserveTokens < minimumReplyHeadroomTokens
        ? "minimum_reply_headroom"
        : "model_relative_history_fit",
  });

  const baseDiagnostics = {
    contextWindowTokens,
    ...(observedContextTokens !== undefined ? { observedContextTokens } : {}),
    immutablePromptTokens,
    immutablePromptSource,
    compactableTranscriptTokens,
    configuredReserveTokens,
    configuredKeepRecentTokens,
    minimumReplyHeadroomTokens,
    clamps,
  };

  // Mandatory-prompt fit takes precedence over history shape so callers do not retry futilely.
  if (availableAfterBasePrompt <= minimumReplyHeadroomTokens) {
    pushClamp({
      clamps,
      field: "keepRecentTokens",
      configured: configuredKeepRecentTokens,
      effective: 0,
      reason: "base_prompt_exceeds_model_window",
    });
    return {
      ok: false,
      reason: "base_prompt_exceeds_model_window",
      ...baseDiagnostics,
      effectiveReserveTokens: preliminaryReserveTokens,
      effectiveKeepRecentTokens: 0,
      compactablePrefixTokens: 0,
    };
  }

  const firstIncompleteTurnIndex = turns.findIndex((turn) => !turn.complete);
  const protectedSuffixStartIndex =
    firstIncompleteTurnIndex >= 0 ? firstIncompleteTurnIndex : Math.max(0, turns.length - 1);
  const protectedSuffixTokens = turns
    .slice(protectedSuffixStartIndex)
    .reduce((sum, turn) => sum + turn.tokens, 0);
  const maximumRetainedTokens = availableAfterBasePrompt - minimumReplyHeadroomTokens; // secret-scan-ok

  // Check the mandatory verbatim suffix before history shape. A first turn that
  // cannot fit is an impossible-fit outcome, not a retryable no-history skip.
  if (protectedSuffixTokens > maximumRetainedTokens) {
    pushClamp({
      clamps,
      field: "keepRecentTokens",
      configured: configuredKeepRecentTokens,
      effective: protectedSuffixTokens,
      reason: "newest_turn_atomicity",
    });
    return {
      ok: false,
      reason: "newest_turn_exceeds_model_window",
      ...baseDiagnostics,
      effectiveReserveTokens: minimumReplyHeadroomTokens, // secret-scan-ok
      effectiveKeepRecentTokens: protectedSuffixTokens, // secret-scan-ok
      compactablePrefixTokens: 0,
    };
  }

  if (protectedSuffixStartIndex <= 0) {
    const retainedTokens = compactableTranscriptTokens; // secret-scan-ok
    pushClamp({
      clamps,
      field: "keepRecentTokens",
      configured: configuredKeepRecentTokens,
      effective: retainedTokens,
      reason: "no_real_history",
    });
    return {
      ok: false,
      reason: "no_real_history",
      ...baseDiagnostics,
      effectiveReserveTokens: preliminaryReserveTokens, // secret-scan-ok
      effectiveKeepRecentTokens: retainedTokens, // secret-scan-ok
      compactablePrefixTokens: 0,
    };
  }

  const maximumReserveTokens = availableAfterBasePrompt - protectedSuffixTokens; // secret-scan-ok
  const effectiveReserveTokens = Math.min(
    Math.max(configuredReserveTokens, minimumReplyHeadroomTokens),
    maximumReserveTokens,
  );
  if (effectiveReserveTokens !== preliminaryReserveTokens) {
    const preliminaryClampIndex = clamps.findIndex((clamp) => clamp.field === "reserveTokens");
    if (preliminaryClampIndex >= 0) {
      clamps.splice(preliminaryClampIndex, 1);
    }
    pushClamp({
      clamps,
      field: "reserveTokens",
      configured: configuredReserveTokens,
      effective: effectiveReserveTokens,
      reason:
        configuredReserveTokens < minimumReplyHeadroomTokens
          ? "minimum_reply_headroom"
          : "newest_turn_atomicity",
    });
  }

  const usableHistoryTokens = availableAfterBasePrompt - effectiveReserveTokens;
  const preferredKeepTokens = Math.max(
    protectedSuffixTokens,
    Math.min(configuredKeepRecentTokens, usableHistoryTokens),
  );
  // Never select more source than one compactor request can carry. The lever is
  // the RETAINED suffix: keeping more recent history shrinks the prefix, and
  // routing it through keepTargetTokens means selectCompleteTurnSuffix still
  // lands the cut on a complete turn boundary, so turn atomicity is preserved
  // for free rather than re-implemented here.
  //
  // A thread too large for one pass therefore compacts over several, each one
  // reductive, instead of failing outright. That is slower and finite; the
  // alternative is a user who cannot continue without changing model.
  const compactorInputBudgetTokens = nonNegativeInteger(params.compactorInputBudgetTokens); // secret-scan-ok -- token count
  const budgetKeepTokens =
    compactorInputBudgetTokens > 0
      ? Math.max(0, compactableTranscriptTokens - compactorInputBudgetTokens)
      : 0;
  const keepTargetTokens = Math.max(preferredKeepTokens, budgetKeepTokens); // secret-scan-ok -- token count
  const selectedSuffix = selectCompleteTurnSuffix({
    turns,
    protectedSuffixStartIndex,
    keepTargetTokens,
    maximumRetainedTokens: usableHistoryTokens,
    minimumRetainedTokens: budgetKeepTokens, // secret-scan-ok -- token count
    force: params.force,
  });
  const effectiveKeepRecentTokens = selectedSuffix.retainedTokens;
  // Reported from what selection ACTUALLY did, never from what was asked for.
  // The first cut of this clamp logged the requested reduction while the
  // selector discarded it, so the diagnostic asserted a shrink that never
  // happened -- worse than no clamp, because it reads as working.
  if (budgetKeepTokens > preferredKeepTokens) {
    pushClamp({
      clamps,
      field: "compactablePrefixTokens",
      configured: compactableTranscriptTokens - preferredKeepTokens,
      effective: compactableTranscriptTokens - effectiveKeepRecentTokens,
      reason:
        effectiveKeepRecentTokens >= budgetKeepTokens
          ? "compactor_input_budget"
          : "compactor_input_budget_unmet",
    });
  }
  pushClamp({
    clamps,
    field: "keepRecentTokens",
    configured: configuredKeepRecentTokens,
    effective: effectiveKeepRecentTokens,
    reason:
      firstIncompleteTurnIndex >= 0
        ? "protected_incomplete_turn_suffix"
        : params.force
          ? "forced_safe_complete_turn_prefix"
          : "complete_turn_boundary",
  });

  const compactedTurns = turns.length - selectedSuffix.retainedTurns;
  const compactablePrefixTokens = compactableTranscriptTokens - effectiveKeepRecentTokens;
  if (compactedTurns <= 0 || compactablePrefixTokens <= 0) {
    return {
      ok: false,
      reason: "keep_recent_consumed_history",
      ...baseDiagnostics,
      effectiveReserveTokens,
      effectiveKeepRecentTokens,
      compactablePrefixTokens: 0,
    };
  }

  const throughTurnIndex = compactedTurns - 1;
  const throughTurnId = turns[throughTurnIndex]?.turnId;
  if (!throughTurnId) {
    return {
      ok: false,
      reason: "no_real_history",
      ...baseDiagnostics,
      effectiveReserveTokens,
      effectiveKeepRecentTokens,
      compactablePrefixTokens: 0,
    };
  }
  const cut: CompactionTurnCut = {
    throughTurnIndex,
    throughTurnId,
    compactedTurns,
    compactedTokens: compactablePrefixTokens,
    retainedTurns: selectedSuffix.retainedTurns,
    retainedTokens: effectiveKeepRecentTokens,
  };

  return {
    ok: true,
    ...baseDiagnostics,
    effectiveReserveTokens,
    effectiveKeepRecentTokens,
    compactablePrefixTokens,
    cut,
  };
}

export type CompactorInputBudgetResult =
  | {
      ok: true;
      contextWindowTokens: number;
      providerContractTokens: number;
      providerMaxOutputTokens: number;
      fixedInputTokens: number;
      inputBudgetTokens: number;
      /** Hard provider/context output ceiling, distinct from the soft summary target. */
      physicalOutputLimitTokens: number;
      checkpointOutputAllowanceTokens: number;
      reportOutputAllowanceTokens: number;
      outputFramingAllowanceTokens: typeof COMPACTOR_OUTPUT_FRAMING_ALLOWANCE_TOKENS;
      headroomTokens: typeof COMPACTOR_HEADROOM_TOKENS;
      clamps: CompactionClamp[];
    }
  | {
      ok: false;
      reason: "summary_request_overflow";
      contextWindowTokens: number;
      providerContractTokens: number;
      providerMaxOutputTokens: number;
      fixedInputTokens: number;
      inputBudgetTokens: 0;
      /** Hard provider/context output ceiling, distinct from the soft summary target. */
      physicalOutputLimitTokens: number;
      checkpointOutputAllowanceTokens: number;
      reportOutputAllowanceTokens: number;
      outputFramingAllowanceTokens: typeof COMPACTOR_OUTPUT_FRAMING_ALLOWANCE_TOKENS;
      headroomTokens: typeof COMPACTOR_HEADROOM_TOKENS;
      clamps: CompactionClamp[];
    };

export function resolveCompactorInputBudget(params: {
  contextWindowTokens: number;
  /** Combined request contract when it is lower than the model's advertised window. */
  providerInputAllowanceTokens?: number;
  /** Provider/model output cap. */
  providerMaxOutputTokens?: number;
  fixedInputTokens: number;
  checkpointOutputAllowanceTokens?: number;
  reportOutputAllowanceTokens?: number;
}): CompactorInputBudgetResult {
  const contextWindowTokens = positiveInteger(params.contextWindowTokens, 1);
  const providerContractTokens = Math.min(
    contextWindowTokens,
    positiveInteger(params.providerInputAllowanceTokens, contextWindowTokens),
  );
  const providerMaxOutputTokens = positiveInteger(
    params.providerMaxOutputTokens,
    providerContractTokens,
  );
  const fixedInputTokens = nonNegativeInteger(params.fixedInputTokens);
  const configuredCheckpoint = positiveInteger(
    params.checkpointOutputAllowanceTokens,
    DEFAULT_CHECKPOINT_OUTPUT_ALLOWANCE_TOKENS,
  );
  // New compactions produce one native summary. Keep the field in this internal
  // result temporarily so older callers and diagnostics remain source-compatible.
  const configuredReport = 0;
  const headroomTokens = COMPACTOR_HEADROOM_TOKENS;
  const outputFramingAllowanceTokens = COMPACTOR_OUTPUT_FRAMING_ALLOWANCE_TOKENS; // secret-scan-ok: token budget
  const minimumSourceInputTokens = Math.max(
    1,
    Math.floor(providerContractTokens * MIN_COMPACTOR_SOURCE_INPUT_RATIO),
  );
  const physicalOutputLimitTokens = Math.min(
    providerMaxOutputTokens,
    Math.max(
      0,
      providerContractTokens - headroomTokens - fixedInputTokens - minimumSourceInputTokens,
    ),
  );
  const clamps: CompactionClamp[] = [];

  const maximumOutputs = physicalOutputLimitTokens - outputFramingAllowanceTokens;
  if (maximumOutputs < 1) {
    return {
      ok: false,
      reason: "summary_request_overflow",
      contextWindowTokens,
      providerContractTokens,
      providerMaxOutputTokens,
      fixedInputTokens,
      inputBudgetTokens: 0,
      physicalOutputLimitTokens,
      checkpointOutputAllowanceTokens: 1,
      reportOutputAllowanceTokens: 0,
      outputFramingAllowanceTokens,
      headroomTokens,
      clamps,
    };
  }

  const configuredOutputs = configuredCheckpoint + configuredReport;
  const outputScale = configuredOutputs > maximumOutputs ? maximumOutputs / configuredOutputs : 1;
  let checkpointOutputAllowanceTokens = Math.max(1, Math.floor(configuredCheckpoint * outputScale));
  const reportOutputAllowanceTokens = 0;
  while (checkpointOutputAllowanceTokens + reportOutputAllowanceTokens > maximumOutputs) {
    checkpointOutputAllowanceTokens -= 1;
  }
  pushClamp({
    clamps,
    field: "checkpointOutputAllowanceTokens",
    configured: configuredCheckpoint,
    effective: checkpointOutputAllowanceTokens,
    reason: "provider_output_contract",
  });
  const inputBudgetTokens =
    providerContractTokens -
    fixedInputTokens -
    checkpointOutputAllowanceTokens -
    reportOutputAllowanceTokens -
    outputFramingAllowanceTokens -
    headroomTokens;
  if (inputBudgetTokens <= 0) {
    return {
      ok: false,
      reason: "summary_request_overflow",
      contextWindowTokens,
      providerContractTokens,
      providerMaxOutputTokens,
      fixedInputTokens,
      inputBudgetTokens: 0,
      physicalOutputLimitTokens,
      checkpointOutputAllowanceTokens,
      reportOutputAllowanceTokens,
      outputFramingAllowanceTokens,
      headroomTokens,
      clamps,
    };
  }

  return {
    ok: true,
    contextWindowTokens,
    providerContractTokens,
    providerMaxOutputTokens,
    fixedInputTokens,
    inputBudgetTokens,
    physicalOutputLimitTokens,
    checkpointOutputAllowanceTokens,
    reportOutputAllowanceTokens,
    outputFramingAllowanceTokens,
    headroomTokens,
    clamps,
  };
}
