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
  /** One turn, with real content: no boundary to cut on, so only a split helps. */
  | "single_turn_requires_split"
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
  /** Whether the observed measurement was in the compacting model's currency and could refine the caller. */
  observedMeasurementTrusted?: boolean;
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
  force: boolean;
}): { retainedTurns: number; retainedTokens: number } {
  let retainedTurns = params.turns.length - params.protectedSuffixStartIndex;
  let retainedTokens = params.turns // secret-scan-ok
    .slice(params.protectedSuffixStartIndex)
    .reduce((sum, turn) => sum + turn.tokens, 0);
  const hasIncompleteSuffix = params.turns.some((turn) => !turn.complete);

  const pinnedToProtectedSuffix = params.force || hasIncompleteSuffix;

  // A live user/tool-loop suffix is the exact verbatim continuation boundary,
  // so the retained target is pinned to it: expanding for preference would move
  // the cut and hide it.
  if (pinnedToProtectedSuffix) {
    return { retainedTurns, retainedTokens };
  }

  for (let index = params.protectedSuffixStartIndex - 1; index >= 0; index -= 1) {
    const candidateTokens = params.turns[index]?.tokens ?? 0;
    const wouldExceedTarget = retainedTokens + candidateTokens > params.keepTargetTokens;
    const wouldExceedMaximum = retainedTokens + candidateTokens > params.maximumRetainedTokens;
    if (wouldExceedMaximum || wouldExceedTarget) {
      break;
    }
    retainedTokens += candidateTokens;
    retainedTurns += 1;
  }

  return { retainedTurns, retainedTokens };
}

export function resolveCompactionPolicy(params: {
  contextWindowTokens: number;
  configuredReserveTokens: number;
  configuredKeepRecentTokens: number;
  /** Caller estimate. Observed-minus-transcript refines it when a larger, TRUSTED observation exists. */
  immutablePromptTokens: number;
  observedContextTokens?: number;
  /**
   * Whether `observedContextTokens` was measured in the compacting model's
   * tokeniser family. `observed - transcript` is only a token count when both
   * sides share a currency; across a family boundary it inflated the
   * immutable prompt 4x on a prod tenant (planning/compaction/11). Absent
   * means trusted -- same-model compaction is the common case and the
   * refinement is legitimate there; never default this to false.
   */
  observedMeasurementTrusted?: boolean;
  /** Oldest to newest raw branch turns. Incomplete spans form a protected verbatim suffix. */
  compactableTurns: readonly CompactableTurnSpan[];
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
  const observedMeasurementTrusted = params.observedMeasurementTrusted !== false;
  const observedImmutablePromptTokens =
    observedContextTokens === undefined || !observedMeasurementTrusted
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
    ...(observedContextTokens !== undefined ? { observedMeasurementTrusted } : {}),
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

  // The mandatory verbatim suffix is THE NEWEST TURN, and only that.
  //
  // This used to be `turns.findIndex((turn) => !turn.complete)` -- the FIRST
  // incomplete turn anywhere in the branch -- on the assumption that only the
  // in-flight turn at the end can be incomplete. Real transcripts break that
  // assumption constantly: a turn is "incomplete" whenever its last assistant
  // message stopped on `toolUse`, which is exactly what happens when the
  // operator sends their next message while a tool call is still outstanding.
  // Ordinary steering, in other words.
  //
  // The cost was total. On a live customer session an interruption in turn 1 of
  // 84 protected all 83 turns after it: keepRecent resolved to 1,126,211 tokens
  // against a configured 5,000, the compactable prefix was 0, and every
  // compaction that session would ever attempt returned
  // `newest_turn_exceeds_model_window` in about 50ms. The condition could never
  // improve, so the thread was permanently stuck at 94% of its window.
  //
  // An interrupted turn in the middle of history is settled history: the
  // operator moved on, and its dangling toolUse is handled by
  // `repairToolUseResultPairing` like any other orphan. Only the turn currently
  // being served is un-summarisable, and that is always the last one.
  const protectedSuffixStartIndex = Math.max(0, turns.length - 1);
  const protectedSuffixTokens = turns
    .slice(protectedSuffixStartIndex)
    .reduce((sum, turn) => sum + turn.tokens, 0);
  // Whether the turn being served right now is still mid-tool-loop. Only used
  // to label the clamp; the protected suffix is the newest turn either way.
  const newestTurnInFlight = turns.length > 0 && turns[turns.length - 1]?.complete !== true;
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
    // One turn holding real content is NOT an empty history. Reporting it as
    // one sent a paused mid-turn tool loop down the "nothing to do" path, and
    // the loop could not resume: the run died with "Easy compaction could not
    // resume the paused tool loop: no_real_history". Name it for what it is so
    // the caller can hand the cut to pi, which can split a turn.
    const singleTurnWithContent = turns.length > 0 && compactableTranscriptTokens > 0;
    return {
      ok: false,
      reason: singleTurnWithContent ? "single_turn_requires_split" : "no_real_history",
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
  // This resolver picks a CUT POINT. It does not model the compactor.
  //
  // It used to also shrink the prefix to whatever one compactor request could
  // carry, computed from a generous guess at an instruction block it cannot
  // see. That was a second opinion about the compactor's capacity held outside
  // the compactor, and on 2026-08-05 the two disagreed and a live thread became
  // uncompactable. The compactor now measures its own work and divides when the
  // provider refuses, so a prefix larger than one request is its problem to
  // solve rather than this function's to pre-empt.
  const keepTargetTokens = preferredKeepTokens; // secret-scan-ok -- token count
  const selectedSuffix = selectCompleteTurnSuffix({
    turns,
    protectedSuffixStartIndex,
    keepTargetTokens,
    maximumRetainedTokens: usableHistoryTokens,
    force: params.force,
  });
  const effectiveKeepRecentTokens = selectedSuffix.retainedTokens;
  pushClamp({
    clamps,
    field: "keepRecentTokens",
    configured: configuredKeepRecentTokens,
    effective: effectiveKeepRecentTokens,
    reason: newestTurnInFlight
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
