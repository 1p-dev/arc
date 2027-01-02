import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { inboundAttachmentPaths } from "../../auto-reply/media-note.js";
import { formatContextUsageShort, formatTokenCount } from "../../auto-reply/status.js";
import type { ThinkLevel } from "../../auto-reply/thinking.js";
import { resolveAccountRoutability } from "../../canon/account-routability.js";
import { hasTerminalOAuthRefreshEvidence } from "../../canon/availability.js";
import { CONTEXT_OVERFLOW_NOTICE, formatImpossibleFitNotice } from "../../canon/displacement.js";
import { noteModelServedByAccount, profilesRefusingModel } from "../../canon/model-account-refusal.js";
import {
  isPlayerOneTrialAccount,
  isPlayerOneTrialProvider,
  PLAYER_ONE_PLAN_REST_REASON,
} from "../../canon/player-one-plans.js";
import { assessProviderResult, verdictFromAssessment } from "../../canon/provider-result.js";
import { isModelRefusalReason, rotatesWithoutBenching } from "../../canon/reason-policy.js";
import { clampEffortLevel } from "../../catalog/curated-models.js";
import {
  blockOperatorAnswerForRun,
  clearOperatorAnswerRunGate,
  recordOperatorAnswerRunStart,
} from "../../channels/operator/operator-answer-run-gate.js";
import { assertEngramExecutionAdmission } from "../../engram/admission.js";
import { ensureRuntimePluginsLoadedForAgent, resolveGenericPluginHookRunner } from "../../engram/runtime-policy.js";
import { restAccountAtLimit } from "../../gateway/harness-pool/resting.js";
import { canonicalSessionKeyForBroadcast } from "../../gateway/session-utils.lookup.js";
import {
  clearAgentRunContext,
  emitAgentEvent,
  getAgentRunContext,
  registerAgentRunContext,
} from "../../infra/agent-events.js";
import { noteAgentRunRefusedBeforeWork, noteAgentRunWorkStarted } from "../../infra/agent-run-work.js";
import { computeBackoff, sleepWithAbort, type BackoffPolicy } from "../../infra/backoff.js";
import { generateSecureToken } from "../../infra/secure-random.js";
import { enqueueSystemEvent } from "../../infra/system-events.js";
import { lockGrantClaimIdFromEntry } from "../../locks/notice.js";
import { isLockClaimHeld } from "../../locks/store.js";
import { noteTurnLeft, noteTurnStarting } from "../../logging/diagnostic.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import {
  formatProviderAuthProfileApiKeyWithPlugin,
  prepareProviderRuntimeAuth,
} from "../../plugins/provider-runtime.js";
import type { PluginHookBeforeAgentStartResult } from "../../plugins/types.js";
import {
  CommandLaneWithdrawnError,
  enqueueCommandInLane,
  getQueuedCommandCount,
  isGatewayDrainingError,
  type LaneQueuedInfo,
} from "../../process/command-queue.js";
import { isTurnLimitOperatorFirst, withTurnSlot } from "../../process/turn-budget.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { stampInputProvenanceOrigin } from "../../sessions/input-provenance.js";
import { addHandedOverRunCost } from "../../sessions/run-cost.js";
import { mergeScheduledJobsCarriers } from "../../sessions/turn-scheduled-jobs.js";
import { turnStartIdForRun } from "../../sessions/turn-start-transcript.js";
import { type TurnUseContext, turnUseContext } from "../../sessions/turn-use-context.js";
import { isMarkdownCapableMessageChannel } from "../../utils/message-channel.js";
import { accountServesOnPlan, applyAccountPlanCost } from "../account-plan-cost.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { hasConfiguredModelFallbacks } from "../agent-scope.js";
import {
  type AccountPreferenceSource,
  type AccountSelection,
  clearProfileModelCooldown,
  isProfileInCooldown,
  isProfileInUsageCooldown,
  isProfileModelInCooldown,
  markAuthProfileUsed,
  resolveAuthProfileOrderForUse,
  resolveProfilesUnavailableReason,
  selectAuthProfile,
} from "../auth-profiles.js";
import { isAccountResting } from "../auth-profiles/account-rest.js";
import { accountUseRefusal, isRouterConnectionAccount } from "../auth-profiles/account-use-refusal.js";
import { sayWhenItBills, withoutRestOf } from "../auth-profiles/another-account.js";
import {
  credentialExtensionState,
  EXTENSION_STATE_UNREADABLE_ERROR_CODE,
  formatMissingExtensionError,
  isAbsentDirectSubscriptionProfile,
  mayCredentialExtensionServe,
} from "../auth-profiles/extension-ready.js";
import { storedProfileBill } from "../auth-profiles/may-bill.js";
import { accountOffMessage, namedAccountOff } from "../auth-profiles/named-account-off.js";
import { attemptOAuthRefreshRescue } from "../auth-profiles/oauth-refresh-rescue.js";
import { isProfileUnavailableForModel } from "../auth-profiles/order.js";
import {
  pickedAccountExtensionFailure,
  pickedAccountUnableToServe,
} from "../auth-profiles/picked-account-extension-failure.js";
import { formatPinYieldNotice } from "../auth-profiles/pin-yield-notice.js";
import { placeMovingSession } from "../auth-profiles/place-moving-session.js";
import { placedAccountFellOver, placedAccountMovedAtLimit } from "../auth-profiles/place-session-account.js";
import { planOwnStopMatcher } from "../auth-profiles/plan-own-stop.js";
import { accountMoveFacts } from "../auth-profiles/plan-reset.js";
import { accountKindOfStoredProfile, readAccountPlace } from "../auth-profiles/routability.js";
import {
  subscribeToAuthProfileCredentialUpdates,
  type AuthProfileCredentialUpdate,
} from "../auth-profiles/runtime-credential-updates.js";
import { staysOnItsAccount } from "../auth-profiles/stays-on-account.js";
import {
  getAuthStoreLoadError,
  loadAuthProfileStoreForRuntime,
  resolveAuthProfileStoreIdentityForProfile,
} from "../auth-profiles/store.js";
import {
  currentTurnAccounts,
  heldTurnAccount,
  noteTurnAccount,
  underTurnAccounts,
} from "../auth-profiles/turn-accounts.js";
import { describeUnavailableAccounts } from "../auth-profiles/unavailable-accounts.js";
import { credentialExpiryOf } from "../auth-profiles/usage.js";
import { getSoonestCooldownExpiry } from "../auth-profiles/usage.js";
import {
  isProfileDisabledUpstream,
  isVirtualAccountCredential,
  virtualProfilesNotServingModel,
} from "../auth-profiles/virtual-account-fields.js";
import { MINIMUM_COMPACTION_SAVINGS_TOKENS } from "../compaction-boundaries.js";
import { noteIdleTurnEnded, noteIdleTurnQueued } from "../compaction-idle-turns.js";
import { isCompactionImpossibleFitReason, type CompactionImpossibleFitReason } from "../compaction-policy.js";
import type { CompactionRoute } from "../compaction-request.js";
import {
  askedCompactionSource,
  type AskedCompactionCause,
  createPlayerOneCompactionContinuationGate,
  isAskedCompactionCause,
  type PlayerOneCompactionRequest,
} from "../compaction-scheduler.js";
import { recordCompactionEdge } from "../compaction-service.js";
import { emitCompactionActivity } from "../compaction-status.js";
import { describeUnknownOverflowShape, detectContextOverflow } from "../context-overflow-detection.js";
import {
  CONTEXT_WINDOW_HARD_MIN_TOKENS,
  CONTEXT_WINDOW_WARN_BELOW_TOKENS,
  evaluateContextWindowGuard,
  resolveContextWindowInfo,
} from "../context-window-guard.js";
import { createProviderAccountFailureReporter, isBusyAccountRefusal } from "../cooldown/provider-account-failure.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import { buildDiskSafeguardBlockedRunResult, checkDiskSafeguardAdmission } from "../disk-safeguard.js";
import {
  coerceToFailoverError,
  describeFailoverError,
  FailoverError,
  MODEL_RESOLUTION_ERROR_CODE,
  resolveFailoverStatus,
} from "../failover-error.js";
import { shouldAllowCooldownProbeForReason } from "../failover-policy.js";
import { fallbackDropsToolSupport, fallbackToolSupportErrorMessage } from "../fallback-tool-support.js";
import { fixtureProviderPassesPoolFence } from "../fixture-pool-fence.js";
import { assertAgentMayRunOnArc } from "../harness-permissions/index.js";
import { detectMalformedToolCall } from "../malformed-tool-call.js";
import {
  accountsWithoutSignIn,
  applyLocalNoAuthHeaderOverride,
  ensureAuthProfileStore,
  getApiKeyForModel,
  resolveAuthProfileOrder,
  type ResolvedProviderAuth,
} from "../model-auth.js";
import {
  genericProviderAttemptError,
  modelUsageLimitTurnText,
  type TerminalModelFailurePresentation,
} from "../model-fallback-failure.js";
import { normalizeProviderIdForAuth, resolveRunModelRef } from "../model-selection.js";
import { ensurePlayerOneModelsJson } from "../models-config.js";
import { noteOwnersCard } from "../no-answer/refusal-card.js";
import { describeRefusedTurn, type RefusedTurn } from "../no-answer/refused-turn.js";
import { noteTurnRunStarts, turnMayHaveActed, watchTurnAttempt } from "../no-answer/turn-acted.js";
import { noModelToRunOnFailure } from "../no-model-failure.js";
import {
  describeOutputSpentOnThinking,
  isOutputSpentOnThinking,
  lowerEffortAfterThinkingSpent,
  OUTPUT_SPENT_ON_THINKING,
} from "../output-spent-on-thinking.js";
import {
  formatBillingErrorMessage,
  classifyFailoverReason,
  extractObservedOverflowTokenCount,
  formatAssistantErrorText,
  isAuthAssistantError,
  isBillingAssistantError,
  isCompactionFailureError,
  isLikelyContextOverflowError,
  isFailoverAssistantError,
  isFailoverErrorMessage,
  parseImageSizeError,
  parseImageDimensionError,
  isRateLimitAssistantError,
  isTimeoutErrorMessage,
  pickFallbackThinkingLevel,
  type FailoverReason,
} from "../pi-embedded-helpers.js";
import { isAbortStopMessage } from "../pi-embedded-helpers/errors.js";
import { isTransientNetworkOrStreamDropMessage } from "../pi-embedded-helpers/failover-matches.js";
import { playerOnePlanUsedUpWhileResting } from "../player-one-plan-resting.js";
import { withholdsMemoryNotes, withholdsOperatorFacts } from "../prompt/operator-section.js";
import { providerOffFailure } from "../provider-off.js";
import { resolveEffectiveEffortSpecOrDerived } from "../providers/delegated-effort.js";
import { newDefaultWouldBill } from "../providers/model-declined-by-accounts.js";
import { OutboundTransportError } from "../providers/outbound-transport.js";
import {
  createPlayerOnePlanRefusalHandler,
  notePlayerOnePlanTurnServed,
  playerOnePlanRefusalDeps,
  readPlayerOnePlanRefusal,
  reloadPlayerOnePlanAccount,
} from "../providers/player-one-plan-refusal.js";
import { describeProviderNotInPool } from "../providers/provider-access-message.js";
import { providerDisplayName } from "../providers/provider-issue.js";
import { switchedOffRouterOf } from "../providers/switched-off.js";
import { ensureVirtualAccountAdapterLoaded, getVirtualAccountAdapter } from "../providers/virtual-account-adapter.js";
import { sameActivePoolId } from "../routing/live-session-pool.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../routing/pool-fence-seen.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  isHardPoolFenceId,
  isPoolListFenced,
  readAccountPool,
  UNREADABLE_ACCOUNT_POOL_ID,
} from "../routing/pools-store.js";
import {
  formatRemovedPinnedAccountRefusal,
  formatRemovedRouteAccountRefusal,
  isNamedAccountPinSource,
  namedUserAccountPinOf,
  REMOVED_ACCOUNT_ERROR_CODE,
  REMOVED_ROUTE_ACCOUNT_ERROR_CODE,
  removedDirectAccountRecordIfSingleStore,
  removedRouteAccountRecord,
} from "../routing/removed-account-refusal.js";
import { holdRunOperatorText, holdRunOperatorTypedText, operatorTextOfRun } from "../run-operator-text.js";
import { ensureRuntimePluginsLoaded } from "../runtime-plugins.js";
import { sessionSandboxedOrUnknown } from "../sandbox/runtime-status.js";
import { isImmediateProviderRefusal } from "../session-input/outage-retry.js";
import { carryShareMemberWordsOver } from "../share-member-turn.js";
import { noteOwnerSetup, ownerSetupNotes, withSessionPassOnMark } from "../tools/policy/inside-session.js";
import { holdRunInboundAttachmentPaths } from "../tools/policy/outside-turn-gate.js";
import { sandboxedAccountRef, withStandInsInErrors } from "../tools/sandboxed-profile-ids.js";
import { holdRunTurnOrigin, readTurnOrigin } from "../turn-origin.js";
import { isHostedOwnerTurnOfRun, turnEntryFactsOfRun } from "../turn-use-context-of-run.js";
import { refusalMayNameAccounts, runForSandboxedReader, runInTurnUseScope } from "../turn-use-scope.js";
import { derivePromptTokens, hasNonzeroUsage, normalizeUsage, type NormalizedUsage, type UsageLike } from "../usage.js";
import { redactRunIdentifier, resolveRunWorkspaceDir } from "../workspace-run.js";
import { persistPendingChatAbortToTranscript } from "./chat-abort-persistence.js";
import { buildEmbeddedCompactionRuntimeContext } from "./compaction-runtime-context.js";
import { runContextEngineMaintenance } from "./context-engine-maintenance.js";
import { resolveEmbeddedContextEngineForAgent } from "./context-engine-policy.js";
import { resolveGlobalLane, resolveSessionLane, turnClassForRun } from "./lanes.js";
import { canLeaveLimitedAccount } from "./limit-retry-policy.js";
import { log } from "./logger.js";
import { resolveModelAsync } from "./model.js";
import { isOperatorRun } from "./operator-run.js";
import {
  assistantMessageHasOutputOrToolCall,
  assistantMessageHasVisibleOutputOrToolCall,
} from "./pre-content-timeout-retry-policy.js";
import { clearRunQueued, noteRunQueued } from "./queued-runs.js";
import { refreshedSignInAuth } from "./refreshed-sign-in.js";
import { runEmbeddedAttempt } from "./run/attempt.js";
import { resolveRunFastMode } from "./run/chat-fast-mode.js";
import { storeCompactOnlyCheckpoint } from "./run/compact-only-store.js";
import { decideCompactOnlyRoute, type CompactOnlyOutcome } from "./run/compact-only.js";
import { closeCompactionCallSignalIfOpen, readCompactionCallSignalEpisodeId } from "./run/compaction-call-signal.js";
import { isEndOfTurnTrigger } from "./run/compaction-trigger.js";
import { isTurnContinuationError } from "./run/continued-turn-error.js";
import { createFailoverDecisionLogger } from "./run/failover-observation.js";
import { followAccountMove } from "./run/follow-account-move.js";
import { giveWayAgentNamedAccount } from "./run/give-way-agent-named-account.js";
import { heldAccountSummaryFailure } from "./run/held-account-summary.js";
import { turnCarriesImageInput } from "./run/images.js";
import { recordKeptAccount } from "./run/keep-account.js";
import { ModelSwitchRequest } from "./run/model-switch-seam.js";
import { ownFaultOf } from "./run/own-fault.js";
import type { RunEmbeddedPiAgentParams } from "./run/params.js";
import { buildEmbeddedRunPayloads } from "./run/payloads.js";
import { runPostCompactionCheckPreTurns } from "./run/post-compaction-check.js";
import { returnRunToPlan } from "./run/return-run-to-plan.js";
import {
  isInsideTeammateRun,
  type RouterRest,
  routerRestFailure,
  routerRestNoticeText,
  routerRestWaitMs,
  waitOutRouterRest,
  waitsOutRouterRest,
} from "./run/router-rest-wait.js";
import {
  forgetSaidBeforeSwitch,
  lastSpokeBeforeSwitch,
  noteSaidBeforeSwitch,
  textsBeforeSwitch,
  withEarlierSends,
} from "./run/said-before-switch.js";
import {
  persistSessionAccountMove,
  persistSessionLastTurn,
  persistSessionTurnStart,
  readSessionAccountChoice,
} from "./run/session-last-turn-store.js";
import { isRepeatableSessionTurn, isSessionTurnRun, recordSessionLastTurn } from "./run/session-last-turn.js";
import { buildResolvedRunTerminalErrorData } from "./run/terminal-lifecycle.js";
import { holdWaitingTurn, isEmbeddedPiRunActive } from "./runs.js";
import { passthroughStopReason } from "./runtime-stop-reason.js";
import { classifySelectionFailure } from "./selection-failure.js";
import { isPreemptiveContextOverflowError } from "./tool-result-context-guard.js";
import {
  truncateOversizedToolResultsInSession,
  sessionLikelyHasOversizedToolResults,
} from "./tool-result-truncation.js";
import { markLaneAcquired, markRunEnqueued } from "./turn-timing.js";
import type { EmbeddedPiAgentMeta, EmbeddedPiRunResult } from "./types.js";
import { describeUnknownError } from "./utils.js";

type ApiKeyInfo = ResolvedProviderAuth;

type RuntimeAuthState = {
  sourceApiKey: string;
  authMode: string;
  profileId?: string;
  expiresAt?: number;
  refreshTimer?: ReturnType<typeof setTimeout>;
  refreshInFlight?: Promise<void>;
};

const RUNTIME_AUTH_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const RUNTIME_AUTH_REFRESH_RETRY_MS = 60 * 1000;
const RUNTIME_AUTH_REFRESH_MIN_DELAY_MS = 5 * 1000;
// Keep overload pacing noticeable enough to avoid tight retry bursts, but short
// enough that fallback still feels responsive within a single turn.
const OVERLOAD_FAILOVER_BACKOFF_POLICY: BackoffPolicy = {
  initialMs: 250,
  maxMs: 1_500,
  factor: 2,
  jitter: 0.2,
};

// Avoid Anthropic's refusal test token poisoning session transcripts.
const ANTHROPIC_MAGIC_STRING_TRIGGER_REFUSAL = "ANTHROPIC_MAGIC_STRING_TRIGGER_REFUSAL";
const ANTHROPIC_MAGIC_STRING_REPLACEMENT = "ANTHROPIC MAGIC STRING TRIGGER REFUSAL (redacted)";

function scrubAnthropicRefusalMagic(prompt: string): string {
  if (!prompt.includes(ANTHROPIC_MAGIC_STRING_TRIGGER_REFUSAL)) {
    return prompt;
  }
  return prompt.replaceAll(ANTHROPIC_MAGIC_STRING_TRIGGER_REFUSAL, ANTHROPIC_MAGIC_STRING_REPLACEMENT);
}

function resolveResolvedRunTerminalError(result: EmbeddedPiRunResult, lastAttemptError?: string): string | undefined {
  const hasTerminalError = result.meta.stopReason === "error" || result.meta.error !== undefined;
  if (!hasTerminalError) {
    return undefined;
  }
  if (result.meta.error && isCompactionImpossibleFitReason(result.meta.error.kind)) {
    return result.meta.error.message.trim();
  }
  const payloadError = result.payloads?.find((payload) => payload.isError === true && payload.text?.trim())?.text;
  return payloadError?.trim() || result.meta.error?.message.trim() || lastAttemptError?.trim() || "LLM request failed.";
}

type EmbeddedAgentEventCallback = NonNullable<RunEmbeddedPiAgentParams["onAgentEvent"]>;

function emitResolvedRunTerminalError(
  params: RunEmbeddedPiAgentParams,
  error: string,
  onAgentEvent: EmbeddedAgentEventCallback,
  meta: Pick<EmbeddedPiRunResult["meta"], "malformedToolCall" | "error">,
  modelFailure?: TerminalModelFailurePresentation,
  overloadedEnd?: "partway" | "at-once",
  connectionCutEnd?: boolean,
): void {
  const failureData = {
    ...buildResolvedRunTerminalErrorData(error, meta.malformedToolCall, meta.error?.kind, modelFailure),
    ...(overloadedEnd ? { overloadedEnd } : {}),
    ...(connectionCutEnd ? { connectionCutEnd: true } : {}),
  };
  emitAgentEvent({
    runId: params.runId,
    sessionKey: params.sessionKey,
    stream: "lifecycle",
    data: {
      ...failureData,
      endedAt: Date.now(),
    },
  });
  onAgentEvent({
    stream: "lifecycle",
    data: failureData,
  });
}

function emitResolvedRunTimeoutEnd(
  params: RunEmbeddedPiAgentParams,
  result: EmbeddedPiRunResult,
  onAgentEvent: EmbeddedAgentEventCallback,
): void {
  const data = {
    phase: "end",
    aborted: result.meta.aborted ?? true,
    stopReason: "timeout",
    abortReason: result.meta.abortReason ?? "request_timeout",
  } as const;
  emitAgentEvent({
    runId: params.runId,
    sessionKey: params.sessionKey,
    stream: "lifecycle",
    data: {
      ...data,
      endedAt: Date.now(),
    },
  });
  onAgentEvent({ stream: "lifecycle", data });
}

type UsageAccumulator = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  /** Cache fields from the most recent API call (not accumulated). */
  lastCacheRead: number;
  lastCacheWrite: number;
  lastInput: number;
};

const createUsageAccumulator = (): UsageAccumulator => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  total: 0,
  lastCacheRead: 0,
  lastCacheWrite: 0,
  lastInput: 0,
});

function createCompactionDiagId(): string {
  return `ovf-${Date.now().toString(36)}-${generateSecureToken(4)}`;
}

// Defensive guard for the outer run loop across all retry branches.
const BASE_RUN_RETRY_ITERATIONS = 24;
const RUN_RETRY_ITERATIONS_PER_PROFILE = 8;
const MIN_RUN_RETRY_ITERATIONS = 32;
const MAX_RUN_RETRY_ITERATIONS = 160;

function resolveMaxRunRetryIterations(profileCandidateCount: number): number {
  const scaled = BASE_RUN_RETRY_ITERATIONS + Math.max(1, profileCandidateCount) * RUN_RETRY_ITERATIONS_PER_PROFILE;
  return Math.min(MAX_RUN_RETRY_ITERATIONS, Math.max(MIN_RUN_RETRY_ITERATIONS, scaled));
}

const hasUsageValues = (
  usage: ReturnType<typeof normalizeUsage>,
): usage is NonNullable<ReturnType<typeof normalizeUsage>> =>
  !!usage &&
  [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.total].some(
    (value) => typeof value === "number" && Number.isFinite(value) && value > 0,
  );

const mergeUsageIntoAccumulator = (target: UsageAccumulator, usage: ReturnType<typeof normalizeUsage>) => {
  if (!hasUsageValues(usage)) {
    return;
  }
  target.input += usage.input ?? 0;
  target.output += usage.output ?? 0;
  target.cacheRead += usage.cacheRead ?? 0;
  target.cacheWrite += usage.cacheWrite ?? 0;
  target.total +=
    usage.total ?? (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  // Track the most recent API call's cache fields for accurate context-size reporting.
  // Accumulated cache totals inflate context size when there are multiple tool-call round-trips,
  // since each call reports cacheRead ≈ current_context_size.
  target.lastCacheRead = usage.cacheRead ?? 0;
  target.lastCacheWrite = usage.cacheWrite ?? 0;
  target.lastInput = usage.input ?? 0;
};

const toNormalizedUsage = (usage: UsageAccumulator) => {
  const hasUsage =
    usage.input > 0 || usage.output > 0 || usage.cacheRead > 0 || usage.cacheWrite > 0 || usage.total > 0;
  if (!hasUsage) {
    return undefined;
  }
  // Use the LAST API call's cache fields for context-size calculation.
  // The accumulated cacheRead/cacheWrite inflate context size because each tool-call
  // round-trip reports cacheRead ≈ current_context_size, and summing N calls gives
  // N × context_size which gets clamped to contextWindow (e.g. 200k).
  //
  // We use lastInput/lastCacheRead/lastCacheWrite (from the most recent API call) for
  // cache-related fields, but keep accumulated output (total generated text this turn).
  const lastPromptTokens = usage.lastInput + usage.lastCacheRead + usage.lastCacheWrite;
  return {
    input: usage.lastInput || undefined,
    output: usage.output || undefined,
    cacheRead: usage.lastCacheRead || undefined,
    cacheWrite: usage.lastCacheWrite || undefined,
    total: lastPromptTokens + usage.output || undefined,
  };
};

function resolveActiveErrorContext(params: {
  lastAssistant: { provider?: string; model?: string } | undefined;
  provider: string;
  model: string;
}): { provider: string; model: string } {
  return {
    provider: params.lastAssistant?.provider ?? params.provider,
    model: params.lastAssistant?.model ?? params.model,
  };
}

/**
 * Build agentMeta for error return paths, preserving accumulated usage so that
 * session totalTokens reflects the actual context size rather than going stale.
 * Without this, error returns omit usage and the session keeps whatever
 * totalTokens was set by the previous successful run.
 */
function buildErrorAgentMeta(params: {
  sessionId: string;
  provider: string;
  model: string;
  usageAccumulator: UsageAccumulator;
  lastRunPromptUsage: ReturnType<typeof normalizeUsage> | undefined;
  lastCallUsage?: NormalizedUsage;
  lastAssistant?: { usage?: unknown } | null;
  /** API-reported total from the most recent call, mirroring the success path correction. */
  lastTurnTotal?: number;
}): EmbeddedPiAgentMeta {
  const usage = toNormalizedUsage(params.usageAccumulator);
  // Apply the same lastTurnTotal correction the success path uses so
  // usage.total reflects the API-reported context size, not accumulated totals.
  if (usage && params.lastTurnTotal && params.lastTurnTotal > 0) {
    usage.total = params.lastTurnTotal;
  }
  const lastAssistantUsage = params.lastAssistant ? normalizeUsage(params.lastAssistant.usage as UsageLike) : undefined;
  const lastCallUsage = params.lastCallUsage ?? (hasNonzeroUsage(lastAssistantUsage) ? lastAssistantUsage : undefined);
  const promptTokens = derivePromptTokens(params.lastRunPromptUsage);
  return {
    sessionId: params.sessionId,
    provider: params.provider,
    model: params.model,
    // Only include usage fields when we have actual data from prior API calls.
    ...(usage ? { usage } : {}),
    ...(lastCallUsage ? { lastCallUsage } : {}),
    ...(promptTokens ? { promptTokens } : {}),
  };
}

function buildCompactionImpossibleFitRunResult(params: {
  reason: CompactionImpossibleFitReason;
  startedAtMs: number;
  sessionId: string;
  provider: string;
  model: string;
  /** Friendly model name for the notice; falls back to provider/model. */
  modelLabel?: string;
  /** The window the turn was measured against, for the notice. */
  contextWindowTokens?: number;
  usageAccumulator: UsageAccumulator;
  lastRunPromptUsage: ReturnType<typeof normalizeUsage> | undefined;
  lastCallUsage?: NormalizedUsage;
  lastAssistant?: { usage?: unknown } | null;
  lastTurnTotal?: number;
  systemPromptReport?: EmbeddedPiRunResult["meta"]["systemPromptReport"];
}): EmbeddedPiRunResult {
  // Canon-owned plain-words notice; the raw reason stays in `error.kind`.
  const errorText = formatImpossibleFitNotice({
    modelLabel: params.modelLabel?.trim() || `${params.provider}/${params.model}`,
    reason: params.reason,
    contextWindowTokens: params.contextWindowTokens,
    promptTokens: derivePromptTokens(params.lastRunPromptUsage),
  });
  return {
    payloads: [
      {
        text: errorText,
        isError: true,
      },
    ],
    meta: {
      durationMs: Date.now() - params.startedAtMs,
      agentMeta: buildErrorAgentMeta({
        sessionId: params.sessionId,
        provider: params.provider,
        model: params.model,
        usageAccumulator: params.usageAccumulator,
        lastRunPromptUsage: params.lastRunPromptUsage,
        lastCallUsage: params.lastCallUsage,
        lastAssistant: params.lastAssistant,
        lastTurnTotal: params.lastTurnTotal,
      }),
      systemPromptReport: params.systemPromptReport,
      error: { kind: params.reason, message: errorText },
    },
  };
}

export async function runEmbeddedPiAgent(input: RunEmbeddedPiAgentParams): Promise<EmbeddedPiRunResult> {
  // Read before any lane: its task runs in another context.
  const turnAccounts = currentTurnAccounts();
  assertEngramExecutionAdmission({
    agentId: input.agentId ?? (input.sessionKey ? resolveAgentIdFromSessionKey(input.sessionKey) : undefined),
    sessionKey: input.sessionKey,
  });
  // Where this turn came from, read once and held for the run
  // (agents/turn-origin.ts). The message that starts it carries its own
  // origin from here on, persisted with it, unless it already had one. A turn
  // with no provenance keeps it as its run's `messageOrigin`, so the session's
  // last turn records it for the runtime's own entries that continue it.
  // Marked when its session may not pass an inside origin on (a group, a contact's chat), so nothing it sends, starts
  // or schedules carries the operator's origin (`withSessionPassOnMark`; the #208 second look, item 1).
  const turnOrigin = withSessionPassOnMark(readTurnOrigin(input), input.sessionKey);
  // And what it is for the accounts it may use: unattended, from outside (Use in Arc, T-1206). Read once, from the same
  // origin, held with it for the fallbacks, compactions and harness walks of this run.
  // And the pool the run pays from, the one its chat dispatch uses (`poolId`, none meaning Default Pool): it rides this
  // context into every lane task, hold and hand-back, so a side call the run makes (web search, a decision, embeddings,
  // an image, speech) is paid from the chat's own pool.
  const turnContext: TurnUseContext = {
    ...turnUseContext(turnOrigin, turnEntryFactsOfRun(input)),
    poolId: input.poolStoreUnavailableFenced
      ? UNREADABLE_ACCOUNT_POOL_ID
      : input.poolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID,
  };
  // This turn's start id, minted here and never taken from the caller; a resumed failed turn keeps the one its
  // persisted message carries (`sessions/turn-start-transcript.ts`, `turnStartIdForRun`). Runs that are not turns of
  // the session (such as hidden `pre-compaction-check`, dry-run, compact-only, or auth probes) never record
  // `lastTurnStart` and therefore get no turn-start id; heartbeats keep theirs so outside wakes fail closed.
  const minted: RunEmbeddedPiAgentParams = {
    ...input,
    turnStartId: isSessionTurnRun(input) ? turnStartIdForRun(input) : undefined,
  };
  const params: RunEmbeddedPiAgentParams = minted.inputProvenance
    ? {
        ...minted,
        inputProvenance: {
          ...stampInputProvenanceOrigin(minted.inputProvenance, turnOrigin.messageOrigin),
          // And the scheduled jobs the turn descends from, persisted with it, so an entry that later continues this
          // turn (a lock's grant, a restart's resume) carries them as it carries its origin.
          ...mergeScheduledJobsCarriers(input.inputProvenance, turnOrigin),
        },
      }
    : turnOrigin.messageOrigin && !input.messageOrigin
      ? { ...minted, messageOrigin: turnOrigin.messageOrigin }
      : minted;
  // A turn a share's wake starts is noted here, and a turn a restart cut off goes on here: what a share member had said
  // in it still counts (agents/share-member-turn.ts).
  carryShareMemberWordsOver(params);
  if (params.resumeFailedTurn !== true) {
    forgetSaidBeforeSwitch(params.runId);
  }
  // A turn held to one account was started for a message nothing was done for yet (`onlyAccountId`).
  noteTurnRunStarts(params.runId, params.resumeFailedTurn === true && params.onlyAccountId === undefined);
  // A turn queued cancels the session's idle check; its end arms it again
  // from the row (agents/compaction-idle-turns.ts).
  noteIdleTurnQueued(params);
  let terminalLifecycleObserved = false;
  let lastAttemptError: string | undefined;
  // The router is resting the one account this turn can use, after a provider overload: the turn waits it out once
  // (run/router-rest-wait.ts), and a second refusal is the turn's error.
  const routerRest: {
    pending?: RouterRest;
    waited: boolean;
    failure?: ReturnType<typeof routerRestFailure>;
  } = { waited: false };
  // The run ended on a refusal with nothing left to ask: the card that says which account, why and until when.
  let refusedTurn: RefusedTurn | undefined;
  // The same for a turn from outside, whose reason only the chat's owner reads.
  let ownersRefusedTurn: RefusedTurn | undefined;
  // How an overload ended a teammate's turn with no wait: partway through its work, or before it did anything. The
  // queue that started the turn tells the sender (session-input/gateway.ts).
  let overloadedEnd: "partway" | "at-once" | undefined;
  let connectionCutEnd = false;
  const trackedOnAgentEvent: EmbeddedAgentEventCallback = (event) => {
    if (event.stream === "lifecycle" && event.data.phase === "start") {
      lastAttemptError = undefined;
      // Started: no longer queued (queued-runs.ts).
      clearRunQueued(params.runId);
    } else if (
      event.stream === "lifecycle" &&
      event.data.phase === "attempt_error" &&
      typeof event.data.error === "string"
    ) {
      lastAttemptError = event.data.error.trim() || undefined;
    }
    if (event.stream === "lifecycle" && (event.data.phase === "end" || event.data.phase === "error")) {
      terminalLifecycleObserved = true;
    }
    params.onAgentEvent?.(event);
  };
  const sessionLane = resolveSessionLane(params.sessionKey?.trim() || params.sessionId);
  const globalLane = resolveGlobalLane(params.lane);
  const enqueueGlobal = params.enqueue ?? ((task, opts) => enqueueCommandInLane(globalLane, task, opts));
  const enqueueSession = params.enqueue ?? ((task, opts) => enqueueCommandInLane(sessionLane, task, opts));
  const channelHint = params.messageChannel ?? params.messageProvider;
  const resolvedToolResultFormat =
    params.toolResultFormat ??
    (channelHint ? (isMarkdownCapableMessageChannel(channelHint) ? "markdown" : "plain") : "markdown");

  // G1 patch (turn-timing): measure how long the run sits queued behind the
  // session/global lanes before it actually starts.
  markRunEnqueued(params.sessionKey);

  // Global turn budget (#223): the slot is acquired inside the global-lane
  // task so it counts actually-executing turn loops, never blocked wrappers.
  // Every kind of agent work funnels through here — chat, subagent, worker,
  // teammate, cron, engram — so one budget bounds them all.
  const turnClass = turnClassForRun(params.lane, globalLane);
  const senderSessionKey =
    params.teamChat?.record.fromSessionKey?.trim() ||
    (params.inputProvenance?.kind === "inter_session" ? params.inputProvenance.sourceSessionKey?.trim() : undefined) ||
    undefined;
  // The operator's own message goes first in this chat's lane and in the
  // turn limit's queue, behind only their messages already waiting (#224b).
  // Only under the one limit: "lanes" is the older order, unchanged.
  const operator = isTurnLimitOperatorFirst() && isOperatorRun(params, turnOrigin);
  let releaseTurnOrigin: (() => void) | undefined;
  let releaseInboundReadGrant: (() => void) | undefined;
  // A run becomes its session's latest turn only once it really starts: past the session lane, the global lane and
  // its turn slot, and past every exit that touches no transcript (withdrawn, a stale lock grant, the disk
  // safeguard). A run still waiting, or one that leaves without starting, must not replace the running or previous
  // turn's record, or what continues that turn (a lock grant, a runtime notice, a restart's resume) is judged by the
  // waiting run's origin: an outside turn would pass as inside when an inside message waits behind it.
  // The in-memory record and the held origin are taken together, synchronously, here (`becomeSessionLatestTurn`).
  // The row's record (`persistSessionTurnStart`) is written later still, just before the first attempt: after a
  // restart it must name a turn the transcript can show, or the resume reads as outside.
  const becomeSessionLatestTurn = () => {
    // What shaped this turn's request, for a run that only compacts to repeat (run/session-last-turn.ts).
    recordSessionLastTurn(params);
    // And the turn origin its tools are judged by (`latestRunOfSession` included).
    releaseTurnOrigin?.();
    releaseTurnOrigin = holdRunTurnOrigin(params.runId, turnOrigin, params.sessionKey, turnContext, {
      senderIsOwner: params.senderIsOwner === true,
      hostedOwnerTurn: isHostedOwnerTurnOfRun(input, turnOrigin),
    });
    noteOwnerSetup(params.sessionKey ?? "", turnOrigin.origin);
    recordOperatorAnswerRunStart(params.runId, params);
  };
  const enqueueSessionWithTurnOrigin: typeof enqueueSession = (task, opts) =>
    enqueueSession(async () => {
      try {
        return await task();
      } finally {
        // Inside the chat's lane: its next turn has not started yet.
        noteTurnLeft(params);
        ownerSetupNotes.delete(params.sessionKey ?? "");
        releaseTurnOrigin?.();
        releaseTurnOrigin = undefined;
      }
    }, opts);
  // Keyed as the attempt keys its sandbox, so a run with no session key is judged the same way.
  const isSandboxedSession = () =>
    sessionSandboxedOrUnknown({
      cfg: params.config,
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
    });
  // The run's turn travels to every key asked for in it (agents/turn-use-scope.ts): entered as the global lane calls
  // the task, since a lane runs its tasks from its own drain and would drop a scope set before enqueueing.
  // A sandboxed session's run also enters `runForSandboxedReader`, so every refusal or transport error worded in it
  // hides the operator's account and router labels.
  const enqueueGlobalInTurn: typeof enqueueGlobal = (task, opts) =>
    enqueueGlobal(
      () =>
        runInTurnUseScope(turnContext, () =>
          underTurnAccounts(turnAccounts, () =>
            isSandboxedSession() ? runForSandboxedReader(task, sandboxedAccountRef) : task(),
          ),
        ),
      opts,
    );
  // The run's place in the global lane, taken again after a router's rest. Between the two, the lane's place and the
  // turn slot are given back and only this chat's own lane is held (run/router-rest-wait.ts).
  const enqueueGlobalPastRouterRest = async (
    task: () => Promise<EmbeddedPiRunResult>,
    opts: Parameters<typeof enqueueGlobal>[1],
  ): Promise<EmbeddedPiRunResult> => {
    const first = await enqueueGlobalInTurn(task, opts);
    const rest = routerRest.pending;
    const waitMs = rest ? routerRestWaitMs(rest.until, Date.now()) : undefined;
    if (!rest || waitMs === undefined) {
      return first;
    }
    // Every stop, reset or delete of the chat goes by its session id, and no attempt is registered under it now. The
    // turn answers to them itself, until the second pass is over (`WaitingTurn`, runs.ts).
    const stop = new AbortController();
    const releaseWaiting = holdWaitingTurn(params.sessionId, {
      runId: params.runId,
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      stop: (reason) => stop.abort(reason),
    });
    params.abortSignal = params.abortSignal ? AbortSignal.any([params.abortSignal, stop.signal]) : stop.signal;
    try {
      return await waitThenRunAgain(task, opts, first, rest, waitMs);
    } finally {
      releaseWaiting();
    }
  };
  const waitThenRunAgain = async (
    task: () => Promise<EmbeddedPiRunResult>,
    opts: Parameters<typeof enqueueGlobal>[1],
    first: EmbeddedPiRunResult,
    rest: RouterRest,
    waitMs: number,
  ): Promise<EmbeddedPiRunResult> => {
    const before = readSessionAccountChoice(params);
    // The operator's own change: the chat's account also moves by itself, such as for a second message. And one for
    // this turn's model: a pick of another model sets the account for that one, or clears the chat's pin, and the turn
    // may run on another model than the chat's (a voice route, a one-off choice).
    const accountChanged = () => {
      const live = readSessionAccountChoice(params);
      const forThisModel =
        (live?.providerOverride === rest.provider && live?.modelOverride === rest.model) ||
        (!live?.modelOverride && !before?.modelOverride);
      return (
        forThisModel &&
        (live?.authProfileOverride !== before?.authProfileOverride ||
          live?.authProfileOverrideSource !== before?.authProfileOverrideSource) &&
        (live?.authProfileOverrideSource === "user" || before?.authProfileOverrideSource === "user")
      );
    };
    log.info(`evt=router_rest_wait runId=${params.runId} provider=${rest.provider}/${rest.model} waitMs=${waitMs}`);
    const emitLifecycle = (data: Record<string, unknown>) =>
      emitAgentEvent({
        runId: params.runId,
        ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
        stream: "lifecycle",
        data,
      });
    emitLifecycle({ phase: "provider_wait", text: routerRestNoticeText(rest.provider, waitMs) });
    const current = { provider: rest.provider, model: rest.model, thinkLevel: params.thinkLevel };
    const messageWaitsBehind = () => getQueuedCommandCount(sessionLane) > 0;
    const outcome = await waitOutRouterRest({
      waitMs,
      sessionKey: params.sessionKey,
      current,
      acceptsModelSwitch: params.acceptsModelSwitch === true,
      accountChanged,
      messageWaitsBehind,
      abortSignal: params.abortSignal,
    });
    // Ended as any stopped turn ends. In a restart, that is what has the next boot continue it.
    const endStopped = async (): Promise<EmbeddedPiRunResult> => {
      // Before the end event, which carries whether the chat still has a turn queued.
      clearRunQueued(params.runId);
      // The line that says who stopped it: an attempt writes it as it unwinds, and none is running.
      await persistPendingChatAbortToTranscript({
        runId: params.runId,
        sessionId: params.sessionId,
        ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
        sessionFile: params.sessionFile,
      });
      const data = { phase: "end", aborted: true } as const;
      emitLifecycle({ ...data, endedAt: Date.now() });
      trackedOnAgentEvent({ stream: "lifecycle", data });
      return {
        ...first,
        payloads: undefined,
        meta: { ...first.meta, aborted: true, stopReason: "aborted", error: undefined },
      };
    };
    if (outcome.kind === "ended") {
      return await endStopped();
    }
    // The operator's new model, or a new pool: the model-fallback walk reads both and moves the turn.
    if (outcome.kind === "switched") {
      throw new ModelSwitchRequest({ from: current, target: outcome.target });
    }
    const choice = readSessionAccountChoice(params);
    if (params.acceptsModelSwitch && !messageWaitsBehind() && !sameActivePoolId(choice?.poolId, before?.poolId)) {
      throw new ModelSwitchRequest({ from: current, target: current });
    }
    if (!params.onlyAccountId && accountChanged()) {
      params.authProfileId = choice?.authProfileOverride;
      params.authProfileIdSource = choice?.authProfileOverrideSource;
      params.pickedAccountId = namedUserAccountPinOf(choice);
      // Only an account the operator named may join the turn's list.
      if (params.allowedProfileIds && choice?.authProfileOverride && choice.authProfileOverrideSource === "user") {
        params.allowedProfileIds = [...new Set([...params.allowedProfileIds, choice.authProfileOverride])];
      }
    }
    if (!params.onlyAccountId) {
      giveWayAgentNamedAccount(
        params,
        choice,
        () =>
          ensureAuthProfileStore(params.agentDir ?? resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false }),
        { cfg: params.config, modelId: rest.model, poolId: params.poolId },
      );
    }
    routerRest.waited = true;
    routerRest.pending = undefined;
    // The turn's message is in the transcript: the second pass continues it and never writes it again.
    params.resumeFailedTurn = true;
    params.preDispatchFallbackTransition = undefined;
    params.fallbackTransition = undefined;
    try {
      return await enqueueGlobalInTurn(task, { ...opts, signal: params.abortSignal });
    } catch (error) {
      // The pass waits for the main lane and then for a turn slot, and a stop withdraws it from either: the turn ends
      // at once, since a reset or a delete waits for its end. Or the gateway began to stop as the pass was asked for:
      // then it is the next boot's.
      const stoppedInQueue = error instanceof CommandLaneWithdrawnError && params.abortSignal?.aborted === true;
      if (stoppedInQueue || isGatewayDrainingError(error)) {
        return await endStopped();
      }
      throw error;
    }
  };
  // The operator's own words, for a tool that checks an agent was told to choose a model (agents/agent-model-choice.ts).
  const releaseOperatorText = holdRunOperatorText(params.runId, operatorTextOfRun(params));
  // And what they typed on the dashboard, for the share tool (agents/tools/share/context.ts).
  const releaseOperatorTypedText = holdRunOperatorTypedText(params.runId, params.operatorTypedText);
  // A run that cannot start at once in a lane says so (queued-runs.ts): its
  // session reads as queued rather than done, and a wait on it says what it is
  // behind. The record goes when the run starts or ends.
  // A compaction-only run is not a turn: the chat shows compaction its own way,
  // and it never emits the lifecycle start that would clear the record.
  // What holds or waits on a lane, in the lane snapshot and lines
  // (process/command-queue.ts): ids only, never content.
  const laneSource = `${params.compactOnly ? "compaction" : "turn"}@${params.sessionKey ?? params.sessionId}#${params.runId.slice(0, 8)}`;
  const queuedIn = (lane: string) => (info: LaneQueuedInfo) => {
    if (!params.compactOnly && params.inputSystemEntry?.type !== "pre-compaction-check") {
      noteRunQueued({
        runId: params.runId,
        sessionKey: params.sessionKey,
        sessionId: params.sessionId,
        lane,
        info,
        ...(params.abortSignal ? { stopSignal: params.abortSignal } : {}),
      });
    }
  };
  // The session lane is where a turn typed during another turn actually waits
  // (#481). Forward the lane's enqueue-time signal so the surface that sent it
  // can say so; the lane fires this only when the turn cannot start at once.
  const result = await enqueueSessionWithTurnOrigin(
    async () => {
      if (params.withdrawSignal?.aborted) {
        throw new CommandLaneWithdrawnError(sessionLane);
      }
      // Asked in the chat's lane, before anything of the turn starts: the check waits while the settings are busy, and
      // a message sent after this one must not pass it then.
      if (params.promptDryRun !== true) {
        await assertAgentMayRunOnArc({
          agentId: params.agentId,
          sessionKey: params.sessionKey,
          config: params.config,
          // A new message. A turn that goes on, or one Arc itself began, may have work behind it.
          nothingStarted:
            params.trigger === "user" && !params.resumeFailedTurn && !params.inputSystemEntry && !params.compactOnly,
        });
      }
      if (params.withdrawSignal?.aborted) {
        throw new CommandLaneWithdrawnError(sessionLane);
      }
      const queuedResult = await enqueueGlobalPastRouterRest(
        withTurnSlot(
          turnClass
            ? {
                class: turnClass,
                sessionKey: params.sessionKey,
                ...(senderSessionKey ? { senderSessionKey } : {}),
                lane: globalLane,
                runId: params.runId,
                ...(params.abortSignal ? { stopSignal: params.abortSignal } : {}),
                operator,
              }
            : null,
          async (): Promise<EmbeddedPiRunResult> => {
            // The session lane withdraws a queued turn the moment its
            // withdrawSignal fires, but a turn can also wait after it: on the
            // global lane and for a turn slot. Withdrawn by then, it is not
            // started either -- no session, transcript or model is touched.
            // Nor is a second pass stopped just as its slot came.
            if (
              (!routerRest.waited && params.withdrawSignal?.aborted) ||
              (routerRest.waited && params.abortSignal?.aborted)
            ) {
              throw new CommandLaneWithdrawnError(globalLane);
            }
            const started = Date.now();
            // A `lock` `granted` turn may have waited on the session or global
            // lane while the claim was released, broken, or expired. Re-check
            // currentness after acquiring the lane before touching the session,
            // transcript, or model. If the DB read throws, let it fail
            // closed so session-input retries rather than delivering unverified.
            const lockGrantEntries =
              params.inputSystemEntries ?? (params.inputSystemEntry ? [params.inputSystemEntry] : undefined);
            if (lockGrantEntries) {
              for (const entry of lockGrantEntries) {
                const claimId = lockGrantClaimIdFromEntry(entry);
                if (claimId && !isLockClaimHeld(claimId, started)) {
                  log.info(
                    `evt=embedded-lock-grant-skipped reason=stale-lock-grant claim=${claimId} ` +
                      `run=${params.runId} session=${redactRunIdentifier(params.sessionId)}`,
                  );
                  const endedAt = Date.now();
                  emitAgentEvent({
                    runId: params.runId,
                    sessionKey: params.sessionKey,
                    stream: "lifecycle",
                    data: { phase: "end", startedAt: started, endedAt, aborted: false },
                  });
                  trackedOnAgentEvent({
                    stream: "lifecycle",
                    data: { phase: "end", startedAt: started, endedAt, aborted: false },
                  });
                  return {
                    payloads: [],
                    meta: {
                      durationMs: endedAt - started,
                      agentMeta: {
                        sessionId: params.sessionId,
                        provider: params.provider ?? "skipped",
                        model: params.model ?? "skipped",
                      },
                    },
                  };
                }
              }
            }
            markLaneAcquired(params.sessionKey);
            // A turn that goes on after a fallback or a router's rest has begun: it may have answered in part already.
            if (!params.resumeFailedTurn && !isEmbeddedPiRunActive(params.sessionId)) {
              noteTurnStarting(params);
            }
            if (!routerRest.waited) {
              params.onRunStarted?.();
            }
            const workspaceResolution = resolveRunWorkspaceDir({
              workspaceDir: params.workspaceDir,
              sessionKey: params.sessionKey,
              agentId: params.agentId,
              config: params.config,
            });
            const resolvedWorkspace = workspaceResolution.workspaceDir;
            const turnAttachmentPaths = [
              ...inboundAttachmentPaths(params.inboundSystemEntries),
              ...(params.inboundAttachmentPaths ?? []),
            ];
            releaseInboundReadGrant?.();
            releaseInboundReadGrant = holdRunInboundAttachmentPaths(
              params.runId,
              resolvedWorkspace,
              turnAttachmentPaths,
              params.inboundReadGrants,
            );
            const redactedSessionId = redactRunIdentifier(params.sessionId);
            const redactedSessionKey = redactRunIdentifier(params.sessionKey);
            const redactedWorkspace = redactRunIdentifier(resolvedWorkspace);
            if (workspaceResolution.usedFallback) {
              log.warn(
                `[workspace-fallback] caller=runEmbeddedPiAgent reason=${workspaceResolution.fallbackReason} run=${params.runId} session=${redactedSessionId} sessionKey=${redactedSessionKey} agent=${workspaceResolution.agentId} workspace=${redactedWorkspace}`,
              );
            }
            const diskAdmission = checkDiskSafeguardAdmission({
              config: params.config,
              sessionKey: params.sessionKey,
              agentId: workspaceResolution.agentId,
              background: params.teamChat !== undefined,
              trigger: params.trigger,
            });
            if (!diskAdmission.allowed) {
              log.warn(
                `agent run blocked by disk safeguard: run=${params.runId} session=${redactedSessionId} agent=${diskAdmission.sessionAgentId} episode=${diskAdmission.status.episodeId ?? "unknown"}`,
              );
              return buildDiskSafeguardBlockedRunResult({
                sessionId: params.sessionId,
                provider: params.provider,
                model: params.model,
                startedAtMs: started,
              });
            }
            // Before the turn's shape is recorded, so what repeats it starts on the chat's account too.
            await returnRunToPlan(params, {
              readRow: () => readSessionAccountChoice(params),
              readStore: () =>
                ensureAuthProfileStore(params.agentDir ?? resolvePlayerOneCodingAgentDir(), {
                  allowKeychainPrompt: false,
                }),
            });
            followAccountMove(params, () => readSessionAccountChoice(params));
            // Past every exit that leaves the session untouched: from here this run is its session's latest turn.
            becomeSessionLatestTurn();
            ensureRuntimePluginsLoadedForAgent({
              agentId: workspaceResolution.agentId,
              load: () =>
                ensureRuntimePluginsLoaded({
                  config: params.config,
                  workspaceDir: resolvedWorkspace,
                  allowGatewaySubagentBinding: params.allowGatewaySubagentBinding,
                }),
            });

            // The model this run was handed, a missing half filled from the
            // router's default. With neither (no provider connected) there is
            // no model to run on, and the run refuses before any dispatch.
            const runModelRef = resolveRunModelRef({
              cfg: params.config,
              provider: params.provider,
              model: params.model,
            });
            if (!runModelRef) {
              throw noModelToRunOnFailure(params.config, undefined, isOperatorRun(params, turnOrigin));
            }
            let provider = runModelRef.provider;
            let modelId = runModelRef.model;
            const agentDir = params.agentDir ?? resolvePlayerOneCodingAgentDir();
            // An explicit account probe has no outer model-fallback loop, but it must
            // still take the runner's FailoverError path. Otherwise an assistant-side
            // provider failure can resolve as an error payload and be mistaken for a
            // successful probe by a direct caller.
            const modelsBehind =
              params.authProfileProbe === true ||
              params.callerHasFallbacks === true ||
              // The model an agent switched away from is queued behind the new one, in a chat with no fallbacks too.
              params.callerHasNextCandidate === true ||
              (params.callerNamesRule !== true &&
                hasConfiguredModelFallbacks({
                  cfg: params.config,
                  agentId: params.agentId,
                  sessionKey: params.sessionKey,
                }));
            const fallbackConfigured = modelsBehind || params.callerNamesRule === true;
            await ensurePlayerOneModelsJson(params.config, agentDir);

            // Run before_model_resolve hooks early so plugins can override the
            // provider/model before resolveModel().
            //
            // Legacy compatibility: before_agent_start is also checked for override
            // fields if present. New hook takes precedence when both are set.
            let modelResolveOverride: { providerOverride?: string; modelOverride?: string } | undefined;
            let legacyBeforeAgentStartResult: PluginHookBeforeAgentStartResult | undefined;
            const hookRunner = resolveGenericPluginHookRunner({
              agentId: workspaceResolution.agentId,
              load: getGlobalHookRunner,
            });
            const hookCtx = {
              agentId: workspaceResolution.agentId,
              sessionKey: params.sessionKey,
              sessionId: params.sessionId,
              workspaceDir: resolvedWorkspace,
              messageProvider: params.messageProvider ?? undefined,
              trigger: params.trigger,
              channelId: params.messageChannel ?? params.messageProvider ?? undefined,
            };
            if (hookRunner?.hasHooks("before_model_resolve")) {
              try {
                modelResolveOverride = await hookRunner.runBeforeModelResolve({ prompt: params.prompt }, hookCtx);
              } catch (hookErr) {
                log.warn(`before_model_resolve hook failed: ${String(hookErr)}`);
              }
            }
            if (hookRunner?.hasHooks("before_agent_start")) {
              try {
                legacyBeforeAgentStartResult = await hookRunner.runBeforeAgentStart({ prompt: params.prompt }, hookCtx);
                modelResolveOverride = {
                  providerOverride:
                    modelResolveOverride?.providerOverride ?? legacyBeforeAgentStartResult?.providerOverride,
                  modelOverride: modelResolveOverride?.modelOverride ?? legacyBeforeAgentStartResult?.modelOverride,
                };
              } catch (hookErr) {
                log.warn(`before_agent_start hook (legacy model resolve path) failed: ${String(hookErr)}`);
              }
            }
            // Hook overrides only apply to the primary attempt. A fallback retry is
            // running a candidate from the regular fallback chain; re-applying the
            // override here would clamp every candidate to the same (failing) model
            // and defeat fallback entirely (live hit: a voice session pinned to a
            // broken test model failed all candidates with "Unknown model:
            // <override>"). The override had its chance on attempt one.
            if (params.isFallbackRetry || params.onlyAccountId) {
              if (modelResolveOverride?.providerOverride || modelResolveOverride?.modelOverride) {
                log.info(`[hooks] ignoring model override (candidate ${provider}/${modelId} stands)`);
              }
            } else {
              if (modelResolveOverride?.providerOverride) {
                provider = modelResolveOverride.providerOverride;
                log.info(`[hooks] provider overridden to ${provider}`);
              }
              if (modelResolveOverride?.modelOverride) {
                modelId = modelResolveOverride.modelOverride;
                log.info(`[hooks] model overridden to ${modelId}`);
              }
            }

            // Asked of the model the run is really on, hooks included, for the callers with no walk ahead of them (a
            // compaction, an extension's call). An account's own test still runs.
            const providerOff =
              params.authProfileProbe === true || params.promptDryRun === true
                ? undefined
                : providerOffFailure({ provider, model: modelId });
            if (providerOff) {
              throw providerOff;
            }

            // The picked account is asked for before its model is looked up: the lookup leaves out a provider whose
            // extension can't be read, and a model that isn't found sends the turn to another one, which would pay.
            const pickUnableBeforeLookup = (): FailoverError | undefined => {
              const given =
                params.authProfileIdSource === "user" &&
                params.authProfileId &&
                (params.allowedProfileIds === undefined || params.allowedProfileIds.includes(params.authProfileId))
                  ? params.authProfileId
                  : undefined;
              if (!params.pickedAccountId && !given) {
                return undefined;
              }
              const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
              const poolId = params.poolId?.trim();
              const unableToServe = (pickedAccountId: string | undefined) =>
                pickedAccountUnableToServe({
                  store,
                  pickedAccountId,
                  provider,
                  model: modelId,
                  ...(poolId ? { poolId } : {}),
                  ...(params.config ? { config: params.config } : {}),
                });
              const pick = unableToServe(params.pickedAccountId);
              if (pick) {
                return pick;
              }
              // An account given as a person's own by a caller that hands no pick: here only while it can't be checked.
              const own = unableToServe(given);
              return own?.code === EXTENSION_STATE_UNREADABLE_ERROR_CODE ? own : undefined;
            };
            const unableBefore = pickUnableBeforeLookup();
            if (unableBefore) {
              throw unableBefore;
            }
            const initialResolved = await resolveModelAsync(provider, modelId, agentDir, params.config, {
              waitForProviderList: { signal: params.abortSignal },
            });
            if (!initialResolved.model) {
              // The list can also turn unreadable during the lookup.
              const unableSince = pickUnableBeforeLookup();
              if (unableSince) {
                throw unableSince;
              }
              // code marks this as a RESOLUTION-time failure (no session activity
              // yet) -- provider-surfaced model_not_found (e.g. a 403 region gate)
              // arrives without it, after the user turn persisted.
              throw new FailoverError(initialResolved.error ?? `Unknown model: ${provider}/${modelId}`, {
                reason: "model_not_found",
                code: MODEL_RESOLUTION_ERROR_CODE,
                provider,
                model: modelId,
              });
            }
            let model = initialResolved.model;
            let authStorage = initialResolved.authStorage;
            let modelRegistry = initialResolved.modelRegistry;
            let runtimeModel = model;

            const resolveModelContextWindow = (candidate: typeof model) =>
              resolveContextWindowInfo({
                cfg: params.config,
                provider,
                modelId,
                modelContextWindow: candidate.contextWindow,
                ...((candidate as { contextWindowKnown?: boolean }).contextWindowKnown === false
                  ? { modelContextWindowKnown: false }
                  : {}),
                defaultTokens: DEFAULT_CONTEXT_TOKENS, // secret-scan-ok: token count constant
              });
            // Apply the resolved context window to Pi's model so native compaction,
            // notices, and the provider output-allowance guard share the same effective
            // window (both when capped smaller and when overriding a discovery placeholder).
            const toEffectiveModel = (candidate: typeof model, info: ReturnType<typeof resolveModelContextWindow>) =>
              info.tokens !== candidate.contextWindow ? { ...candidate, contextWindow: info.tokens } : candidate;

            let ctxInfo = resolveModelContextWindow(runtimeModel);
            let effectiveModel = toEffectiveModel(runtimeModel, ctxInfo);
            const ctxGuard = evaluateContextWindowGuard({
              info: ctxInfo,
              warnBelowTokens: CONTEXT_WINDOW_WARN_BELOW_TOKENS,
              hardMinTokens: CONTEXT_WINDOW_HARD_MIN_TOKENS,
            });
            if (ctxGuard.shouldWarn) {
              log.warn(
                `low context window: ${provider}/${modelId} ctx=${ctxGuard.tokens} (warn<${CONTEXT_WINDOW_WARN_BELOW_TOKENS}) source=${ctxGuard.source}`,
              );
            }
            if (ctxGuard.shouldBlock) {
              log.error(
                `blocked model (context window too small): ${provider}/${modelId} ctx=${ctxGuard.tokens} (min=${CONTEXT_WINDOW_HARD_MIN_TOKENS}) source=${ctxGuard.source}`,
              );
              throw new FailoverError(
                `Model context window too small (${ctxGuard.tokens} tokens). Minimum is ${CONTEXT_WINDOW_HARD_MIN_TOKENS}.`,
                { reason: "unknown", provider, model: modelId },
              );
            }

            // Same shape as the context-window guard above: a capability this run
            // needs is missing, so hand the chain its next candidate before any
            // session activity. Without it a fallback onto a `supportsTools: false`
            // model empties the whole per-turn tool array and the chat keeps
            // answering with every tool reporting "not found" (old tracker #283).
            const fallbackTransition = params.fallbackTransition;
            if (
              fallbackTransition &&
              (await fallbackDropsToolSupport({
                fallbackTransition,
                disableTools: params.disableTools,
                candidateModel: effectiveModel,
                resolvePreviousModel: async () =>
                  (
                    await resolveModelAsync(
                      fallbackTransition.fromProvider,
                      fallbackTransition.fromModel,
                      agentDir,
                      params.config,
                    )
                  ).model,
              }))
            ) {
              const message = fallbackToolSupportErrorMessage(fallbackTransition);
              log.error(`blocked fallback candidate (no tool support): ${provider}/${modelId}`);
              throw new FailoverError(message, { reason: "unknown", provider, model: modelId });
            }

            let authStore = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
            const refreshAuthStore = (): void => {
              try {
                const fresh = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
                if (
                  fresh?.profiles &&
                  Object.keys(fresh.profiles).length > 0 &&
                  !getAuthStoreLoadError(agentDir) &&
                  !getAuthStoreLoadError(undefined)
                ) {
                  authStore = fresh;
                }
              } catch {
                // Keep the current in-memory store if disk reload fails.
              }
            };
            const preferredProfileId = params.authProfileId?.trim() || undefined;
            // A pin (user or auto) is a PREFERENCE that yields to cooldown, never a
            // hard lock. `selectAuthProfile` owns the choice: it honours the preference
            // when the account is healthy, otherwise rotates to a non-cooled sibling
            // (notifying when a user pin was passed over), and the pin recovers
            // automatically once its cooldown lifts.
            const preferredSource: AccountPreferenceSource = params.authProfileIdSource === "user" ? "user" : "auto";
            // The cooldown-aware candidate order (available first, cooled last). Used
            // for the retry-cap scale and the all-cooled failover reason; the per-pick
            // account choice goes through `selectAuthProfile` below.
            const activePoolId = params.poolId?.trim() || undefined;
            // Whatever chose this model (a channel's setting, a heartbeat's, the agent's own switch), the pool only
            // stands in while the chat's pools can't be read, so none of its accounts may pay.
            const withoutSignIn = params.poolStoreUnavailableFenced
              ? accountsWithoutSignIn({
                  provider,
                  profileId: preferredProfileId,
                  allowedProfileIds: params.allowedProfileIds,
                  store: authStore,
                  cfg: params.config,
                })
              : undefined;
            if (withoutSignIn && !withoutSignIn.usable) {
              throw new FailoverError(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL, {
                reason: "auth",
                provider,
                model: modelId,
              });
            }
            const hasHardPoolFence = isHardPoolFenceId(activePoolId);
            // The chat's own account stands in for a removed one only among these: none that needs a sign-in while the
            // pools can't be read.
            const mayUse = withoutSignIn ? withoutSignIn.allowedProfileIds : params.allowedProfileIds;
            // Read after every wait (the chat's lane, a turn slot, a router's rest), during which the account can go.
            const isStored = (id: string | undefined): id is string => Boolean(id && authStore.profiles?.[id]);
            const routeRecord = params.routeAccount
              ? removedRouteAccountRecord(params.routeAccount.profileId, isStored)
              : undefined;
            const ownAccount = routeRecord
              ? [preferredSource === "user" ? preferredProfileId : undefined, mayUse?.[0]].find(isStored)
              : undefined;
            if (routeRecord && ownAccount) {
              params.routeAccount?.onRemoved(routeRecord, ownAccount);
            }
            const removedRouteRecord = ownAccount ? undefined : routeRecord;
            const allowedProfileIds = ownAccount ? [ownAccount] : mayUse;
            const namedPreferred =
              preferredProfileId &&
              preferredSource === "user" &&
              (allowedProfileIds === undefined || allowedProfileIds.includes(preferredProfileId))
                ? [preferredProfileId]
                : undefined;
            const preferredInActivePool = (() => {
              // Every pool's own list, Default's included once it exists (D-1207 review P2-5).
              if (!preferredProfileId || !isPoolListFenced(activePoolId)) {
                return true;
              }
              try {
                const pool = readAccountPool(activePoolId || DEFAULT_ACCOUNT_POOL_ID);
                return Boolean(pool?.accountOrder.includes(preferredProfileId));
              } catch {
                return false;
              }
            })();
            const preferredCred = preferredProfileId ? authStore.profiles?.[preferredProfileId] : undefined;
            if (
              preferredCred &&
              isVirtualAccountCredential(preferredCred) &&
              !getVirtualAccountAdapter(preferredCred.via.adapter)
            ) {
              ensureVirtualAccountAdapterLoaded(preferredCred.via.adapter, params.config);
            }
            const preferredExtensionUnknown = Boolean(
              preferredProfileId &&
              preferredCred &&
              isNamedAccountPinSource(params.authProfileIdSource ?? preferredSource) &&
              preferredInActivePool &&
              (allowedProfileIds === undefined || allowedProfileIds.includes(preferredProfileId)) &&
              credentialExtensionState(preferredCred) === "unknown",
            );
            const effectiveAllowedProfileIds = preferredExtensionUnknown ? [preferredProfileId!] : allowedProfileIds;
            // The extension list can turn unreadable while the run waits: the turn then stops on the pick, with its reason.
            const pickUnable =
              pickedAccountUnableToServe({
                store: authStore,
                pickedAccountId: params.pickedAccountId,
                provider,
                model: modelId,
                ...(activePoolId ? { poolId: activePoolId } : {}),
                ...(params.config ? { config: params.config } : {}),
              }) ??
              (preferredExtensionUnknown && preferredCred && !mayCredentialExtensionServe(preferredCred)
                ? pickedAccountExtensionFailure(preferredCred, {
                    provider,
                    model: modelId,
                    profileId: preferredProfileId!,
                  })
                : undefined);
            const preferredAbsentDirectSubCred =
              preferredProfileId &&
              preferredInActivePool &&
              (effectiveAllowedProfileIds === undefined || effectiveAllowedProfileIds.includes(preferredProfileId)) &&
              isAbsentDirectSubscriptionProfile(
                authStore.profiles?.[preferredProfileId],
                normalizeProviderIdForAuth(provider),
              )
                ? authStore.profiles[preferredProfileId]
                : undefined;
            const preferredRemovedRecord =
              preferredProfileId &&
              isNamedAccountPinSource(params.authProfileIdSource ?? preferredSource) &&
              !authStore.profiles?.[preferredProfileId] &&
              (effectiveAllowedProfileIds === undefined || effectiveAllowedProfileIds.includes(preferredProfileId))
                ? removedDirectAccountRecordIfSingleStore(preferredProfileId, (id) => Boolean(authStore.profiles?.[id]))
                : undefined;
            let allProfileCandidates: string[];
            let poolFenced = false;
            const explicitModelUse = params.operatorPickedModel === true ? ("on-purpose" as const) : undefined;
            if (preferredAbsentDirectSubCred || preferredRemovedRecord || removedRouteRecord) {
              allProfileCandidates = [];
            } else if (hasHardPoolFence) {
              const fenced = resolveAuthProfileOrderForUse({
                cfg: params.config,
                store: authStore,
                provider,
                modelId,
                ...(activePoolId ? { poolId: activePoolId } : {}),
                ...(effectiveAllowedProfileIds !== undefined ? { allowedProfiles: effectiveAllowedProfileIds } : {}),
                // Chat picks an account by itself, so one kept out of automatic
                // use leaves the order, unless the user named it for this chat.
                routableFor: "chat",
                ...(explicitModelUse ? { use: explicitModelUse } : {}),
                ...(namedPreferred ? { named: namedPreferred } : {}),
                turnContext,
              });
              allProfileCandidates = fenced.order;
              poolFenced = fenced.poolFenced === true;
            } else {
              allProfileCandidates = resolveAuthProfileOrder({
                cfg: params.config,
                store: authStore,
                provider,
                modelId,
                ...(activePoolId ? { poolId: activePoolId } : {}),
                ...(effectiveAllowedProfileIds !== undefined ? { allowedProfiles: effectiveAllowedProfileIds } : {}),
                // Chat picks an account by itself, so one kept out of automatic
                // use leaves the order, unless the user named it for this chat.
                routableFor: "chat",
                ...(explicitModelUse ? { use: explicitModelUse } : {}),
                ...(namedPreferred ? { named: namedPreferred } : {}),
                turnContext,
              });
              if (
                allProfileCandidates.length === 0 &&
                authStore?.profiles &&
                Object.keys(authStore.profiles).length > 0
              ) {
                poolFenced =
                  resolveAuthProfileOrderForUse({
                    cfg: params.config,
                    store: authStore,
                    provider,
                    modelId,
                    ...(activePoolId ? { poolId: activePoolId } : {}),
                    ...(effectiveAllowedProfileIds !== undefined
                      ? { allowedProfiles: effectiveAllowedProfileIds }
                      : {}),
                    routableFor: "chat",
                    ...(explicitModelUse ? { use: explicitModelUse } : {}),
                    ...(namedPreferred ? { named: namedPreferred } : {}),
                    turnContext,
                  }).poolFenced === true;
              }
            }
            const effectivePreferredProfileId =
              preferredProfileId &&
              (effectiveAllowedProfileIds === undefined || effectiveAllowedProfileIds.includes(preferredProfileId)) &&
              // A chat's own account its switches or router pause keep from this turn is not used, pinned or not.
              accountUseRefusal(authStore, preferredProfileId, turnContext) === undefined &&
              !isProfileDisabledUpstream(authStore, preferredProfileId) &&
              switchedOffRouterOf(authStore, preferredProfileId) === undefined &&
              // Once a pool's list applies, Default's included (D-1207 review P2-5), a pick outside it is never used.
              ((!isPoolListFenced(activePoolId) && !poolFenced) || allProfileCandidates.includes(preferredProfileId))
                ? preferredProfileId
                : undefined;
            const isIsolatedAuthProfileProbe = Boolean(params.authProfileProbe && effectivePreferredProfileId);
            // The provider allows no move between accounts: the turn's own is its only one, until that account itself
            // turns out not to be usable.
            const heldTo =
              effectivePreferredProfileId !== undefined &&
              staysOnItsAccount({ store: authStore, profileId: effectivePreferredProfileId, provider, modelId })
                ? effectivePreferredProfileId
                : heldTurnAccount(turnAccounts, { store: authStore, provider, modelId });
            let onlyAccount = heldTo !== undefined && allProfileCandidates.includes(heldTo) ? [heldTo] : undefined;
            const profileCandidates = isIsolatedAuthProfileProbe
              ? [effectivePreferredProfileId as string]
              : (onlyAccount ?? allProfileCandidates);
            // Every account the run could still come to, should its only one turn out not to be usable.
            const selectionCandidates = isIsolatedAuthProfileProbe ? profileCandidates : allProfileCandidates;
            const hasAuthProfiles = profileCandidates.length > 0;
            // Accounts already tried this run -- `selectAuthProfile` excludes these so a
            // failed/rotated-off account is never re-picked within the same run.
            const triedProfiles = new Set<string>();
            // Accounts this run saw a genuine limit on: the move off one is kept even before its usage cooldown is
            // written (T-b9d12684d84c).
            const limitedProfiles = new Set<string>();
            // The account whose last refusal was too many requests open (`isBusyAccountRefusal`). Nothing rests it, so a
            // user's pin on it hands over this turn alone: a pin picks the model, through the accounts that serve it.
            let busyProfileId: string | undefined;
            // Accounts removed during this run (T-1211): only permanent absence (`virtual_account_missing`, or an id
            // still missing after store refresh) re-places via `placeMovingSession` and moves the auto session row for
            // good. Transient holds (`connection_unhealthy`) and model/wire mismatches rotate for this turn only.
            const unavailableProfiles = new Set<string>();
            // Accounts their router is resting after a provider overload. No cooldown is written, since the account is
            // at no limit, so this is what lets the turn leave one it is pinned to.
            const routerPausedProfiles = new Set<string>();
            const isRemovedAccountTransportError = (error: OutboundTransportError | undefined): boolean =>
              error?.reason === "virtual_account_missing";
            const movesAtLimit = (profileId: string): boolean =>
              limitedProfiles.has(profileId) ||
              isProfileInUsageCooldown(authStore, profileId) ||
              isProfileModelInCooldown(authStore, profileId, modelId);
            const movesForPlacement = (profileId: string): boolean =>
              movesAtLimit(profileId) ||
              unavailableProfiles.has(profileId) ||
              routerPausedProfiles.has(profileId) ||
              isAccountResting(profileId, modelId) ||
              !authStore.profiles?.[profileId];
            // The placed account the session's row names, as this run has written it. A move off it at a limit is
            // written on the row the moment the run leaves it (A-1125-18), not only when the turn ends well: a turn
            // that then fails, a restart mid-turn, the chat's title and a side question all follow the new account.
            // A move for any other reason is written once the new account has answered (`stayOnAnsweringAccount`).
            // A run with its own model writes none (`keepSessionAccount`).
            let rowAccount: string | undefined =
              preferredSource === "auto" && !params.keepSessionAccount ? effectivePreferredProfileId : undefined;
            // A fallback model's account says nothing of the chat's own model, and a heartbeat's nothing of the chat's.
            const mayStay =
              (!params.isFallbackRetry || params.retriesOwnModel === true) && isRepeatableSessionTurn(params);
            // The account the turn's default or rule names is no pick for this chat: it stays where it moved from that.
            // So does a thread that leaves the account in its parent's model, which isn't on the thread's row.
            const leftRoute = (from: string | undefined) =>
              mayStay &&
              from !== undefined &&
              (from === params.routeAccount?.profileId || from === params.pickedAccountId)
                ? { fromRoute: true }
                : {};
            // #732: an account that refused THIS model inside the memo window
            // starts the run already passed over, so a pinned chat stops
            // knocking on the same door every turn. When every account has
            // refused, the walk leaves the model rather than the provider.
            // A router's derived account serves only its own models (router full integration, S3).
            const profilesRefusingThisModel = [
              ...new Set([
                ...profilesRefusingModel({
                  provider,
                  modelId,
                  profileIds: selectionCandidates,
                }),
                ...virtualProfilesNotServingModel({
                  profiles: authStore.profiles,
                  profileIds: selectionCandidates,
                  modelId,
                }),
              ]),
            ];
            for (const refusing of profilesRefusingThisModel) {
              triedProfiles.add(refusing);
            }
            const everyAccountRefusedModel =
              hasAuthProfiles && profileCandidates.every((id) => profilesRefusingThisModel.includes(id));

            const initialThinkLevel = params.thinkLevel ?? "off";
            let thinkLevel = initialThinkLevel;
            const attemptedThinking = new Set<ThinkLevel>();
            // The effort a call ran at when it spent its whole output on
            // thinking, and the lower one the run continued it at (#87).
            let thinkingSpentAt: ThinkLevel | undefined;
            let thinkingSpentContinueAt: ThinkLevel | undefined;
            let apiKeyInfo: ApiKeyInfo | null = null;
            let credentialType: ApiKeyInfo["mode"] | undefined;
            let accountKind: ApiKeyInfo["accountKind"];
            let lastProfileId: string | undefined;
            let runtimeAuthState: RuntimeAuthState | null = null;
            const latestCredentialRevisions = new Map<string, number>();
            const latestRuntimeApiKeys = new Map<string, { revision: number; apiKey: string }>();
            let boundCredentialProfileId: string | undefined;
            let unsubscribeBoundCredentialUpdates: (() => void) | undefined;
            let runtimeAuthRefreshCancelled = false;
            const hasRefreshableRuntimeAuth = () => Boolean(runtimeAuthState?.sourceApiKey.trim());

            const clearRuntimeAuthRefreshTimer = () => {
              if (!runtimeAuthState?.refreshTimer) {
                return;
              }
              clearTimeout(runtimeAuthState.refreshTimer);
              runtimeAuthState.refreshTimer = undefined;
            };

            const stopRuntimeAuthRefreshTimer = () => {
              if (!runtimeAuthState) {
                return;
              }
              runtimeAuthRefreshCancelled = true;
              clearRuntimeAuthRefreshTimer();
            };

            const refreshRuntimeAuth = async (reason: string): Promise<void> => {
              if (!runtimeAuthState) {
                return;
              }
              if (runtimeAuthState.refreshInFlight) {
                await runtimeAuthState.refreshInFlight;
                return;
              }
              runtimeAuthState.refreshInFlight = (async () => {
                const sourceApiKey = runtimeAuthState?.sourceApiKey.trim() ?? "";
                if (!sourceApiKey) {
                  throw new Error(`Runtime auth refresh requires a source credential.`);
                }
                log.debug(`Refreshing runtime auth for ${runtimeModel.provider} (${reason})...`);
                const preparedAuth = await prepareProviderRuntimeAuth({
                  provider: runtimeModel.provider,
                  config: params.config,
                  workspaceDir: resolvedWorkspace,
                  env: process.env,
                  context: {
                    config: params.config,
                    agentDir,
                    workspaceDir: resolvedWorkspace,
                    env: process.env,
                    provider: runtimeModel.provider,
                    modelId,
                    model: runtimeModel,
                    apiKey: sourceApiKey,
                    authMode: runtimeAuthState?.authMode ?? "unknown",
                    profileId: runtimeAuthState?.profileId,
                  },
                });
                if (!preparedAuth?.apiKey) {
                  throw new Error(`Provider "${runtimeModel.provider}" does not support runtime auth refresh.`);
                }
                authStorage.setRuntimeApiKey(runtimeModel.provider, preparedAuth.apiKey);
                if (preparedAuth.baseUrl) {
                  runtimeModel = { ...runtimeModel, baseUrl: preparedAuth.baseUrl };
                  effectiveModel = { ...effectiveModel, baseUrl: preparedAuth.baseUrl };
                }
                runtimeAuthState = {
                  ...runtimeAuthState,
                  expiresAt: preparedAuth.expiresAt,
                };
                if (preparedAuth.expiresAt) {
                  const remaining = preparedAuth.expiresAt - Date.now();
                  log.debug(
                    `Runtime auth refreshed for ${runtimeModel.provider}; expires in ${Math.max(0, Math.floor(remaining / 1000))}s.`,
                  );
                }
              })()
                .catch((err) => {
                  log.warn(`Runtime auth refresh failed for ${runtimeModel.provider}: ${describeUnknownError(err)}`);
                  throw err;
                })
                .finally(() => {
                  if (runtimeAuthState) {
                    runtimeAuthState.refreshInFlight = undefined;
                  }
                });
              await runtimeAuthState.refreshInFlight;
            };

            const scheduleRuntimeAuthRefresh = (): void => {
              if (!runtimeAuthState || runtimeAuthRefreshCancelled) {
                return;
              }
              if (!hasRefreshableRuntimeAuth()) {
                log.warn(
                  `Skipping runtime auth refresh scheduling for ${runtimeModel.provider}; source credential missing.`,
                );
                return;
              }
              if (!runtimeAuthState.expiresAt) {
                return;
              }
              clearRuntimeAuthRefreshTimer();
              const now = Date.now();
              const refreshAt = runtimeAuthState.expiresAt - RUNTIME_AUTH_REFRESH_MARGIN_MS;
              const delayMs = Math.max(RUNTIME_AUTH_REFRESH_MIN_DELAY_MS, refreshAt - now);
              const timer = setTimeout(() => {
                if (runtimeAuthRefreshCancelled) {
                  return;
                }
                refreshRuntimeAuth("scheduled")
                  .then(() => scheduleRuntimeAuthRefresh())
                  .catch(() => {
                    if (runtimeAuthRefreshCancelled) {
                      return;
                    }
                    const retryTimer = setTimeout(() => {
                      if (runtimeAuthRefreshCancelled) {
                        return;
                      }
                      refreshRuntimeAuth("scheduled-retry")
                        .then(() => scheduleRuntimeAuthRefresh())
                        .catch(() => undefined);
                    }, RUNTIME_AUTH_REFRESH_RETRY_MS);
                    const activeRuntimeAuthState = runtimeAuthState;
                    if (activeRuntimeAuthState) {
                      activeRuntimeAuthState.refreshTimer = retryTimer;
                    }
                    if (runtimeAuthRefreshCancelled && activeRuntimeAuthState) {
                      clearTimeout(retryTimer);
                      activeRuntimeAuthState.refreshTimer = undefined;
                    }
                  });
              }, delayMs);
              runtimeAuthState.refreshTimer = timer;
              if (runtimeAuthRefreshCancelled) {
                clearTimeout(timer);
                runtimeAuthState.refreshTimer = undefined;
              }
            };

            const resolveAuthProfileFailoverReason = (params: {
              allInCooldown: boolean;
              message: string;
              profileIds?: Array<string | undefined>;
            }): FailoverReason => {
              if (params.allInCooldown) {
                const profileIds = (params.profileIds ?? profileCandidates).filter(
                  (id): id is string => typeof id === "string" && id.length > 0,
                );
                return (
                  resolveProfilesUnavailableReason({
                    store: authStore,
                    profileIds,
                    modelId,
                  }) ?? "unknown"
                );
              }
              const classified = classifyFailoverReason(params.message);
              return classified ?? "auth";
            };

            const throwAuthProfileFailover = (params: {
              allInCooldown: boolean;
              message?: string;
              error?: unknown;
            }): never => {
              // Name WHO is usage-limited and WHEN it resets instead of an opaque
              // "no available auth profile": with a single subscription account in a
              // 5h/weekly window this line IS the user-facing explanation.
              const fallbackMessage = (() => {
                const generic = `No available auth profile for ${provider} (all in cooldown or unavailable).`;
                if (!params.allInCooldown) {
                  return generic;
                }
                const candidateIds = profileCandidates.filter(
                  (id): id is string => typeof id === "string" && id.length > 0,
                );
                // Ruling 27: when every candidate account's refresh chain is known
                // dead, say so for all of them -- the singular "this account" is
                // true only when one account existed.
                if (
                  candidateIds.length > 0 &&
                  candidateIds.every((id) =>
                    hasTerminalOAuthRefreshEvidence(authStore.usageStats?.[id]?.oauthRefreshFailure),
                  )
                ) {
                  return `OAuth session for ${provider} can no longer be refreshed on any account. Reconnect this provider's accounts.`;
                }
                const usageMessage = describeUnavailableAccounts({
                  store: authStore,
                  profileIds: candidateIds,
                  providerLabel: providerDisplayName(provider),
                  modelId,
                  turn: turnContext,
                  // A sandboxed session reads the accounts by their stand-ins; a check that cannot tell reads as one.
                  ...(isSandboxedSession() ? { standIn: sandboxedAccountRef } : {}),
                }).message;
                if (!usageMessage) {
                  return generic;
                }
                // Every account usage-limited or per-model cooled -> the sentence stands alone; a mix of
                // usage and transient cooldowns keeps the generic lead-in as context.
                const allUsageOrModelCooled = candidateIds.every(
                  (id) => isProfileInUsageCooldown(authStore, id) || isProfileModelInCooldown(authStore, id, modelId),
                );
                return allUsageOrModelCooled ? usageMessage : `${generic} ${usageMessage}`;
              })();
              const message =
                params.message?.trim() ||
                (params.error ? describeUnknownError(params.error).trim() : "") ||
                fallbackMessage;
              // A3: every account is a Player One AI plan resting because its allowance is used up: the turn ends
              // with the used-up card, as the refusal that rested it did.
              const planUsedUp = params.allInCooldown
                ? playerOnePlanUsedUpWhileResting({
                    store: authStore,
                    profileIds: profileCandidates,
                    model: modelId,
                    now: Date.now(),
                  })
                : undefined;
              if (planUsedUp) {
                throw planUsedUp;
              }
              const reason = resolveAuthProfileFailoverReason({
                allInCooldown: params.allInCooldown,
                message,
                profileIds: profileCandidates,
              });
              if (fallbackConfigured) {
                const nowMs = Date.now();
                const soonestCooldown = params.allInCooldown
                  ? getSoonestCooldownExpiry(authStore, profileCandidates, modelId, nowMs)
                  : null;
                const retryAfterMs =
                  soonestCooldown !== null && Number.isFinite(soonestCooldown) && soonestCooldown > nowMs
                    ? soonestCooldown - nowMs
                    : undefined;
                throw new FailoverError(message, {
                  reason,
                  provider,
                  model: modelId,
                  status: resolveFailoverStatus(reason),
                  ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
                  cause: params.error,
                });
              }
              if (params.error instanceof Error) {
                throw params.error;
              }
              throw new Error(message);
            };

            const installLatestRuntimeApiKey = (profileId: string): void => {
              const latest = latestRuntimeApiKeys.get(profileId);
              if (!latest || lastProfileId !== profileId) {
                return;
              }
              if (runtimeAuthState) {
                // A provider-owned prepareRuntimeAuth hook produced a derived token.
                // Keep that valid runtime token in place and only replace its source;
                // asynchronously minting a replacement here could lose the race with
                // Pi's next model call. Current canonical OAuth refresh providers use
                // their formatted OAuth key directly and do not enter this branch.
                runtimeAuthState = {
                  ...runtimeAuthState,
                  sourceApiKey: latest.apiKey, // secret-scan-ok: in-process runtime key
                };
                return;
              }
              authStorage.setRuntimeApiKey(runtimeModel.provider, latest.apiKey);
              if (apiKeyInfo?.profileId === profileId) {
                apiKeyInfo = { ...apiKeyInfo, apiKey: latest.apiKey }; // secret-scan-ok
              }
            };

            const handleCredentialUpdate = (update: AuthProfileCredentialUpdate): void => {
              const previousRevision = latestCredentialRevisions.get(update.profileId) ?? 0;
              if (update.revision <= previousRevision) {
                return;
              }
              latestCredentialRevisions.set(update.profileId, update.revision);

              // Keep future in-run account rotation off a revoked sibling credential.
              // Use the post-persist representation so vault-backed secrets remain
              // references rather than leaking resolved material into this snapshot.
              authStore.profiles[update.profileId] = structuredClone(update.storedCredential);

              const formatted = formatProviderAuthProfileApiKeyWithPlugin({
                provider: update.provider,
                config: params.config,
                workspaceDir: resolvedWorkspace,
                env: process.env,
                context: update.credential,
              });
              const apiKey = typeof formatted === "string" && formatted.trim() ? formatted : update.credential.access;
              latestRuntimeApiKeys.set(update.profileId, {
                revision: update.revision,
                apiKey,
              });
              installLatestRuntimeApiKey(update.profileId);
            };

            const unsubscribeCredentialUpdates = (): void => {
              unsubscribeBoundCredentialUpdates?.();
              unsubscribeBoundCredentialUpdates = undefined;
              boundCredentialProfileId = undefined;
              latestCredentialRevisions.clear();
              latestRuntimeApiKeys.clear();
            };

            const bindCredentialUpdates = (profileId: string | undefined): string | undefined => {
              const previousProfileId = boundCredentialProfileId;
              if (profileId === boundCredentialProfileId) {
                return previousProfileId;
              }
              unsubscribeBoundCredentialUpdates?.();
              unsubscribeBoundCredentialUpdates = undefined;
              boundCredentialProfileId = profileId;
              latestCredentialRevisions.clear();
              latestRuntimeApiKeys.clear();
              if (!profileId) {
                return previousProfileId;
              }
              unsubscribeBoundCredentialUpdates = subscribeToAuthProfileCredentialUpdates({
                storeIdentity: resolveAuthProfileStoreIdentityForProfile(agentDir, profileId),
                provider,
                profileIds: [profileId],
                onUpdate: handleCredentialUpdate,
              });
              return previousProfileId;
            };

            const resolveApiKeyForCandidate = async (candidate?: string) => {
              const previousProfileId = bindCredentialUpdates(candidate);
              if (candidate && previousProfileId !== candidate) {
                // Refresh from durable state on the initial bind and every account
                // switch. This closes the tiny save-before-subscribe window and covers
                // a sibling event that occurred while another profile was active,
                // without retaining resolved sibling secrets in a global replay cache.
                const freshStore = loadAuthProfileStoreForRuntime(agentDir, {
                  readOnly: true,
                  allowKeychainPrompt: false,
                  mode: "canonical-no-external-sync",
                });
                const freshCredential = freshStore.profiles[candidate]; // secret-scan-ok
                if (freshCredential) {
                  authStore.profiles[candidate] = freshCredential;
                }
              }
              const latest = candidate ? latestRuntimeApiKeys.get(candidate) : undefined;
              if (candidate && latest) {
                return refreshedSignInAuth({ profileId: candidate, apiKey: latest.apiKey, model: runtimeModel }); // secret-scan-ok: in-process runtime key
              }
              const pickKey = () =>
                getApiKeyForModel({
                  model: runtimeModel,
                  cfg: params.config,
                  profileId: candidate,
                  ...(candidate === undefined && (effectivePreferredProfileId ?? preferredProfileId)
                    ? { preferredProfile: effectivePreferredProfileId ?? preferredProfileId }
                    : {}),
                  ...(candidate === undefined ? { routableFor: "chat" as const } : {}),
                  ...(explicitModelUse ? { use: explicitModelUse } : {}),
                  ...(activePoolId ? { poolId: activePoolId } : {}),
                  ...(effectiveAllowedProfileIds !== undefined ? { allowedProfiles: effectiveAllowedProfileIds } : {}),
                  turnContext,
                  store: authStore,
                  agentDir,
                });
              // A refusal a sandboxed session reads names no account.
              return isSandboxedSession()
                ? runForSandboxedReader(
                    () => withStandInsInErrors(pickKey, { store: authStore, agentDir }),
                    sandboxedAccountRef,
                  )
                : pickKey();
            };

            const applyApiKeyInfo = async (candidate?: string): Promise<void> => {
              apiKeyInfo = await resolveApiKeyForCandidate(candidate);
              credentialType = apiKeyInfo.mode;
              const resolvedProfileId = apiKeyInfo.profileId ?? candidate;
              accountKind =
                apiKeyInfo.accountKind ??
                (resolvedProfileId
                  ? accountKindOfStoredProfile(authStore, resolvedProfileId, modelId, provider)
                  : undefined);
              if (!apiKeyInfo.apiKey) {
                if (apiKeyInfo.mode !== "aws-sdk") {
                  throw new Error(
                    `No API key resolved for provider "${runtimeModel.provider}" (auth mode: ${apiKeyInfo.mode}).`,
                  );
                }
                lastProfileId = resolvedProfileId;
                return;
              }
              let runtimeAuthHandled = false;
              const preparedAuth = await prepareProviderRuntimeAuth({
                provider: runtimeModel.provider,
                config: params.config,
                workspaceDir: resolvedWorkspace,
                env: process.env,
                context: {
                  config: params.config,
                  agentDir,
                  workspaceDir: resolvedWorkspace,
                  env: process.env,
                  provider: runtimeModel.provider,
                  modelId,
                  model: runtimeModel,
                  apiKey: apiKeyInfo.apiKey,
                  authMode: apiKeyInfo.mode,
                  profileId: apiKeyInfo.profileId,
                },
              });
              if (preparedAuth?.baseUrl) {
                runtimeModel = { ...runtimeModel, baseUrl: preparedAuth.baseUrl };
                effectiveModel = { ...effectiveModel, baseUrl: preparedAuth.baseUrl };
              }
              if (preparedAuth?.apiKey) {
                authStorage.setRuntimeApiKey(runtimeModel.provider, preparedAuth.apiKey);
                runtimeAuthState = {
                  sourceApiKey: apiKeyInfo.apiKey,
                  authMode: apiKeyInfo.mode,
                  profileId: apiKeyInfo.profileId,
                  expiresAt: preparedAuth.expiresAt,
                };
                if (preparedAuth.expiresAt) {
                  scheduleRuntimeAuthRefresh();
                }
                runtimeAuthHandled = true;
              }
              if (runtimeAuthHandled) {
                // Plugin-owned runtime auth already stored the exchanged credential.
              } else {
                authStorage.setRuntimeApiKey(runtimeModel.provider, apiKeyInfo.apiKey);
                runtimeAuthState = null;
              }
              lastProfileId = apiKeyInfo.profileId;
              if (lastProfileId) {
                installLatestRuntimeApiKey(lastProfileId);
              }
            };

            // The account-level last-resort probe: when EVERY eligible account is
            // cooled, allow ONE best-effort attempt on a cooled account -- for
            // transient reasons only, a deliberate usage cooldown is never probed away
            // here -- instead of hard-failing. Reason-gated + one-shot, as before.
            const allCandidatesCooled =
              hasAuthProfiles && profileCandidates.every((id) => isProfileUnavailableForModel(authStore, id, modelId));
            const unavailableReason = allCandidatesCooled
              ? (resolveProfilesUnavailableReason({
                  store: authStore,
                  profileIds: profileCandidates,
                  modelId,
                }) ?? "unknown")
              : null;
            const trialModelCooldownProbe =
              params.allowTransientCooldownProbe === true &&
              allCandidatesCooled &&
              isPlayerOneTrialProvider(provider) &&
              profileCandidates.length === 1 &&
              isPlayerOneTrialAccount(profileCandidates[0]) &&
              storedProfileBill(authStore, profileCandidates[0], modelId, provider) === "cannot_bill" &&
              !isProfileInCooldown(authStore, profileCandidates[0]) &&
              !isProfileInUsageCooldown(authStore, profileCandidates[0]) &&
              isProfileModelInCooldown(authStore, profileCandidates[0], modelId);
            let trialModelCooldownProbeProfileId: string | undefined;
            let cooldownProbeAvailable =
              isIsolatedAuthProfileProbe ||
              trialModelCooldownProbe ||
              (params.allowTransientCooldownProbe === true &&
                allCandidatesCooled &&
                // The walk has already judged why a turn held to one account may ask it at rest.
                (params.onlyAccountId !== undefined || shouldAllowCooldownProbeForReason(unavailableReason)) &&
                // A deliberate usage cooldown or per-model cooldown with a future reset is never
                // probed away (the promise the comment above makes): skip it so the run fails over
                // to the next eligible model immediately.
                !profileCandidates.every(
                  (id) => isProfileInUsageCooldown(authStore, id) || isProfileModelInCooldown(authStore, id, modelId),
                ));

            // Surface a one-line notice when a USER pin is passed over because it is
            // cooled (or rotated off mid-run) and a healthy sibling is used instead.
            const announcedPinYields = new Set<string>();
            // Why the pinned account gave way in this run, once it has: each further account of the turn is told too.
            // `noLimit`: whatever rest the account has is no limit, so the line names none.
            type PinYieldReason = { unavailable?: boolean; busy?: boolean; noLimit?: boolean };
            let pinGaveWay: { profileId: string; why?: PinYieldReason } | undefined;
            const notifyPinYield = (
              pinnedProfileId: string,
              servedProfileId: string | undefined,
              opts?: PinYieldReason,
            ) => {
              log.warn(
                opts?.busy
                  ? `auth profile "${pinnedProfileId}" is busy with other requests for ${provider}/${modelId}; using "${
                      servedProfileId ?? "fallback"
                    }" for this turn`
                  : `auth profile "${pinnedProfileId}" is rate-limited or temporarily unavailable for ${provider}/${modelId}; using "${
                      servedProfileId ?? "fallback"
                    }" until it recovers`,
              );
              if (!servedProfileId || servedProfileId === pinnedProfileId) {
                return;
              }
              pinGaveWay = { profileId: pinnedProfileId, ...(opts ? { why: opts } : {}) };
              const dedupeKey = `${pinnedProfileId}->${servedProfileId}`;
              if (announcedPinYields.has(dedupeKey)) {
                return;
              }
              announcedPinYields.add(dedupeKey);
              // A sandboxed or non-owner session's agent reads the notice: it names the accounts by their stand-ins,
              // never their owners, and the operator's own sentence rides along for the operator's view.
              // A check that fails reads as sandboxed: the operator still gets the names through `operatorText`.
              const standInSession =
                isSandboxedSession() ||
                params.senderIsOwner === false ||
                withholdsOperatorFacts({
                  sessionKey: params.sessionKey,
                  telephonyTurn: params.telephonyTurn,
                  senderIsOwner: params.senderIsOwner,
                }) ||
                withholdsMemoryNotes({
                  sessionKey: params.sessionKey,
                  telephonyTurn: params.telephonyTurn,
                  senderIsOwner: params.senderIsOwner,
                });
              const notice = formatPinYieldNotice({
                ...(opts?.busy ? { busy: true } : {}),
                store: opts?.noLimit ? withoutRestOf(authStore, pinnedProfileId) : authStore,
                pinnedProfileId,
                servedProfileId,
                modelId,
                inPool: isPoolListFenced(activePoolId),
                ...(opts?.unavailable ? { unavailable: true } : {}),
                overloaded: routerPausedProfiles.has(pinnedProfileId) || isAccountResting(pinnedProfileId, modelId),
                ...(standInSession
                  ? {
                      standIns: {
                        from: sandboxedAccountRef(pinnedProfileId),
                        to: sandboxedAccountRef(servedProfileId),
                        providerLabel: providerDisplayName(provider),
                      },
                    }
                  : {}),
              });
              sayWhenItBills(notice, { store: authStore, profileId: servedProfileId, modelId });
              emitAgentEvent({
                runId: params.runId,
                ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
                stream: "lifecycle",
                data: {
                  phase: "account_failover",
                  fromProfileId: standInSession ? notice.fromLabel : pinnedProfileId,
                  toProfileId: standInSession ? notice.toLabel : servedProfileId,
                  fromLabel: notice.fromLabel,
                  toLabel: notice.toLabel,
                  ...(activePoolId ? { poolId: activePoolId } : {}),
                  ...(notice.resetUntil !== undefined ? { resetUntil: notice.resetUntil } : {}),
                  text: notice.text,
                  ...(notice.operatorText ? { operatorText: notice.operatorText } : {}),
                },
              });
            };

            // The single account picker for this run: choose via the seam, resolve the
            // credential, and on a credential-resolution failure (not cooldown) exclude
            // that account and try the next. Returns the applied selection, or null when
            // no account could be used (every account excluded, or all cooled with no
            // probe allowed).
            let lastSelectError: unknown;
            // Ruling 27 B1: a terminal-dead refresh chain is a STANDING disable, so
            // selection filters it out before any attempt -- no dispatch, no bench,
            // no usageStats movement. Correct, but from outside indistinguishable
            // from an account that was never seen (a staged drill read as dead on
            // tenant-1a2b3c4e, 2026-08-21). Name the exclusion once per run per account
            // so the quiet path leaves a decision line.
            const announcedTerminalExclusions = new Set<string>();
            const announceTerminalExclusions = (order: string[]) => {
              for (const id of order) {
                if (announcedTerminalExclusions.has(id)) {
                  continue;
                }
                if (!hasTerminalOAuthRefreshEvidence(authStore.usageStats?.[id]?.oauthRefreshFailure)) {
                  continue;
                }
                // Ruling 27 (amended 11 Sep): until the access token expires the account still serves
                // with a reconnect warning, so it is not excluded yet. No known expiry reads as expired.
                const expiresAt = credentialExpiryOf(authStore.profiles?.[id]);
                if (typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > Date.now()) {
                  continue;
                }
                announcedTerminalExclusions.add(id);
                log.warn(
                  `excluded auth profile "${id}" for ${provider}/${modelId}: terminal refresh evidence, reconnect to re-admit`,
                );
              }
            };
            const resolveUsableProfile = async (): Promise<AccountSelection | null> => {
              if (pickUnable) {
                throw pickUnable;
              }
              if (preferredAbsentDirectSubCred && preferredProfileId) {
                throw new FailoverError(formatMissingExtensionError(preferredAbsentDirectSubCred), {
                  reason: "auth_permanent",
                  code: "extension_not_installed",
                  provider,
                  model: modelId,
                  profileId: preferredProfileId,
                });
              }
              if (preferredRemovedRecord && preferredProfileId) {
                throw new FailoverError(formatRemovedPinnedAccountRefusal(preferredRemovedRecord), {
                  reason: "no_usable_account",
                  code: REMOVED_ACCOUNT_ERROR_CODE,
                  provider,
                  model: modelId,
                  profileId: preferredProfileId,
                });
              }
              if (removedRouteRecord) {
                throw new FailoverError(formatRemovedRouteAccountRefusal(removedRouteRecord), {
                  reason: "no_usable_account",
                  code: REMOVED_ROUTE_ACCOUNT_ERROR_CODE,
                  provider,
                  model: modelId,
                  profileId: removedRouteRecord.profileId,
                });
              }
              if (!hasAuthProfiles && params.onlyAccountId) {
                throwAuthProfileFailover({ allInCooldown: false });
              }
              if (!hasAuthProfiles) {
                // The account named for the chat, or by the job or rule, can't be used and no other may answer: refused with
                // its own reason, before a key is looked for by an order that doesn't know the pick.
                const pickOff = namedAccountOff({
                  store: authStore,
                  profileId: namedPreferred?.[0] ?? effectiveAllowedProfileIds?.[0],
                  provider,
                  modelId,
                  ...(activePoolId ? { poolId: activePoolId } : {}),
                  turnContext,
                });
                if (pickOff) {
                  throw new FailoverError(accountOffMessage(authStore, pickOff, turnContext), {
                    reason: "no_usable_account",
                    code: pickOff.code,
                    provider,
                    model: modelId,
                    profileId: pickOff.profileId,
                  });
                }
                if (
                  effectiveAllowedProfileIds !== undefined ||
                  ((hasHardPoolFence || poolFenced) && !fixtureProviderPassesPoolFence(provider, params.config))
                ) {
                  throwAuthProfileFailover({
                    allInCooldown: false,
                    message:
                      activePoolId === UNREADABLE_ACCOUNT_POOL_ID
                        ? ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL
                        : hasHardPoolFence || poolFenced
                          ? describeProviderNotInPool({
                              provider,
                              poolId: activePoolId,
                              routableFor: "chat",
                              outside: !refusalMayNameAccounts(turnContext) || isSandboxedSession(),
                            })
                          : `No eligible account in the allowed payer set for ${provider}/${modelId}.`,
                  });
                }
                // Provider has no configured auth profiles -> env / inline key path.
                // Funnel a resolution failure through throwAuthProfileFailover so it is
                // classified (FailoverError) for the outer model-fallback loop, exactly
                // as the has-profiles path does; a FailoverError still propagates raw.
                try {
                  await applyApiKeyInfo(undefined);
                } catch (err) {
                  if (err instanceof FailoverError) {
                    throw err;
                  }
                  throwAuthProfileFailover({ allInCooldown: false, error: err });
                }
                return { profileId: undefined, allInCooldown: false, isProbe: false, order: [] };
              }
              if (isIsolatedAuthProfileProbe && effectivePreferredProfileId) {
                if (triedProfiles.has(effectivePreferredProfileId)) {
                  return null;
                }
                try {
                  await applyApiKeyInfo(effectivePreferredProfileId);
                  return {
                    profileId: effectivePreferredProfileId,
                    allInCooldown: isProfileInCooldown(authStore, effectivePreferredProfileId),
                    isProbe: true,
                    order: [effectivePreferredProfileId],
                  };
                } catch (err) {
                  if (err instanceof FailoverError) {
                    throw err;
                  }
                  triedProfiles.add(effectivePreferredProfileId);
                  lastSelectError = err;
                  return null;
                }
              }
              const isPastPlanStop = planOwnStopMatcher({ store: authStore, provider, cfg: params.config });
              // The turn narrows the choice only among accounts that are on for Chat. With none of them, the order's own
              // first account is asked and the key step judges it for the turn: an "only when picked" account never
              // moves up into the place of one that is switched off for it.
              const choosesForTurn = profileCandidates.some(
                (id) =>
                  resolveAccountRoutability({
                    kind: "chat",
                    place: readAccountPlace(authStore, id, "chat", modelId, provider),
                  }).routable,
              );
              for (;;) {
                const selectableProfileIds = onlyAccount ?? effectiveAllowedProfileIds;
                const sel = selectAuthProfile({
                  cfg: params.config,
                  store: authStore,
                  provider,
                  modelId,
                  ...(activePoolId ? { poolId: activePoolId } : {}),
                  ...(selectableProfileIds !== undefined ? { allowedProfiles: selectableProfileIds } : {}),
                  ...(params.allowedInOrder ? { allowedInOrder: true } : {}),
                  preferredProfile: effectivePreferredProfileId,
                  preferredSource,
                  exclude: triedProfiles,
                  allowCooldownProbe: cooldownProbeAvailable,
                  routableFor: "chat",
                  ...(explicitModelUse ? { use: explicitModelUse } : {}),
                  ...(choosesForTurn ? { turnContext } : {}),
                  isPastPlanStop,
                  // A session leaving its account at a real limit goes where the placer says, not to the first
                  // free account; any other pass-over (a model the account refuses, a transient error, a run that
                  // only compacts and would refuse the move) takes the order's next, as before, and counts no
                  // placement.
                  chooseMove: (available) =>
                    effectivePreferredProfileId && !params.compactOnly && movesForPlacement(effectivePreferredProfileId)
                      ? placeMovingSession({
                          cfg: params.config,
                          store: authStore,
                          provider,
                          among: available,
                          ...(activePoolId ? { poolId: activePoolId } : {}),
                        })
                      : undefined,
                });
                announceTerminalExclusions(sel.order);
                if (sel.profileId === undefined) {
                  return null; // exhausted: every account excluded
                }
                if (sel.allInCooldown && !sel.isProbe) {
                  return null; // every remaining account cooled and probing not allowed
                }
                if (sel.isProbe) {
                  cooldownProbeAvailable = false; // one-shot
                  if (trialModelCooldownProbe) {
                    trialModelCooldownProbeProfileId = sel.profileId;
                  }
                  log.warn(
                    `probing cooldowned auth profile "${sel.profileId}" for ${provider}/${modelId} due to ${
                      unavailableReason ?? "transient"
                    } unavailability`,
                  );
                }
                try {
                  await applyApiKeyInfo(sel.profileId);
                  return sel;
                } catch (err) {
                  if (err instanceof FailoverError) {
                    // Ruling 27 (operator, 2026-08-21: "all fallovers should check
                    // the other accounts if they can"): a credential-resolution
                    // failure that names THIS account with an account-benching
                    // reason (a terminal refresh, a revoked token) is an ACCOUNT
                    // failure, not a provider one. Bench it through the seam, keep
                    // the first error, and try the next usable sibling; only when
                    // none remains does that first error surface (then the
                    // provider-level sentence is true). Anything not account-scoped
                    // -- no profile, a model-property reason -- still propagates at
                    // once, exactly as before.
                    if (
                      classifySelectionFailure({ error: err, selectedProfileId: sel.profileId }) !== "account_scoped"
                    ) {
                      throw err;
                    }
                    try {
                      await createProviderAccountFailureReporter({
                        provider,
                        profileId: sel.profileId,
                        store: authStore,
                        cfg: params.config,
                        agentDir,
                        runId: params.runId,
                      }).report(err);
                    } catch {
                      // Benching is best effort; selection must go on regardless.
                    }
                    triedProfiles.add(sel.profileId);
                    if (
                      !staysOnItsAccount({
                        store: authStore,
                        profileId: sel.profileId,
                        provider,
                        modelId,
                        failedWith: err.reason,
                      })
                    ) {
                      onlyAccount = undefined;
                    }
                    if (lastSelectError === undefined) {
                      lastSelectError = err;
                    }
                    continue;
                  }
                  triedProfiles.add(sel.profileId);
                  // It gives no key, so it can't be used: another account may answer. A sign-in server that didn't
                  // answer in time says nothing about the account.
                  const { reason: keyFailure } = describeFailoverError(err);
                  if (
                    !keyFailure ||
                    !staysOnItsAccount({
                      store: authStore,
                      profileId: sel.profileId,
                      provider,
                      modelId,
                      failedWith: keyFailure,
                    })
                  ) {
                    onlyAccount = undefined;
                  }
                  // Keep the FIRST resolution error so an exhaustion failover surfaces
                  // the same account's error the pre-seam code did.
                  if (lastSelectError === undefined) {
                    lastSelectError = err;
                  }
                }
              }
            };

            // In-run failover: exclude the current account and rotate to the next
            // usable one. A genuine rate-limit on the current account therefore moves
            // off it immediately (no same-account retry). Returns false when nothing
            // else is usable, so the caller falls through to model fallback / surface.
            /**
             * Whether a refused recommendation is left without asking the next account for it: the connection doesn't
             * have the model, or the next account would bill for what this one served on the model before it.
             */
            const leavesRefusedModelAtOnce = (reason: FailoverReason | null): boolean =>
              (params.onModelRefusal === "leave" && reason === "model_not_found") ||
              (params.onModelRefusal !== undefined &&
                reason === "model_unavailable_on_account" &&
                newDefaultWouldBill({
                  cfg: params.config,
                  store: authStore,
                  provider,
                  modelId,
                  ...(lastProfileId ? { onAccount: lastProfileId } : {}),
                  ...(params.poolId?.trim() ? { poolId: params.poolId.trim() } : {}),
                }));
            const advanceAuthProfile = async (reason?: FailoverReason | null): Promise<boolean> => {
              const leaving = lastProfileId;
              const leavingUnavailable = typeof leaving === "string" && unavailableProfiles.has(leaving);
              if (leavingUnavailable) {
                refreshAuthStore();
              }
              const rotatingOffPin =
                preferredSource === "user" && typeof leaving === "string" && leaving === preferredProfileId;
              const pinnedGoneOrUnavailable =
                typeof preferredProfileId === "string" &&
                (unavailableProfiles.has(preferredProfileId) || !authStore.profiles?.[preferredProfileId]);
              // A user pin is honoured until its OWN account is actually benched (in
              // cooldown -- a genuine rate-limit or a transient failover backoff have
              // already marked it by the time we get here), removed/unavailable
              // (T-1211), or rotates without benching (#732: plan does not carry this
              // model), or is being rested by its router after an overload. For other
              // non-benching failures (notably a timeout, which is model/network-specific
              // and deliberately not cooled), keep the pre-seam behaviour: don't burn a
              // sibling, fall through to model fallback.
              if (
                rotatingOffPin &&
                !rotatesWithoutBenching(reason) &&
                busyProfileId !== leaving &&
                !pinnedGoneOrUnavailable &&
                !(typeof leaving === "string" && routerPausedProfiles.has(leaving)) &&
                !isProfileUnavailableForModel(authStore, preferredProfileId, modelId)
              ) {
                return false;
              }
              if (
                !leavingUnavailable &&
                staysOnItsAccount({ store: authStore, profileId: leaving, provider, modelId, failedWith: reason })
              ) {
                return false;
              }
              onlyAccount = undefined;
              if (typeof leaving === "string") {
                triedProfiles.add(leaving);
              }
              const sel = await resolveUsableProfile();
              if (!sel || sel.profileId === undefined) {
                return false;
              }
              if (rowAccount && leaving === rowAccount && !params.compactOnly && !isIsolatedAuthProfileProbe) {
                const movedFrom = placedAccountMovedAtLimit({
                  store: authStore,
                  startedOn: rowAccount,
                  startedOnSource: "auto",
                  servedOn: sel.profileId,
                  limitedThisRun: limitedProfiles,
                  unavailableThisRun: unavailableProfiles,
                  provider,
                  modelId,
                });
                if (movedFrom) {
                  const moveCause =
                    unavailableProfiles.has(movedFrom) || !authStore.profiles?.[movedFrom] ? "unavailable" : "limit";
                  await persistSessionAccountMove({
                    config: params.config,
                    sessionKey: params.sessionKey,
                    ...(params.agentId ? { agentId: params.agentId } : {}),
                    from: movedFrom,
                    to: sel.profileId,
                    cause: moveCause,
                    facts: accountMoveFacts({ store: authStore, from: movedFrom, to: sel.profileId, modelId }),
                    ...leftRoute(movedFrom),
                  });
                  rowAccount = sel.profileId;
                }
              }
              await recordKeptAccount(params, { provider, profileId: sel.profileId });
              // Another account keeps a continuation's lower effort: the call
              // already spent its output at the higher one (#87).
              thinkLevel = thinkingSpentContinueAt ?? initialThinkLevel;
              attemptedThinking.clear();
              if (rotatingOffPin && preferredProfileId) {
                notifyPinYield(preferredProfileId, sel.profileId, {
                  unavailable: pinnedGoneOrUnavailable,
                  busy: busyProfileId === preferredProfileId,
                });
              } else if (pinGaveWay) {
                notifyPinYield(pinGaveWay.profileId, sel.profileId, pinGaveWay.why);
              } else if (sel.yieldedFromPin) {
                notifyPinYield(sel.yieldedFromPin, sel.profileId);
              }
              return true;
            };

            // Another account answers in place of the chat's own, after a short overload, say: the chat's history is in
            // that one's cache now, so the chat stays there.
            const stayOnAnsweringAccount = (): void => {
              const answering = lastProfileId;
              const movedFrom = mayStay
                ? placedAccountFellOver({
                    store: authStore,
                    startedOn: rowAccount,
                    startedOnSource: "auto",
                    servedOn: answering,
                  })
                : undefined;
              if (!movedFrom || !answering) {
                return;
              }
              rowAccount = answering;
              void persistSessionAccountMove({
                config: params.config,
                sessionKey: params.sessionKey,
                ...(params.agentId ? { agentId: params.agentId } : {}),
                from: movedFrom,
                to: answering,
                cause: "unavailable",
                facts: accountMoveFacts({ store: authStore, from: movedFrom, to: answering, modelId }),
                ...leftRoute(movedFrom),
              });
            };

            let initialSelection: AccountSelection | null;
            try {
              initialSelection = await resolveUsableProfile();
            } catch (error) {
              unsubscribeCredentialUpdates();
              stopRuntimeAuthRefreshTimer();
              throw error;
            }
            if (!initialSelection) {
              unsubscribeCredentialUpdates();
              stopRuntimeAuthRefreshTimer();
              if (everyAccountRefusedModel) {
                // Not "all in cooldown": nothing is cooling and no credential is
                // at fault. Every connected account's plan simply lacks this
                // model, which is the model chain's cue to try the next one.
                throw new FailoverError(
                  onlyAccount
                    ? `${provider}/${modelId} is not available on the account this chat uses.`
                    : `${provider}/${modelId} is not included in the plan of any connected account.`,
                  { reason: "model_unavailable_on_account", provider, model: modelId },
                );
              }
              // A captured credential-resolution error always wins over the generic
              // "all in cooldown" classification: lastSelectError is only set when
              // applyApiKeyInfo actually threw (incl. the probe path), so a real error
              // is surfaced with its own reason/cause rather than mislabelled.
              if (lastSelectError) {
                throwAuthProfileFailover({ allInCooldown: false, error: lastSelectError });
              }
              throwAuthProfileFailover({ allInCooldown: true });
            } else if (
              preferredSource === "user" &&
              preferredProfileId &&
              switchedOffRouterOf(authStore, preferredProfileId) !== undefined
            ) {
              notifyPinYield(preferredProfileId, initialSelection.profileId, { unavailable: true });
            } else if (initialSelection.yieldedFromPin) {
              notifyPinYield(initialSelection.yieldedFromPin, initialSelection.profileId);
            } else if (
              // The user's account was passed over before it was asked, for no rest: it refused this model, its sign-in
              // gave no key, or it is paused or switched off. A router's plain connection is served by its accounts.
              preferredSource === "user" &&
              preferredProfileId &&
              initialSelection.profileId &&
              initialSelection.profileId !== preferredProfileId &&
              (effectiveAllowedProfileIds === undefined || effectiveAllowedProfileIds.includes(preferredProfileId)) &&
              normalizeProviderIdForAuth(authStore.profiles?.[preferredProfileId]?.provider ?? "") ===
                normalizeProviderIdForAuth(provider) &&
              !isRouterConnectionAccount(authStore, preferredProfileId)
            ) {
              notifyPinYield(preferredProfileId, initialSelection.profileId, {
                unavailable: true,
                noLimit: !movesAtLimit(preferredProfileId),
              });
            }
            const chatFastRow = params.chatFastMode ? readSessionAccountChoice(params) : undefined;
            const startedOnProfileId = lastProfileId;
            const attemptFastMode = () =>
              resolveRunFastMode({
                fastMode: params.fastMode,
                ...(params.chatFastMode ? { chatFastMode: true as const } : {}),
                ...(chatFastRow ? { row: chatFastRow } : {}),
                onHandedModel: provider === runModelRef.provider && modelId === runModelRef.model,
                handedAccount: preferredProfileId,
                startedOn: startedOnProfileId,
                account: lastProfileId,
                kindOf: (profileId) => accountKindOfStoredProfile(authStore, profileId, modelId, provider),
              });

            const maybeRefreshRuntimeAuthForAuthError = async (
              errorText: string,
              retried: boolean,
            ): Promise<boolean> => {
              if (!runtimeAuthState || retried) {
                return false;
              }
              if (!isFailoverErrorMessage(errorText)) {
                return false;
              }
              if (classifyFailoverReason(errorText) !== "auth") {
                return false;
              }
              try {
                await refreshRuntimeAuth("auth-error");
                scheduleRuntimeAuthRefresh();
                return true;
              } catch {
                return false;
              }
            };

            const MAX_OVERFLOW_COMPACTION_ATTEMPTS = 3;
            const MAX_RUN_LOOP_ITERATIONS = resolveMaxRunRetryIterations(profileCandidates.length);
            let overflowCompactionAttempts = 0;
            let toolResultTruncationAttempted = false;
            let bootstrapPromptWarningSignaturesSeen =
              params.bootstrapPromptWarningSignaturesSeen ??
              (params.bootstrapPromptWarningSignature ? [params.bootstrapPromptWarningSignature] : []);
            const usageAccumulator = createUsageAccumulator();
            let lastRunPromptUsage: ReturnType<typeof normalizeUsage> | undefined;
            let lastRunCallUsage: NormalizedUsage | undefined;
            let autoCompactionCount = 0;
            let runLoopIterations = 0;
            let overloadFailoverAttempts = 0;
            const maybeBackoffBeforeOverloadFailover = async (reason: FailoverReason | null) => {
              if (reason !== "overloaded") {
                return;
              }
              overloadFailoverAttempts += 1;
              const delayMs = computeBackoff(OVERLOAD_FAILOVER_BACKOFF_POLICY, overloadFailoverAttempts);
              log.warn(
                `overload backoff before failover for ${provider}/${modelId}: attempt=${overloadFailoverAttempts} delayMs=${delayMs}`,
              );
              try {
                await sleepWithAbort(delayMs, params.abortSignal);
              } catch (err) {
                if (params.abortSignal?.aborted) {
                  const abortErr = new Error("Operation aborted", { cause: err });
                  abortErr.name = "AbortError";
                  throw abortErr;
                }
                throw err;
              }
            };
            // Resolve the context engine once and reuse across retries to avoid
            // repeated initialization/connection overhead per attempt.
            let contextEngine: Awaited<ReturnType<typeof resolveEmbeddedContextEngineForAgent>>;
            try {
              contextEngine = await resolveEmbeddedContextEngineForAgent({
                agentId: workspaceResolution.agentId,
                config: params.config,
              });
            } catch (error) {
              unsubscribeCredentialUpdates();
              stopRuntimeAuthRefreshTimer();
              throw error;
            }
            // A compaction the operator or the agent asked for while this turn
            // ran, not yet served: set when an attempt ends with it pending and
            // cleared when the run compacts. Still set when the run ends (it
            // aborted, failed or retried past it), it is queued after the turn,
            // so a press is never lost.
            let unservedAskedCompaction: { cause: AskedCompactionCause; confirmedPins?: readonly string[] } | undefined;
            // A run that only compacts, queued on the session's lane behind
            // this one (run/end-of-turn-compaction.ts): the trigger crossed on
            // the last reply, or an asked-for compaction the turn did not
            // serve. Not awaited beyond the module's load: it waits for the
            // lane this run holds.
            const queueCompactionAfterTurn = async (queued: {
              route: CompactionRoute;
              askedBy?: "user" | "agent";
              confirmedPins?: readonly string[];
              request?: PlayerOneCompactionRequest;
            }) => {
              const sessionKey = params.sessionKey?.trim();
              if (!sessionKey) {
                return;
              }
              const { queueEndOfTurnCompaction } = await import("./run/end-of-turn-compaction.runtime.js");
              const confirmedPins = queued.confirmedPins ?? queued.request?.confirmedPins;
              void queueEndOfTurnCompaction({
                sessionKey,
                sessionId: params.sessionId,
                route: queued.route,
                ...(queued.askedBy ? { askedBy: queued.askedBy } : {}),
                ...(confirmedPins?.length ? { confirmedPins } : {}),
                compactor: {
                  ...buildEmbeddedCompactionRuntimeContext({
                    sessionKey: params.sessionKey,
                    messageChannel: params.messageChannel,
                    messageProvider: params.messageProvider,
                    agentAccountId: params.agentAccountId,
                    currentChannelId: params.currentChannelId,
                    currentThreadTs: params.currentThreadTs,
                    currentMessageId: params.currentMessageId,
                    authProfileId: lastProfileId,
                    workspaceDir: resolvedWorkspace,
                    agentDir,
                    config: params.config,
                    skillsSnapshot: params.skillsSnapshot,
                    senderIsOwner: params.senderIsOwner,
                    ownerAuthoritySource: params.ownerAuthoritySource,
                    senderId: params.senderId,
                    provider,
                    modelId,
                    thinkLevel,
                    reasoningLevel: params.reasoningLevel,
                    bashElevated: params.bashElevated,
                    extraSystemPrompt: params.extraSystemPrompt,
                    ownerNumbers: params.ownerNumbers,
                    operatorPickedModel: params.operatorPickedModel,
                    onlyAccountId: params.onlyAccountId,
                    poolId: activePoolId,
                  }),
                  sessionId: params.sessionId,
                  sessionFile: params.sessionFile,
                  groupId: params.groupId,
                  groupChannel: params.groupChannel,
                  groupSpace: params.groupSpace,
                  spawnedBy: params.spawnedBy,
                  allowGatewaySubagentBinding: params.allowGatewaySubagentBinding,
                  tokenBudget: ctxInfo.tokens,
                  ...(queued.request?.measuredPromptTokens !== undefined
                    ? { currentTokenCount: queued.request.measuredPromptTokens }
                    : {}),
                  trigger: "local_player_one",
                  ...(queued.request ? { triggerPolicy: queued.request.boundaries.diagnostics } : {}),
                },
              });
            };
            try {
              // A run that only compacts stops here when it cannot compact on the
              // route it was asked for, before any request leaves.
              const compactOnlyRefusal = params.compactOnly
                ? decideCompactOnlyRoute({
                    onlyRoute: params.compactOnly.onlyRoute === true,
                    asked: { provider: params.provider, model: params.model, authProfileId: params.authProfileId },
                    resolved: { provider, model: modelId, authProfileId: lastProfileId },
                    engineOwnsCompaction: contextEngine.info.ownsCompaction === true,
                  })
                : undefined;
              if (compactOnlyRefusal) {
                log.info(
                  `evt=compact_only_refused reason=${compactOnlyRefusal.compacted ? "none" : compactOnlyRefusal.reason} ` +
                    `runId=${params.runId} model=${provider}/${modelId}`,
                );
                return {
                  meta: {
                    durationMs: Date.now() - started,
                    agentMeta: { sessionId: params.sessionId, provider, model: modelId },
                  },
                  compactOnly: compactOnlyRefusal,
                };
              }
              let authRetryPending = false;
              // #498: profiles that already spent their one-shot refresh rescue.
              const rescuedOAuthProfiles = new Set<string>();
              // D-1203 (02 §4): profiles that already spent their 1 bounded in-place transient 5xx retry (preserves prompt cache).
              const transientRetriedProfiles = new Set<string>();
              const excludeSiblingAccountsOnConnection = (connectionProfileId: string): void => {
                for (const [id, cred] of Object.entries(authStore.profiles)) {
                  if (isVirtualAccountCredential(cred) && cred.via.connectionProfileId === connectionProfileId) {
                    triedProfiles.add(id);
                  }
                }
              };
              // A3: a Player One AI plan account's refusals (used up, busy, refused model or key) are the plan's to
              // read, before the generic matchers bench the account or say "reconnect" (player-one-plan-refusal.ts).
              const playerOnePlanRefusals = createPlayerOnePlanRefusalHandler(
                playerOnePlanRefusalDeps(async (profileId, until) => {
                  await restAccountAtLimit({
                    limit: { kind: "account", until, reason: PLAYER_ONE_PLAN_REST_REASON },
                    provider,
                    profileId,
                    store: authStore,
                    agentDir,
                    cfg: params.config,
                    now: Date.now(),
                  });
                }),
              );
              const playerOneCompactionContinuationGate = createPlayerOneCompactionContinuationGate();
              // Monotonic, explicit persistence state. Credential/model failures can
              // happen after the embedded session exists but before prompt submission,
              // so merely returning from an attempt is not evidence that a turn exists.
              let turnPersisted = params.resumeFailedTurn === true;
              // Whether any try of this turn wrote words or called a tool, one before this run took it over included.
              let turnHadBegun = turnMayHaveActed(
                params.runId,
                params.resumeFailedTurn === true && params.onlyAccountId === undefined,
              );
              const noteRefusal = (r: FailoverReason | null, text: string | undefined, ok: boolean, status?: number) =>
                noteAgentRunRefusedBeforeWork(
                  params.runId,
                  ok && !turnHadBegun && r && isImmediateProviderRefusal(r, text, status) ? r : null,
                );
              let checkedPostCompactionHoldThisRun = false;
              const markTurnPersisted = () => {
                if (turnPersisted) {
                  return;
                }
                turnPersisted = true;
                params.onTurnPersisted?.();
              };
              // Hoisted so the retry-limit error path can use the most recent API total.
              let lastTurnTotal: number | undefined;
              // This run's calls so far, priced at this model, when it hands the
              // turn over by throwing: only the run that ends the turn is
              // persisted, so without this they are never counted
              // (sessions/run-cost.ts).
              const recordHandedOverCost = () =>
                addHandedOverRunCost({
                  cfg: params.config ?? {},
                  agentId: workspaceResolution.agentId,
                  sessionKey: params.sessionKey,
                  usage: toNormalizedUsage(usageAccumulator),
                  provider,
                  model: modelId,
                  accountPlan: accountServesOnPlan(
                    effectiveModel.provider,
                    apiKeyInfo,
                    { store: authStore },
                    effectiveModel.id,
                  ),
                });
              // On its row, just before the first attempt and after every refusal that writes no transcript, so a
              // system entry after a restart continues this turn and not the one before it, and never names a run that
              // stopped short (run/session-last-turn-store.ts, `persistSessionTurnStart`).
              await persistSessionTurnStart(params);
              await recordKeptAccount(params, { provider, profileId: lastProfileId });
              while (true) {
                if (runLoopIterations >= MAX_RUN_LOOP_ITERATIONS) {
                  const message = `Exceeded retry limit after ${runLoopIterations} attempts (max=${MAX_RUN_LOOP_ITERATIONS}).`;
                  log.error(
                    `[run-retry-limit] sessionKey=${params.sessionKey ?? params.sessionId} ` +
                      `provider=${provider}/${modelId} attempts=${runLoopIterations} ` +
                      `maxAttempts=${MAX_RUN_LOOP_ITERATIONS}`,
                  );
                  return {
                    payloads: [
                      {
                        text: "Request failed after repeated internal retries. Please try again, or start a new chat.",
                        isError: true,
                      },
                    ],
                    meta: {
                      durationMs: Date.now() - started,
                      agentMeta: buildErrorAgentMeta({
                        sessionId: params.sessionId,
                        provider,
                        model: model.id,
                        usageAccumulator,
                        lastRunPromptUsage,
                        lastCallUsage: lastRunCallUsage,
                        lastTurnTotal,
                      }),
                      error: { kind: "retry_limit", message },
                    },
                  };
                }
                runLoopIterations += 1;
                const runtimeAuthRetry = authRetryPending;
                authRetryPending = false;
                attemptedThinking.add(thinkLevel);
                await fs.mkdir(resolvedWorkspace, { recursive: true });

                const prompt = provider === "anthropic" ? scrubAnthropicRefusalMagic(params.prompt) : params.prompt;

                const attemptProfileId = lastProfileId;
                noteTurnAccount(turnAccounts, provider, attemptProfileId);
                const attemptFailureReporter = createProviderAccountFailureReporter({
                  provider,
                  profileId: attemptProfileId,
                  modelId: model.id,
                  store: authStore,
                  cfg: params.config,
                  agentDir,
                  runId: params.runId,
                });
                // Both failure paths report through the canon dispatch seam: one
                // assessment per attempt (central assess-and-log line, provider
                // classifiers when registered), with the reporter recording the
                // seam's verdict and refusing durable writes on injected provenance.
                const reportThroughSeam = async (
                  failure: unknown,
                  failureTrace?: import("../providers/virtual-account-adapter.js").VirtualAccountFailureTrace,
                ) => {
                  const assessment = await assessProviderResult({
                    provider,
                    modelId: model.id,
                    profileId: attemptProfileId,
                    phase: "dispatch",
                    error: failure,
                    message:
                      typeof failure === "string"
                        ? failure
                        : failure instanceof Error
                          ? failure.message
                          : String(failure),
                  });
                  // #498: an auth-classified failure on an oauth profile whose chain
                  // is not known-dead gets ONE forced refresh and a same-account
                  // retry BEFORE the failure may bench or rotate. The credential
                  // -update subscription installs the fresh token in place for the
                  // retry; a rescued attempt records no durable verdict because
                  // benching a healthy-after-refresh account would record a lie.
                  if (attemptProfileId) {
                    const rescue = await attemptOAuthRefreshRescue({
                      store: authStore,
                      profileId: attemptProfileId,
                      provider,
                      agentDir,
                      assessment,
                      rescued: rescuedOAuthProfiles,
                    });
                    if (rescue.outcome === "refreshed") {
                      return {
                        failoverReason: null,
                        profileFailureReason: null,
                        shouldRotate: false,
                        genuineRateLimit: false,
                        message: "",
                        rescued: true as const,
                      };
                    }
                  }
                  const reported = await attemptFailureReporter.report(failure, {
                    verdict: verdictFromAssessment(assessment),
                    injected: Boolean(assessment.injected),
                    ...(failureTrace ? { failureTrace } : {}),
                  });
                  busyProfileId = isBusyAccountRefusal(reported.failoverReason, reported.message)
                    ? attemptProfileId
                    : undefined;
                  if (reported.genuineRateLimit && attemptProfileId && !assessment.injected) {
                    limitedProfiles.add(attemptProfileId);
                  }
                  if (reported.routerPausedUntil !== undefined && attemptProfileId) {
                    routerPausedProfiles.add(attemptProfileId);
                  }
                  if (reported.connectionUnreachable) {
                    excludeSiblingAccountsOnConnection(reported.connectionUnreachable.connectionProfileId);
                  }
                  return { ...reported, rescued: false as const };
                };
                // #489: the OpenAI-compatible surfaces must report the model
                // that is actually producing output, and THIS is the only moment
                // that fact is final -- after a fit-first deferral has passed a
                // candidate over, after ruling-27 account selection has settled,
                // after any hook override, immediately before the provider call.
                // Recording earlier would name a model that never produces a
                // delta (the 0.3.166 card shape) or churn across account tries.
                // Mutate if present: the runner never registers a context it does
                // not own, and a run without one keeps the reader's existing
                // fall-back-to-the-requested-id path.
                const activeRunContext = params.runId ? getAgentRunContext(params.runId) : undefined;
                if (activeRunContext) {
                  activeRunContext.activeProvider = provider;
                  activeRunContext.activeModel = modelId;
                }
                // A compaction signal an earlier attempt of this run opened, and
                // no compaction ended, ends before the next attempt starts.
                closeCompactionCallSignalIfOpen({
                  sessionKey: params.sessionKey,
                  runId: params.runId,
                  aborted: params.abortSignal?.aborted === true,
                });
                if (
                  !checkedPostCompactionHoldThisRun &&
                  !params.compactOnly &&
                  !params.promptDryRun &&
                  !params.telephonyTurn &&
                  !turnPersisted &&
                  params.inputSystemEntry?.type !== "post-compaction-check" &&
                  params.inputSystemEntry?.type !== "pre-compaction-check"
                ) {
                  checkedPostCompactionHoldThisRun = true;
                  let checkPreTurns: Awaited<ReturnType<typeof runPostCompactionCheckPreTurns>> | undefined;
                  try {
                    checkPreTurns = await runPostCompactionCheckPreTurns({
                      cfg: params.config,
                      sessionKey: params.sessionKey,
                      agentId: workspaceResolution.agentId,
                      abortSignal: params.abortSignal,
                      runCheckAttempt: async ({ inputSystemEntry, attempt: checkAttemptIndex }) => {
                        const checkRunId = `${params.runId}:post-compaction-check:${checkAttemptIndex}`;
                        // The check has no start id of its own, so it goes by its run id; the turn's notes hold in it.
                        carryShareMemberWordsOver({ ...params, turnStartId: checkRunId });
                        // Not `hostedOwnerTurn`: the runtime starts this check, not the owner.
                        const releaseCheckTurnOrigin = holdRunTurnOrigin(
                          checkRunId,
                          turnOrigin,
                          params.sessionKey,
                          turnContext,
                          { senderIsOwner: params.senderIsOwner === true },
                        );
                        blockOperatorAnswerForRun(checkRunId);
                        const parentRunContext = params.runId ? getAgentRunContext(params.runId) : undefined;
                        registerAgentRunContext(checkRunId, {
                          ...parentRunContext,
                          sessionKey: parentRunContext?.sessionKey ?? params.sessionKey,
                          inputSystemEntry,
                          isControlUiVisible: false,
                          activeProvider: provider,
                          activeModel: modelId,
                        });
                        try {
                          const checkAttempt = await runEmbeddedAttempt({
                            sessionId: params.sessionId,
                            sessionKey: params.sessionKey,
                            trigger: params.trigger,
                            messageChannel: params.messageChannel,
                            messageProvider: params.messageProvider,
                            agentAccountId: params.agentAccountId,
                            messageTo: params.messageTo,
                            answerTarget: params.answerTarget,
                            messageThreadId: params.messageThreadId,
                            groupId: params.groupId,
                            groupChannel: params.groupChannel,
                            groupSpace: params.groupSpace,
                            spawnedBy: params.spawnedBy,
                            senderId: params.senderId,
                            senderName: params.senderName,
                            senderUsername: params.senderUsername,
                            senderE164: params.senderE164,
                            senderIsOwner: params.senderIsOwner,
                            ownerAuthoritySource: params.ownerAuthoritySource,
                            ...(params.primaryOperatorTurn === true ? { primaryOperatorTurn: true } : {}),
                            closedToSteering: "compaction",
                            telephonyTurn: params.telephonyTurn,
                            isFallbackRetry: false,
                            resumeFailedTurn: false,
                            acceptsModelSwitch: false,
                            beforeSessionAccess: params.beforeSessionAccess,
                            currentChannelId: params.currentChannelId,
                            currentThreadTs: params.currentThreadTs,
                            currentMessageId: params.currentMessageId,
                            replyToMode: params.replyToMode,
                            hasRepliedRef: undefined,
                            disableMessageTool: true,
                            sessionFile: params.sessionFile,
                            workspaceDir: resolvedWorkspace,
                            agentDir,
                            config: params.config,
                            allowGatewaySubagentBinding: params.allowGatewaySubagentBinding,
                            contextEngine,
                            contextTokenBudget: ctxInfo.tokens,
                            ...(ctxInfo.estimated ? { contextWindowEstimated: true } : {}),
                            skillsSnapshot: params.skillsSnapshot,
                            prompt: "",
                            inputSystemEntry,
                            suppressAssistantDisplay: true,
                            suppressLifecycleEvents: true,
                            clientTools: undefined,
                            disableTools: false,
                            provider,
                            modelId,
                            model: applyAccountPlanCost(
                              applyLocalNoAuthHeaderOverride(effectiveModel, apiKeyInfo),
                              apiKeyInfo,
                              { store: authStore },
                            ),
                            listedModelCost: effectiveModel.cost,
                            authProfileId: lastProfileId,
                            ...(activePoolId ? { poolId: activePoolId } : {}),
                            ...(effectiveAllowedProfileIds !== undefined
                              ? { allowedProfileIds: effectiveAllowedProfileIds }
                              : {}),
                            ...(params.keepSessionAccount ? { keepSessionAccount: true } : {}),
                            ...(params.operatorPickedModel ? { operatorPickedModel: true } : {}),
                            credentialType,
                            accountKind,
                            authProfileIdSource:
                              preferredSource === "user" && lastProfileId === preferredProfileId ? "user" : "auto",
                            authStorage,
                            modelRegistry,
                            agentId: workspaceResolution.agentId,
                            legacyBeforeAgentStartResult,
                            thinkLevel,
                            fastMode: attemptFastMode(),
                            verboseLevel: params.verboseLevel,
                            reasoningLevel: params.reasoningLevel,
                            toolResultFormat: resolvedToolResultFormat,
                            execOverrides: params.execOverrides,
                            bashElevated: params.bashElevated,
                            attended: params.attended,
                            timeoutMs: params.timeoutMs,
                            runId: checkRunId,
                            abortSignal: params.abortSignal,
                            deferAttemptTimeoutLifecycle: false,
                            extraSystemPrompt: params.extraSystemPrompt,
                            streamParams: params.streamParams,
                            ownerNumbers: params.ownerNumbers,
                            enforceFinalTag: params.enforceFinalTag,
                            bootstrapPromptWarningSignaturesSeen,
                            bootstrapPromptWarningSignature:
                              bootstrapPromptWarningSignaturesSeen[bootstrapPromptWarningSignaturesSeen.length - 1],
                          });
                          const checkUsage =
                            checkAttempt.attemptUsage ?? normalizeUsage(checkAttempt.lastAssistant?.usage as UsageLike);
                          if (checkAttempt.toolMetas.length > 0) {
                            noteAgentRunWorkStarted(params.runId, "tool");
                          }
                          mergeUsageIntoAccumulator(usageAccumulator, checkUsage);
                          return {
                            aborted: checkAttempt.aborted,
                            promptError: checkAttempt.promptError,
                          };
                        } finally {
                          releaseCheckTurnOrigin();
                          clearOperatorAnswerRunGate(checkRunId);
                          clearAgentRunContext(checkRunId);
                        }
                      },
                    });
                  } catch (error) {
                    log.warn(`post-compaction check threw; delivering message: ${describeUnknownError(error)}`);
                  }
                  if (checkPreTurns?.outcome === "aborted") {
                    return {
                      payloads: [],
                      meta: {
                        durationMs: Date.now() - started,
                        agentMeta: {
                          sessionId: params.sessionId,
                          provider,
                          model: modelId,
                          usage: toNormalizedUsage(usageAccumulator),
                        },
                        aborted: true,
                        ...(params.discardAbortedTurnWithoutReply ? {} : { stoppedBeforePrompt: true as const }),
                      },
                    };
                  }
                }
                const acted = watchTurnAttempt(params.runId);
                let requestSent = false;
                const ownFault = (error: unknown) =>
                  ownFaultOf({ error, requestSent, runId: params.runId, provider, model: modelId });
                const ownAttempt = await runEmbeddedAttempt({
                  onProviderRequest: () => {
                    requestSent = true;
                  },
                  sessionId: params.sessionId,
                  sessionKey: params.sessionKey,
                  trigger: params.trigger,
                  messageChannel: params.messageChannel,
                  messageProvider: params.messageProvider,
                  agentAccountId: params.agentAccountId,
                  messageTo: params.messageTo,
                  answerTarget: params.answerTarget,
                  messageThreadId: params.messageThreadId,
                  groupId: params.groupId,
                  groupChannel: params.groupChannel,
                  groupSpace: params.groupSpace,
                  spawnedBy: params.spawnedBy,
                  senderId: params.senderId,
                  senderName: params.senderName,
                  senderUsername: params.senderUsername,
                  senderE164: params.senderE164,
                  senderIsOwner: params.senderIsOwner,
                  ownerAuthoritySource: params.ownerAuthoritySource,
                  ...(params.primaryOperatorTurn === true ? { primaryOperatorTurn: true } : {}),
                  closedToSteering: params.closedToSteering,
                  telephonyTurn: params.telephonyTurn,
                  isFallbackRetry: params.isFallbackRetry,
                  resumeFailedTurn: turnPersisted,
                  acceptsModelSwitch: params.acceptsModelSwitch,
                  onTurnPersisted: markTurnPersisted,
                  beforeSessionAccess: params.beforeSessionAccess,
                  // Stamp the observing model so the projection carries tokenizer
                  // provenance (#503): a count taken here is evidence only inside
                  // this model's family.
                  onProviderPromptTokens: /* secret-scan-ok */ (promptTokens: number) => {
                    stayOnAnsweringAccount();
                    params.onProviderPromptTokens?.(promptTokens, { provider, model: modelId });
                  },
                  preDispatchFallbackTransition: params.preDispatchFallbackTransition,
                  fallbackTransition: params.fallbackTransition,
                  currentChannelId: params.currentChannelId,
                  currentThreadTs: params.currentThreadTs,
                  currentMessageId: params.currentMessageId,
                  replyToMode: params.replyToMode,
                  hasRepliedRef: params.hasRepliedRef,
                  sessionFile: params.sessionFile,
                  workspaceDir: resolvedWorkspace,
                  agentDir,
                  config: params.config,
                  allowGatewaySubagentBinding: params.allowGatewaySubagentBinding,
                  contextEngine,
                  contextTokenBudget: ctxInfo.tokens,
                  ...(ctxInfo.estimated ? { contextWindowEstimated: true } : {}),
                  compactionTriggerDisarmed: playerOneCompactionContinuationGate.consumeTriggerDisarm(),
                  skillsSnapshot: params.skillsSnapshot,
                  prompt,
                  inputSystemEntry: params.inputSystemEntry,
                  inputSystemEntries: params.inputSystemEntries,
                  suppressAssistantDisplay: params.suppressAssistantDisplay,
                  suppressLifecycleEvents: params.suppressLifecycleEvents,
                  onPreCompactionConfirmed: params.onPreCompactionConfirmed,
                  images: params.images,
                  clientTools: params.clientTools,
                  disableTools: params.disableTools,
                  provider,
                  modelId,
                  // Priced for the account serving THIS attempt, so a failover
                  // onto another account is priced as that account.
                  model: applyAccountPlanCost(applyLocalNoAuthHeaderOverride(effectiveModel, apiKeyInfo), apiKeyInfo, {
                    store: authStore,
                  }),
                  listedModelCost: effectiveModel.cost,
                  authProfileId: lastProfileId,
                  ...(activePoolId ? { poolId: activePoolId } : {}),
                  ...(effectiveAllowedProfileIds !== undefined
                    ? { allowedProfileIds: effectiveAllowedProfileIds }
                    : {}),
                  ...(params.keepSessionAccount ? { keepSessionAccount: true } : {}),
                  ...(params.operatorPickedModel ? { operatorPickedModel: true } : {}),
                  ...(params.onlyAccountId ? { onlyAccountId: params.onlyAccountId } : {}),
                  skipPreContentRetry: Boolean(
                    lastProfileId && isProfileUnavailableForModel(authStore, lastProfileId, modelId),
                  ),
                  canLeaveLimitedAccount: canLeaveLimitedAccount({
                    provider,
                    profileId: lastProfileId,
                    pinned: preferredSource === "user" && lastProfileId === preferredProfileId,
                    // The walk has no model left once this run is held to the chat's own account
                    // (`routeAccount.onRemoved`).
                    hasNextModel:
                      params.authProfileProbe === true || (params.callerHasNextCandidate === true && !ownAccount),
                    // Where the provider allows no move between accounts, its other accounts are nowhere to go.
                    candidates: staysOnItsAccount({ store: authStore, profileId: lastProfileId, provider, modelId })
                      ? []
                      : profileCandidates,
                    tried: triedProfiles,
                    isUnavailable: (id) => isProfileUnavailableForModel(authStore, id, modelId),
                  }),
                  credentialType,
                  accountKind,
                  authProfileIdSource:
                    preferredSource === "user" && lastProfileId === preferredProfileId ? "user" : "auto",
                  authStorage,
                  modelRegistry,
                  agentId: workspaceResolution.agentId,
                  legacyBeforeAgentStartResult,
                  thinkLevel,
                  fastMode: attemptFastMode(),
                  verboseLevel: params.verboseLevel,
                  reasoningLevel: params.reasoningLevel,
                  toolResultFormat: resolvedToolResultFormat,
                  execOverrides: params.execOverrides,
                  bashElevated: params.bashElevated,
                  attended: params.attended,
                  timeoutMs: params.timeoutMs,
                  runId: params.runId,
                  abortSignal: params.abortSignal,
                  deferAttemptTimeoutLifecycle: params.deferAttemptTimeoutLifecycle,
                  shouldEmitToolResult: params.shouldEmitToolResult,
                  shouldEmitToolOutput: params.shouldEmitToolOutput,
                  onPartialReply: params.onPartialReply,
                  onAssistantMessageStart: params.onAssistantMessageStart,
                  onBlockReply: params.onBlockReply,
                  onBlockReplyFlush: params.onBlockReplyFlush,
                  blockReplyBreak: params.blockReplyBreak,
                  blockReplyChunking: params.blockReplyChunking,
                  onReasoningStream: params.onReasoningStream,
                  onReasoningEnd: params.onReasoningEnd,
                  onToolResult: params.onToolResult,
                  onAgentEvent: trackedOnAgentEvent,
                  extraSystemPrompt: params.extraSystemPrompt,
                  clientMessageId: params.clientMessageId,
                  turnStartId: params.turnStartId,
                  uiResponse: params.uiResponse,
                  replyToMessage: params.replyToMessage,
                  inputProvenance: params.inputProvenance,
                  inboundSystemContext: params.inboundSystemContext,
                  inboundSystemEntries: params.inboundSystemEntries,
                  teamChat: params.teamChat,
                  streamParams: params.streamParams,
                  ownerNumbers: params.ownerNumbers,
                  enforceFinalTag: params.enforceFinalTag,
                  bootstrapPromptWarningSignaturesSeen,
                  bootstrapPromptWarningSignature:
                    bootstrapPromptWarningSignaturesSeen[bootstrapPromptWarningSignaturesSeen.length - 1],
                  promptDryRun: params.promptDryRun,
                  compactOnly: params.compactOnly,
                }).catch((error: unknown) => {
                  throw ownFault(error) ?? error;
                });
                const attempt = withEarlierSends(params.runId, ownAttempt);
                turnHadBegun ||=
                  attempt.assistantTexts.length > 0 ||
                  attempt.toolMetas.length > 0 ||
                  assistantMessageHasOutputOrToolCall(attempt.lastAssistant);
                if (turnHadBegun) {
                  noteAgentRunWorkStarted(params.runId, attempt.toolMetas.length > 0 ? "tool" : "answer");
                }
                acted.ended(turnHadBegun);
                // A dry run (`run/prompt-dry-run.ts`) answered itself: nothing
                // was dispatched, so there is no result to assess, no account
                // to mark good or bad and no usage to keep.
                if (params.promptDryRun) {
                  if (attempt.promptError) {
                    throw attempt.promptError;
                  }
                  return {
                    meta: {
                      durationMs: Date.now() - started,
                      agentMeta: { sessionId: attempt.sessionIdUsed, provider, model: modelId },
                    },
                    ...(attempt.promptDryRun ? { promptDryRun: attempt.promptDryRun } : {}),
                  };
                }
                // A run that only compacts (`run/compact-only.ts`) made its one
                // request, the compaction call, and stores what it made. It
                // never retries, rotates or falls back: whoever started it
                // decides what a skip means.
                if (params.compactOnly) {
                  const compactOnly: CompactOnlyOutcome = attempt.compactionCacheCallCheckpoint
                    ? await storeCompactOnlyCheckpoint({
                        contextEngine,
                        runtimeContext: buildEmbeddedCompactionRuntimeContext({
                          sessionKey: params.sessionKey,
                          messageChannel: params.messageChannel,
                          messageProvider: params.messageProvider,
                          agentAccountId: params.agentAccountId,
                          currentChannelId: params.currentChannelId,
                          currentThreadTs: params.currentThreadTs,
                          currentMessageId: params.currentMessageId,
                          authProfileId: lastProfileId,
                          workspaceDir: resolvedWorkspace,
                          agentDir,
                          config: params.config,
                          skillsSnapshot: params.skillsSnapshot,
                          senderIsOwner: params.senderIsOwner,
                          ownerAuthoritySource: params.ownerAuthoritySource,
                          senderId: params.senderId,
                          provider,
                          modelId,
                          thinkLevel,
                          reasoningLevel: params.reasoningLevel,
                          bashElevated: params.bashElevated,
                          extraSystemPrompt: params.extraSystemPrompt,
                          ownerNumbers: params.ownerNumbers,
                          operatorPickedModel: params.operatorPickedModel,
                          onlyAccountId: params.onlyAccountId,
                          poolId: activePoolId,
                        }),
                        request: params.compactOnly,
                        checkpoint: attempt.compactionCacheCallCheckpoint,
                        runId: params.runId,
                        sessionId: params.sessionId,
                        sessionKey: params.sessionKey,
                        sessionFile: params.sessionFile,
                        tokenBudget: ctxInfo.tokens,
                      })
                    : {
                        compacted: false,
                        reason: attempt.compactOnlySkipReason ?? "call_not_made",
                        ...(attempt.promptError ? { detail: "attempt_failed" } : {}),
                      };
                  if (!compactOnly.compacted) {
                    // The call's live signal opened under the service's latch,
                    // which no compaction edge closes when nothing was stored.
                    emitCompactionActivity({
                      runId: params.runId,
                      phase: "end",
                      completed: false,
                      episodeId: params.compactOnly.operationId,
                    });
                  }
                  log.info(
                    `evt=compact_only_end compacted=${compactOnly.compacted}` +
                      `${compactOnly.compacted ? "" : ` reason=${compactOnly.reason}`} ` +
                      `runId=${params.runId} model=${provider}/${modelId}`,
                  );
                  return {
                    meta: {
                      durationMs: Date.now() - started,
                      agentMeta: { sessionId: attempt.sessionIdUsed, provider, model: modelId },
                    },
                    compactOnly,
                  };
                }

                const {
                  aborted,
                  promptError,
                  timedOut,
                  abortReason,
                  timedOutDuringCompaction,
                  sessionIdUsed,
                  lastAssistant,
                } = attempt;
                bootstrapPromptWarningSignaturesSeen =
                  attempt.bootstrapPromptWarningSignaturesSeen ??
                  (attempt.bootstrapPromptWarningSignature
                    ? Array.from(
                        new Set([...bootstrapPromptWarningSignaturesSeen, attempt.bootstrapPromptWarningSignature]),
                      )
                    : bootstrapPromptWarningSignaturesSeen);
                const lastAssistantUsage = normalizeUsage(lastAssistant?.usage as UsageLike);
                const attemptLastCallUsage = hasNonzeroUsage(lastAssistantUsage)
                  ? lastAssistantUsage
                  : hasNonzeroUsage(attempt.lastCallUsage)
                    ? attempt.lastCallUsage
                    : undefined;
                const attemptUsage = attempt.attemptUsage ?? attemptLastCallUsage ?? lastAssistantUsage;
                mergeUsageIntoAccumulator(usageAccumulator, attemptUsage);
                // Keep prompt size from the latest real model call so session totalTokens
                // reflects current context usage, not accumulated tool-loop usage or a
                // trailing synthetic zero-usage error assistant message.
                if (attemptLastCallUsage) {
                  lastRunCallUsage = attemptLastCallUsage;
                  lastRunPromptUsage = attemptLastCallUsage;
                  lastTurnTotal = attemptLastCallUsage.total;
                } else if (lastAssistantUsage === undefined && hasNonzeroUsage(attemptUsage)) {
                  lastRunPromptUsage = attemptUsage;
                  lastTurnTotal = attemptUsage.total;
                }
                // Asked for while the turn ran and still pending: served below
                // if the run compacts, else queued after the turn when it ends.
                const pendingCause = attempt.playerOneCompactionRequest?.cause;
                if (isAskedCompactionCause(pendingCause)) {
                  const pendingConfirmedPins = attempt.playerOneCompactionRequest?.confirmedPins;
                  unservedAskedCompaction = {
                    cause: pendingCause,
                    ...(pendingConfirmedPins?.length ? { confirmedPins: pendingConfirmedPins } : {}),
                  };
                }
                const attemptCompactionCount = Math.max(0, attempt.compactionCount ?? 0);
                autoCompactionCount += attemptCompactionCount;
                // The agent switched its own model and the turn stopped at a
                // safe seam: the walk runs the new model next and it resumes
                // the persisted turn (run/model-switch-seam.ts). Not a failure,
                // so nothing below (failover, account marks) applies.
                if (attempt.modelSwitchRequest && !aborted && !promptError && !timedOut) {
                  await recordHandedOverCost();
                  log.info(
                    `model switch mid-turn: ${provider}/${modelId} -> ` +
                      `${attempt.modelSwitchRequest.provider}/${attempt.modelSwitchRequest.model} ` +
                      `runId=${params.runId} sessionKey=${params.sessionKey ?? "?"}`,
                  );
                  noteSaidBeforeSwitch(params.runId, attempt);
                  throw new ModelSwitchRequest({
                    from: { provider, model: modelId },
                    target: attempt.modelSwitchRequest,
                  });
                }
                const activeErrorContext = resolveActiveErrorContext({
                  lastAssistant,
                  provider,
                  model: modelId,
                });
                const formattedAssistantErrorText = lastAssistant
                  ? formatAssistantErrorText(lastAssistant, {
                      cfg: params.config,
                      sessionKey: params.sessionKey ?? params.sessionId,
                      provider: activeErrorContext.provider,
                      model: activeErrorContext.model,
                    })
                  : undefined;
                const assistantErrorText =
                  lastAssistant?.stopReason === "error"
                    ? lastAssistant.errorMessage?.trim() || formattedAssistantErrorText
                    : undefined;

                const contextOverflowError = !aborted
                  ? (() => {
                      if (promptError) {
                        const errorText = describeUnknownError(promptError);
                        if (isLikelyContextOverflowError(errorText)) {
                          return { text: errorText, source: "promptError" as const };
                        }
                        // Prompt submission failed with a non-overflow error. Do not
                        // inspect prior assistant errors from history for this attempt.
                        return null;
                      }
                      if (assistantErrorText && isLikelyContextOverflowError(assistantErrorText)) {
                        return { text: assistantErrorText, source: "assistantError" as const };
                      }
                      return null;
                    })()
                  : null;

                // Provider-confirmed overflow is the last-resort recovery path.
                // Ordinarily the transport guard pauses before dispatch when Pi's
                // available output collapses to its one-token floor. If provider
                // accounting still rejects the request, compact the older completed
                // history here and retry the protected current turn. Direct OpenAI
                // Responses requests may already have passed through server-side
                // compaction before reaching this fallback.
                if (contextOverflowError) {
                  const providerConfirmedOverflow =
                    contextOverflowError.source === "assistantError" || !isPreemptiveContextOverflowError(promptError);
                  if (attempt.preflightImpossibleFitReason && providerConfirmedOverflow) {
                    return buildCompactionImpossibleFitRunResult({
                      reason: attempt.preflightImpossibleFitReason,
                      startedAtMs: started,
                      sessionId: sessionIdUsed,
                      provider,
                      model: model.id,
                      modelLabel: model.name,
                      contextWindowTokens: effectiveModel.contextWindow,
                      usageAccumulator,
                      lastRunPromptUsage,
                      lastCallUsage: lastRunCallUsage,
                      lastAssistant,
                      lastTurnTotal,
                      systemPromptReport: attempt.systemPromptReport,
                    });
                  }
                  const overflowDiagId = createCompactionDiagId();
                  const errorText = contextOverflowError.text;
                  const msgCount = attempt.messagesSnapshot?.length ?? 0;
                  // Typed classification: the provider's own numbers beat our
                  // estimates, and recording which detector matched is how unknown
                  // provider shapes get learned from live traffic rather than guessed.
                  const overflowVerdict = detectContextOverflow({
                    provider,
                    errorMessage: errorText,
                  });
                  const observedOverflowTokens =
                    /* secret-scan-ok -- token count */ overflowVerdict.observedTokens ??
                    extractObservedOverflowTokenCount(errorText);
                  log.warn(
                    `[context-overflow-diag] sessionKey=${params.sessionKey ?? params.sessionId} ` +
                      `provider=${provider}/${modelId} source=${contextOverflowError.source} ` +
                      `messages=${msgCount} sessionFile=${params.sessionFile} ` +
                      `diagId=${overflowDiagId} compactionAttempts=${overflowCompactionAttempts} ` +
                      `observedTokens=${observedOverflowTokens ?? "unknown"} ` +
                      `limitTokens=${overflowVerdict.limitTokens ?? "unknown"} ` +
                      `detector=${overflowVerdict.detector} confidence=${overflowVerdict.confidence} ` +
                      `error=${errorText.slice(0, 200)}`,
                  );
                  if (overflowVerdict.overflow && overflowVerdict.confidence === "heuristic") {
                    // No exact detector owns this shape yet. Record a digit-masked
                    // signature so the provider can be added from a real payload.
                    log.warn(
                      `[context-overflow-shape] unrecognised provider shape; ` +
                        `signature=${describeUnknownOverflowShape({ provider, errorMessage: errorText })}`,
                    );
                  }
                  const isCompactionFailure = isCompactionFailureError(errorText);
                  if (params.inputSystemEntry?.type === "pre-compaction-check") {
                    log.warn(
                      `context overflow during pre-compaction-check for ${provider}/${modelId}; skipping overflow recovery so operator compaction proceeds`,
                    );
                    return {
                      payloads: [
                        {
                          text: CONTEXT_OVERFLOW_NOTICE,
                          isError: true,
                        },
                      ],
                      meta: {
                        durationMs: Date.now() - started,
                        agentMeta: buildErrorAgentMeta({
                          sessionId: sessionIdUsed,
                          provider,
                          model: model.id,
                          usageAccumulator,
                          lastRunPromptUsage,
                          lastCallUsage: lastRunCallUsage,
                          lastAssistant,
                          lastTurnTotal,
                        }),
                        systemPromptReport: attempt.systemPromptReport,
                        error: {
                          kind: isCompactionFailure ? "compaction_failure" : "context_overflow",
                          message: isSandboxedSession() ? CONTEXT_OVERFLOW_NOTICE : errorText,
                          ...(!isSandboxedSession() && attempt.virtualAccountFailureTrace
                            ? { failureTrace: attempt.virtualAccountFailureTrace }
                            : {}),
                        },
                        ...(!isSandboxedSession() && attempt.virtualAccountFailureTrace
                          ? { virtualAccountFailureTrace: attempt.virtualAccountFailureTrace }
                          : {}),
                      },
                    };
                  }
                  const hadAttemptLevelCompaction = attemptCompactionCount > 0;
                  // If this attempt already compacted (SDK auto-compaction), avoid immediately
                  // running another explicit compaction for the same overflow trigger.
                  if (
                    !isCompactionFailure &&
                    hadAttemptLevelCompaction &&
                    overflowCompactionAttempts < MAX_OVERFLOW_COMPACTION_ATTEMPTS
                  ) {
                    overflowCompactionAttempts++;
                    log.warn(
                      `context overflow persisted after in-attempt compaction (attempt ${overflowCompactionAttempts}/${MAX_OVERFLOW_COMPACTION_ATTEMPTS}); retrying prompt without additional compaction for ${provider}/${modelId}`,
                    );
                    continue;
                  }
                  // Attempt explicit overflow compaction only when this attempt did not
                  // already auto-compact.
                  if (
                    !isCompactionFailure &&
                    !hadAttemptLevelCompaction &&
                    overflowCompactionAttempts < MAX_OVERFLOW_COMPACTION_ATTEMPTS
                  ) {
                    if (log.isEnabled("debug")) {
                      log.debug(
                        `[compaction-diag] decision diagId=${overflowDiagId} branch=compact ` +
                          `isCompactionFailure=${isCompactionFailure} hasOversizedToolResults=unknown ` +
                          `attempt=${overflowCompactionAttempts + 1} maxAttempts=${MAX_OVERFLOW_COMPACTION_ATTEMPTS}`,
                      );
                    }
                    overflowCompactionAttempts++;
                    log.warn(
                      `context overflow detected (attempt ${overflowCompactionAttempts}/${MAX_OVERFLOW_COMPACTION_ATTEMPTS}); attempting auto-compaction for ${provider}/${modelId}`,
                    );
                    let compactResult: Awaited<ReturnType<typeof contextEngine.compact>>;
                    // When the engine owns compaction, hooks are not fired inside
                    // compactEmbeddedPiSessionDirect (which is bypassed).  Fire them
                    // here so subscribers (memory extensions, usage trackers) are
                    // notified even on overflow-recovery compactions.
                    const overflowEngineOwnsCompaction = contextEngine.info.ownsCompaction === true;
                    const overflowHookRunner = overflowEngineOwnsCompaction ? hookRunner : null;
                    // The episode the attempt's compaction call opened, when it made
                    // one: this compaction is that call's, and one id names it to the
                    // chat and on every entry (run/compaction-call-signal.ts).
                    const overflowCompactionOperationId =
                      readCompactionCallSignalEpisodeId({ sessionKey: params.sessionKey, runId: params.runId }) ??
                      `${params.runId}:${overflowDiagId}`;
                    let durableOverflowCompactionStarted = false;
                    // Named on the live push, so the listeners do not walk the
                    // session index to find the session from the file path.
                    const overflowBroadcastSessionKey = canonicalSessionKeyForBroadcast(params.sessionKey);
                    const overflowWriter = {
                      transcriptPath: params.sessionFile,
                      ...(overflowBroadcastSessionKey ? { sessionKey: overflowBroadcastSessionKey } : {}),
                    };
                    // One edge through the service: the durable entry (only when the
                    // engine owns the compaction; otherwise the direct path underneath
                    // writes it), then the live signal attached clients need, since
                    // the entry reaches them in a snapshot that generally arrives
                    // after the run has finished.
                    const writeDurableOverflowCompactionStatus = (
                      state: "running" | "completed" | "cancelled" | "failed" | "skipped",
                    ) => {
                      const durable =
                        overflowEngineOwnsCompaction && (state === "running" || durableOverflowCompactionStarted);
                      const statusResult = recordCompactionEdge({
                        ...(durable ? { writer: overflowWriter } : {}),
                        sessionKey: params.sessionKey,
                        runId: params.runId,
                        signalRunId: params.runId,
                        operationId: overflowCompactionOperationId,
                        state,
                        trigger: "overflow",
                      });
                      if (!statusResult.ok) {
                        log.warn(
                          `overflow compaction status entry not written: ${statusResult.error ?? "unknown error"}`,
                        );
                      }
                      return durable && statusResult.ok;
                    };
                    durableOverflowCompactionStarted = writeDurableOverflowCompactionStatus("running");
                    if (overflowHookRunner?.hasHooks("before_compaction")) {
                      try {
                        await overflowHookRunner.runBeforeCompaction(
                          { messageCount: -1, sessionFile: params.sessionFile },
                          hookCtx,
                        );
                      } catch (hookErr) {
                        log.warn(`before_compaction hook failed during overflow recovery: ${String(hookErr)}`);
                      }
                    }
                    try {
                      const overflowCompactionRuntimeContext = {
                        ...buildEmbeddedCompactionRuntimeContext({
                          sessionKey: params.sessionKey,
                          messageChannel: params.messageChannel,
                          messageProvider: params.messageProvider,
                          agentAccountId: params.agentAccountId,
                          currentChannelId: params.currentChannelId,
                          currentThreadTs: params.currentThreadTs,
                          currentMessageId: params.currentMessageId,
                          authProfileId: lastProfileId,
                          workspaceDir: resolvedWorkspace,
                          agentDir,
                          config: params.config,
                          skillsSnapshot: params.skillsSnapshot,
                          senderIsOwner: params.senderIsOwner,
                          ownerAuthoritySource: params.ownerAuthoritySource,
                          senderId: params.senderId,
                          provider,
                          modelId,
                          thinkLevel,
                          reasoningLevel: params.reasoningLevel,
                          bashElevated: params.bashElevated,
                          extraSystemPrompt: params.extraSystemPrompt,
                          ownerNumbers: params.ownerNumbers,
                          operatorPickedModel: params.operatorPickedModel,
                          onlyAccountId: params.onlyAccountId,
                          poolId: activePoolId,
                        }),
                        runId: params.runId,
                        operationId: overflowCompactionOperationId,
                        trigger: "overflow",
                        ...(observedOverflowTokens !== undefined ? { currentTokenCount: observedOverflowTokens } : {}),
                        diagId: overflowDiagId,
                        ...(params.keepSessionAccount ? { keepSessionAccount: true } : {}),
                        attempt: overflowCompactionAttempts,
                        maxAttempts: MAX_OVERFLOW_COMPACTION_ATTEMPTS,
                        // The attempt already made the summary from the turn's own request.
                        ...(attempt.compactionCacheCallCheckpoint
                          ? { cacheCallCheckpoint: attempt.compactionCacheCallCheckpoint }
                          : {}),
                      };
                      compactResult = await contextEngine.compact({
                        sessionId: params.sessionId,
                        sessionKey: params.sessionKey,
                        sessionFile: params.sessionFile,
                        // The window the provider's overflow named, when smaller than the row's (a model change
                        // that shrank it): compaction aims at what the provider will take (A3).
                        tokenBudget:
                          overflowVerdict.limitTokens !== undefined &&
                          Number.isFinite(overflowVerdict.limitTokens) &&
                          overflowVerdict.limitTokens > 0
                            ? Math.min(ctxInfo.tokens, overflowVerdict.limitTokens)
                            : ctxInfo.tokens,
                        ...(observedOverflowTokens !== undefined ? { currentTokenCount: observedOverflowTokens } : {}),
                        force: true,
                        compactionTarget: "budget",
                        runtimeContext: overflowCompactionRuntimeContext,
                      });
                      if (compactResult.ok && compactResult.compacted) {
                        await runContextEngineMaintenance({
                          contextEngine,
                          sessionId: params.sessionId,
                          sessionKey: params.sessionKey,
                          sessionFile: params.sessionFile,
                          reason: "compaction",
                          runtimeContext: overflowCompactionRuntimeContext,
                        });
                      }
                    } catch (compactErr) {
                      log.warn(
                        `contextEngine.compact() threw during overflow recovery for ${provider}/${modelId}: ${String(compactErr)}`,
                      );
                      compactResult = { ok: false, compacted: false, reason: String(compactErr) };
                    }
                    writeDurableOverflowCompactionStatus(
                      params.abortSignal?.aborted
                        ? "cancelled"
                        : compactResult.ok && compactResult.compacted
                          ? "completed"
                          : compactResult.ok
                            ? "skipped"
                            : "failed",
                    );
                    if (
                      compactResult.ok &&
                      compactResult.compacted &&
                      overflowHookRunner?.hasHooks("after_compaction")
                    ) {
                      try {
                        await overflowHookRunner.runAfterCompaction(
                          {
                            messageCount: -1,
                            compactedCount: -1,
                            tokenCount: compactResult.result?.tokensAfter,
                            sessionFile: params.sessionFile,
                          },
                          hookCtx,
                        );
                      } catch (hookErr) {
                        log.warn(`after_compaction hook failed during overflow recovery: ${String(hookErr)}`);
                      }
                    }
                    if (compactResult.compacted) {
                      autoCompactionCount += 1;
                      // Loop-breaker. Compaction is not guaranteed to free space: a
                      // small compactable prefix can be replaced by a checkpoint of
                      // comparable size (observed on the 32k fixture -- a 457-token
                      // prefix became an ~11,700-character checkpoint). Under
                      // demand-driven compaction that would be overflow -> compact ->
                      // overflow forever, so a non-reductive result retires the
                      // compaction remedy and leaves the other remedies (tool-result
                      // truncation, terminal capacity failure) to run.
                      const reductionBefore = /* secret-scan-ok -- token count */ compactResult.result?.tokensBefore;
                      const reductionAfter = /* secret-scan-ok -- token count */ compactResult.result?.tokensAfter;
                      if (
                        typeof reductionBefore === "number" &&
                        typeof reductionAfter === "number" &&
                        reductionBefore - reductionAfter < MINIMUM_COMPACTION_SAVINGS_TOKENS &&
                        overflowCompactionAttempts < MAX_OVERFLOW_COMPACTION_ATTEMPTS
                      ) {
                        log.warn(
                          `auto-compaction freed no material space for ${provider}/${modelId} ` +
                            `(${reductionBefore} -> ${reductionAfter}); retiring compaction for this run`,
                        );
                        overflowCompactionAttempts = MAX_OVERFLOW_COMPACTION_ATTEMPTS;
                      }
                      log.info(`auto-compaction succeeded for ${provider}/${modelId}; retrying prompt`);
                      // Bubble the same "Compacted" line the manual /compact handler
                      // emits, so the chat shows a "⚙️ Auto-compacted (X → Y) •
                      // Context …" line and the user sees that auto-compaction ran.
                      // Without this the overflow recovery is silent to the UI:
                      // the divider lands in history but no system event explains
                      // why the prompt window suddenly shrank.
                      try {
                        const sessionKeyForEvent =
                          typeof params.sessionKey === "string" && params.sessionKey.trim() ? params.sessionKey : null;
                        if (sessionKeyForEvent) {
                          const tokensBefore = observedOverflowTokens ?? compactResult.result?.tokensBefore;
                          const tokensAfter = compactResult.result?.tokensAfter;
                          const label =
                            tokensBefore != null && tokensAfter != null
                              ? `Auto-compacted (${formatTokenCount(tokensBefore)} → ${formatTokenCount(tokensAfter)})`
                              : tokensBefore != null
                                ? `Auto-compacted (${formatTokenCount(tokensBefore)} before)`
                                : "Auto-compacted";
                          const contextSummary = formatContextUsageShort(
                            typeof tokensAfter === "number" && tokensAfter > 0 ? tokensAfter : null,
                            typeof ctxInfo.tokens === "number" && ctxInfo.tokens > 0 ? ctxInfo.tokens : null,
                          );
                          enqueueSystemEvent(`⚙️ ${label} • ${contextSummary}`, {
                            sessionKey: sessionKeyForEvent,
                          });
                        }
                      } catch (eventErr) {
                        log.warn(`enqueueSystemEvent failed after auto-compaction: ${String(eventErr)}`);
                      }
                      continue;
                    }
                    const heldFailure = heldAccountSummaryFailure({
                      onlyAccountId: params.onlyAccountId,
                      result: compactResult,
                      provider,
                      model: modelId,
                    });
                    if (heldFailure) {
                      throw heldFailure;
                    }
                    log.warn(
                      `auto-compaction failed for ${provider}/${modelId}: ${compactResult.reason ?? "nothing to compact"}`,
                    );
                  }
                  // Fallback: try truncating oversized tool results in the session.
                  // This handles the case where a single tool result exceeds the
                  // context window and compaction cannot reduce it further.
                  if (!toolResultTruncationAttempted) {
                    const contextWindowTokens = ctxInfo.tokens;
                    const hasOversized = attempt.messagesSnapshot
                      ? sessionLikelyHasOversizedToolResults({
                          messages: attempt.messagesSnapshot,
                          contextWindowTokens,
                        })
                      : false;

                    if (hasOversized) {
                      if (log.isEnabled("debug")) {
                        log.debug(
                          `[compaction-diag] decision diagId=${overflowDiagId} branch=truncate_tool_results ` +
                            `isCompactionFailure=${isCompactionFailure} hasOversizedToolResults=${hasOversized} ` +
                            `attempt=${overflowCompactionAttempts} maxAttempts=${MAX_OVERFLOW_COMPACTION_ATTEMPTS}`,
                        );
                      }
                      toolResultTruncationAttempted = true;
                      log.warn(
                        `[context-overflow-recovery] Attempting tool result truncation for ${provider}/${modelId} ` +
                          `(contextWindow=${contextWindowTokens} tokens)`,
                      );
                      const truncResult = await truncateOversizedToolResultsInSession({
                        sessionFile: params.sessionFile,
                        contextWindowTokens,
                        sessionId: params.sessionId,
                        sessionKey: params.sessionKey,
                      });
                      if (truncResult.truncated) {
                        log.info(
                          `[context-overflow-recovery] Truncated ${truncResult.truncatedCount} tool result(s); retrying prompt`,
                        );
                        // Do NOT reset overflowCompactionAttempts here — the global cap must remain
                        // enforced across all iterations to prevent unbounded compaction cycles (OC-65).
                        continue;
                      }
                      log.warn(
                        `[context-overflow-recovery] Tool result truncation did not help: ${truncResult.reason ?? "unknown"}`,
                      );
                    } else if (log.isEnabled("debug")) {
                      log.debug(
                        `[compaction-diag] decision diagId=${overflowDiagId} branch=give_up ` +
                          `isCompactionFailure=${isCompactionFailure} hasOversizedToolResults=${hasOversized} ` +
                          `attempt=${overflowCompactionAttempts} maxAttempts=${MAX_OVERFLOW_COMPACTION_ATTEMPTS}`,
                      );
                    }
                  }
                  if (
                    (isCompactionFailure ||
                      overflowCompactionAttempts >= MAX_OVERFLOW_COMPACTION_ATTEMPTS ||
                      toolResultTruncationAttempted) &&
                    log.isEnabled("debug")
                  ) {
                    log.debug(
                      `[compaction-diag] decision diagId=${overflowDiagId} branch=give_up ` +
                        `isCompactionFailure=${isCompactionFailure} hasOversizedToolResults=unknown ` +
                        `attempt=${overflowCompactionAttempts} maxAttempts=${MAX_OVERFLOW_COMPACTION_ATTEMPTS}`,
                    );
                  }
                  const kind = isCompactionFailure ? "compaction_failure" : "context_overflow";
                  return {
                    payloads: [
                      {
                        text: CONTEXT_OVERFLOW_NOTICE,
                        isError: true,
                      },
                    ],
                    meta: {
                      durationMs: Date.now() - started,
                      agentMeta: buildErrorAgentMeta({
                        sessionId: sessionIdUsed,
                        provider,
                        model: model.id,
                        usageAccumulator,
                        lastRunPromptUsage,
                        lastCallUsage: lastRunCallUsage,
                        lastAssistant,
                        lastTurnTotal,
                      }),
                      systemPromptReport: attempt.systemPromptReport,
                      error: {
                        kind,
                        message: isSandboxedSession() ? CONTEXT_OVERFLOW_NOTICE : errorText,
                        ...(!isSandboxedSession() && attempt.virtualAccountFailureTrace
                          ? { failureTrace: attempt.virtualAccountFailureTrace }
                          : {}),
                      },
                      ...(!isSandboxedSession() && attempt.virtualAccountFailureTrace
                        ? { virtualAccountFailureTrace: attempt.virtualAccountFailureTrace }
                        : {}),
                    },
                  };
                }

                // A3: a Player One AI plan account's refusal, read by the provider before generic failover handling
                // (shared between thrown promptError and assistant stopReason="error").
                const handlePlayerOnePlanRefusal = async (
                  errorText: string | undefined,
                ): Promise<"continue" | "unhandled"> => {
                  if (aborted || !attemptProfileId) {
                    return "unhandled";
                  }
                  const refusal = readPlayerOnePlanRefusal({
                    provider,
                    profileId: attemptProfileId,
                    errorText,
                    cfg: params.config,
                    now: Date.now(),
                  });
                  if (!refusal) {
                    return "unhandled";
                  }
                  const step = await playerOnePlanRefusals.onRefusal({
                    refusal,
                    profileId: attemptProfileId,
                    model: modelId,
                    now: Date.now(),
                  });
                  if (step.action === "retry") {
                    log.info(`evt=plan_refusal_busy_retry runId=${params.runId} delayMs=${step.delayMs}`);
                    try {
                      await sleepWithAbort(step.delayMs, params.abortSignal);
                    } catch (err) {
                      const abortErr = new Error("Operation aborted", { cause: err });
                      abortErr.name = "AbortError";
                      throw abortErr;
                    }
                    return "continue";
                  }
                  // The check may have rotated the key or changed the plan's real model/wire:
                  // reload the account, refresh models.json and the resolved model/context window,
                  // then re-apply the API key on the refreshed authStorage before the one retry.
                  if (
                    step.action === "retry-after-check" &&
                    reloadPlayerOnePlanAccount(authStore, agentDir, attemptProfileId)
                  ) {
                    try {
                      await ensurePlayerOneModelsJson(params.config, agentDir);
                      const refreshed = await resolveModelAsync(provider, modelId, agentDir, params.config);
                      if (!refreshed.model) {
                        log.warn(`evt=plan_refusal_retry_skipped runId=${params.runId} reason=model_unavailable`);
                      } else {
                        const refreshedCtxInfo = resolveModelContextWindow(refreshed.model);
                        const refreshedCtxGuard = evaluateContextWindowGuard({
                          info: refreshedCtxInfo,
                          warnBelowTokens: CONTEXT_WINDOW_WARN_BELOW_TOKENS, // secret-scan-ok: token count constant
                          hardMinTokens: CONTEXT_WINDOW_HARD_MIN_TOKENS, // secret-scan-ok: token count constant
                        });
                        if (refreshedCtxGuard.shouldWarn) {
                          log.warn(
                            `low context window: ${provider}/${modelId} ctx=${refreshedCtxGuard.tokens} (warn<${CONTEXT_WINDOW_WARN_BELOW_TOKENS}) source=${refreshedCtxGuard.source}`,
                          );
                        }
                        if (refreshedCtxGuard.shouldBlock) {
                          log.error(
                            `blocked model (context window too small): ${provider}/${modelId} ctx=${refreshedCtxGuard.tokens} (min=${CONTEXT_WINDOW_HARD_MIN_TOKENS}) source=${refreshedCtxGuard.source}`,
                          );
                          log.warn(
                            `evt=plan_refusal_retry_skipped runId=${params.runId} reason=context_window_too_small`,
                          );
                        } else {
                          model = refreshed.model;
                          authStorage = refreshed.authStorage;
                          modelRegistry = refreshed.modelRegistry;
                          runtimeModel = model;
                          ctxInfo = refreshedCtxInfo;
                          effectiveModel = toEffectiveModel(runtimeModel, ctxInfo);
                          await applyApiKeyInfo(attemptProfileId);
                          return "continue";
                        }
                      }
                    } catch (err) {
                      log.warn(
                        `evt=plan_refusal_retry_skipped runId=${params.runId} error=${err instanceof Error ? err.name : "unknown"}`,
                      );
                    }
                  }
                  if (step.action === "fail") {
                    if (await advanceAuthProfile(step.error.reason)) {
                      return "continue";
                    }
                    await recordHandedOverCost();
                    throw step.error;
                  }
                  return "unhandled";
                };

                if (promptError && !aborted) {
                  // No account was asked, so none is rested and no other one is tried.
                  if (isTurnContinuationError(promptError)) {
                    throw promptError;
                  }
                  const promptOwnFault = ownFault(promptError);
                  if (promptOwnFault) {
                    throw promptOwnFault;
                  }
                  // Normalize wrapped errors (e.g. abort-wrapped RESOURCE_EXHAUSTED) into
                  // FailoverError so rate-limit classification works even for nested shapes.
                  const normalizedPromptFailover = coerceToFailoverError(promptError, {
                    provider: activeErrorContext.provider,
                    model: activeErrorContext.model,
                    profileId: lastProfileId,
                  });
                  const promptErrorDetails = normalizedPromptFailover
                    ? describeFailoverError(normalizedPromptFailover)
                    : describeFailoverError(promptError);
                  const errorText = promptErrorDetails.message || describeUnknownError(promptError);
                  if (await maybeRefreshRuntimeAuthForAuthError(errorText, runtimeAuthRetry)) {
                    authRetryPending = true;
                    continue;
                  }
                  // Handle role ordering errors with a user-friendly message
                  if (/incorrect role information|roles must alternate/i.test(errorText)) {
                    const roleOrderingMessage =
                      "Message ordering conflict - please try again. If this persists, start a new chat.";
                    return {
                      payloads: [
                        {
                          text: roleOrderingMessage,
                          isError: true,
                        },
                      ],
                      meta: {
                        durationMs: Date.now() - started,
                        agentMeta: buildErrorAgentMeta({
                          sessionId: sessionIdUsed,
                          provider,
                          model: model.id,
                          usageAccumulator,
                          lastRunPromptUsage,
                          lastCallUsage: lastRunCallUsage,
                          lastAssistant,
                          lastTurnTotal,
                        }),
                        systemPromptReport: attempt.systemPromptReport,
                        error: {
                          kind: "role_ordering",
                          message: isSandboxedSession() ? roleOrderingMessage : errorText,
                        },
                      },
                    };
                  }
                  // Handle image size errors with a user-friendly message (no retry needed)
                  const imageSizeError = parseImageSizeError(errorText);
                  if (imageSizeError) {
                    const maxMb = imageSizeError.maxMb;
                    const maxMbLabel = typeof maxMb === "number" && Number.isFinite(maxMb) ? `${maxMb}` : null;
                    const maxBytesHint = maxMbLabel ? ` (max ${maxMbLabel}MB)` : "";
                    const imageSizeMessage =
                      `Image too large for the model${maxBytesHint}. ` +
                      "Please compress or resize the image and try again.";
                    return {
                      payloads: [
                        {
                          text: imageSizeMessage,
                          isError: true,
                        },
                      ],
                      meta: {
                        durationMs: Date.now() - started,
                        agentMeta: buildErrorAgentMeta({
                          sessionId: sessionIdUsed,
                          provider,
                          model: model.id,
                          usageAccumulator,
                          lastRunPromptUsage,
                          lastCallUsage: lastRunCallUsage,
                          lastAssistant,
                          lastTurnTotal,
                        }),
                        systemPromptReport: attempt.systemPromptReport,
                        error: {
                          kind: "image_size",
                          message: isSandboxedSession() ? imageSizeMessage : errorText,
                        },
                      },
                    };
                  }
                  const planPromptErrorText =
                    promptErrorDetails.status !== undefined && !/^\d{3}\b/.test(errorText.trim())
                      ? `${promptErrorDetails.status}: ${errorText}`
                      : errorText;
                  if ((await handlePlayerOnePlanRefusal(planPromptErrorText)) === "continue") {
                    const r = promptErrorDetails.reason ?? classifyFailoverReason(planPromptErrorText);
                    noteRefusal(r, planPromptErrorText, !aborted && !timedOut, promptErrorDetails.status);
                    continue;
                  }
                  const promptOutboundError =
                    promptError instanceof OutboundTransportError ? promptError : attempt.outboundTransportError;
                  if (isRemovedAccountTransportError(promptOutboundError) && attemptProfileId) {
                    unavailableProfiles.add(attemptProfileId);
                  }
                  const promptFailureVerdict = await reportThroughSeam(
                    promptOutboundError ?? normalizedPromptFailover ?? promptError,
                    attempt.virtualAccountFailureTrace,
                  );
                  const promptFailoverReason =
                    promptFailureVerdict.failoverReason ??
                    promptErrorDetails.reason ??
                    classifyFailoverReason(errorText);
                  const promptProfileFailureReason = promptFailureVerdict.profileFailureReason;
                  const promptFailoverFailure = promptFailoverReason !== null || isFailoverErrorMessage(errorText);
                  // Capture the failing profile before auth-profile rotation mutates `lastProfileId`.
                  const failedPromptProfileId = attemptProfileId;
                  const logPromptFailoverDecision = createFailoverDecisionLogger({
                    stage: "prompt",
                    runId: params.runId,
                    rawError: errorText,
                    failoverReason: promptFailoverReason,
                    profileFailureReason: promptProfileFailureReason,
                    provider,
                    model: modelId,
                    profileId: failedPromptProfileId,
                    fallbackConfigured,
                    aborted,
                  });
                  if (promptFailureVerdict.rescued) {
                    // Same account, fresh credential; no bench happened.
                    logPromptFailoverDecision("refresh_rescue");
                    continue;
                  }
                  noteRefusal(promptFailoverReason, errorText, !aborted && !timedOut, promptErrorDetails.status);
                  if (
                    !aborted &&
                    !timedOut &&
                    !attempt.preContentRetriesExhausted &&
                    promptFailureVerdict.transientRetryable &&
                    attemptProfileId &&
                    !transientRetriedProfiles.has(attemptProfileId) &&
                    !isProfileUnavailableForModel(authStore, attemptProfileId, modelId)
                  ) {
                    // 1 bounded in-place retry on transient 5xx / 408 / network drop preserves prompt cache before rotating accounts.
                    log.warn(
                      `evt=transient_same_account_retry stage=prompt runId=${params.runId} ` +
                        `provider=${provider}/${modelId} reason=${promptFailoverReason ?? "unknown"}`,
                    );
                    transientRetriedProfiles.add(attemptProfileId);
                    continue;
                  }
                  // A refused recommendation is answered on the connection that refused it, by its provider's next
                  // model: asking the next connection for the same model could move a plan's turn onto a key that bills.
                  const leavesModelAtOnce = leavesRefusedModelAtOnce(promptFailoverReason);
                  if (promptFailoverFailure && !leavesModelAtOnce && (await advanceAuthProfile(promptFailoverReason))) {
                    logPromptFailoverDecision("rotate_profile");
                    if (!promptOutboundError) {
                      await maybeBackoffBeforeOverloadFailover(promptFailoverReason);
                    }
                    continue;
                  }
                  const fallbackThinking = pickFallbackThinkingLevel({
                    message: errorText,
                    attempted: attemptedThinking,
                    failoverReason: promptFailoverReason,
                  });
                  if (fallbackThinking) {
                    log.warn(
                      `unsupported thinking level for ${provider}/${modelId}; retrying with ${fallbackThinking}`,
                    );
                    thinkLevel = fallbackThinking;
                    continue;
                  }
                  // Throw FailoverError for prompt-side failover reasons when fallbacks
                  // are configured so outer model fallback can continue on overload,
                  // rate-limit, auth, or billing failures.
                  if (
                    promptFailoverFailure &&
                    (fallbackConfigured || (params.onModelRefusal && isModelRefusalReason(promptFailoverReason)))
                  ) {
                    const status = resolveFailoverStatus(promptFailoverReason ?? "unknown");
                    const promptCooldownUntil = promptFailureVerdict.cooldownUntil;
                    const promptRetryAfterMs =
                      promptCooldownUntil !== undefined && promptCooldownUntil > Date.now()
                        ? promptCooldownUntil - Date.now()
                        : undefined;
                    logPromptFailoverDecision("fallback_model", { status });
                    await maybeBackoffBeforeOverloadFailover(promptFailoverReason);
                    throw (
                      (promptRetryAfterMs === undefined ? normalizedPromptFailover : undefined) ??
                      new FailoverError(errorText, {
                        reason: promptFailoverReason ?? "unknown",
                        provider,
                        model: modelId,
                        profileId: lastProfileId,
                        status: resolveFailoverStatus(promptFailoverReason ?? "unknown"),
                        ...(promptRetryAfterMs !== undefined ? { retryAfterMs: promptRetryAfterMs } : {}),
                      })
                    );
                  }
                  if (promptFailoverFailure || promptFailoverReason) {
                    logPromptFailoverDecision("surface_error");
                  }
                  throw promptError;
                }

                const hasThink = lastAssistant?.content?.some((b) => b.type === "thinking") === true;
                const assistantClean = !aborted && !timedOut && !hasThink;
                const answerOwnFault =
                  lastAssistant?.stopReason === "error" && !aborted ? ownFault(lastAssistant.errorMessage) : undefined;
                if (answerOwnFault) {
                  throw answerOwnFault;
                }
                const preliminaryAssistantFailoverReason = classifyFailoverReason(lastAssistant?.errorMessage ?? "");
                const fallbackThinking = pickFallbackThinkingLevel({
                  message: lastAssistant?.errorMessage,
                  attempted: attemptedThinking,
                  failoverReason: preliminaryAssistantFailoverReason,
                });
                if (fallbackThinking && !aborted) {
                  noteRefusal(preliminaryAssistantFailoverReason, lastAssistant?.errorMessage, assistantClean);
                  log.warn(`unsupported thinking level for ${provider}/${modelId}; retrying with ${fallbackThinking}`);
                  thinkLevel = fallbackThinking;
                  continue;
                }

                // A call that thought through its whole output allowance left
                // nothing to run, and the turn would end there (#87). Continue
                // it once at a lower effort: the attempt resumes the persisted
                // turn and leaves the cut-off call out of the request.
                if (!aborted && !timedOut && thinkingSpentAt === undefined && isOutputSpentOnThinking(lastAssistant)) {
                  // The level as the row's spec sent it, and the lower ones it
                  // offers: one it does not offer would be clamped back.
                  const effortSpec = resolveEffectiveEffortSpecOrDerived({
                    provider,
                    modelId,
                    reasoning: model.reasoning,
                    cfg: params.config,
                  });
                  const ranAt = clampEffortLevel(thinkLevel, effortSpec);
                  const lowerEffort = lowerEffortAfterThinkingSpent(ranAt, effortSpec.levels);
                  if (lowerEffort) {
                    log.warn(
                      `evt=output-spent-on-thinking runId=${params.runId} model=${provider}/${modelId} ` +
                        `effort=${ranAt} outputTokens=${lastAssistantUsage?.output ?? "unknown"} ` + // secret-scan-ok -- token count
                        `continueAt=${lowerEffort}`,
                    );
                    thinkingSpentAt = ranAt;
                    thinkingSpentContinueAt = lowerEffort;
                    thinkLevel = lowerEffort;
                    noteAgentRunRefusedBeforeWork(params.runId, null);
                    continue;
                  }
                }

                // A3: a Player One AI plan account's refusal, read by the provider before the generic handling.
                if (
                  lastAssistant?.stopReason === "error" &&
                  (await handlePlayerOnePlanRefusal(lastAssistant.errorMessage)) === "continue"
                ) {
                  noteRefusal(preliminaryAssistantFailoverReason, lastAssistant?.errorMessage, assistantClean);
                  continue;
                }

                const outboundTransportFailure =
                  lastAssistant?.stopReason === "error" ? attempt.outboundTransportError : undefined;
                if (isRemovedAccountTransportError(outboundTransportFailure) && attemptProfileId) {
                  unavailableProfiles.add(attemptProfileId);
                }
                const authFailure = isAuthAssistantError(lastAssistant);
                const rateLimitFailure = isRateLimitAssistantError(lastAssistant);
                const billingFailure = isBillingAssistantError(lastAssistant);
                const failoverFailure = isFailoverAssistantError(lastAssistant) || Boolean(outboundTransportFailure);
                const cloudCodeAssistFormatError = attempt.cloudCodeAssistFormatError;
                const imageDimensionError = parseImageDimensionError(lastAssistant?.errorMessage ?? "");

                if (
                  authFailure &&
                  (await maybeRefreshRuntimeAuthForAuthError(lastAssistant?.errorMessage ?? "", runtimeAuthRetry))
                ) {
                  authRetryPending = true;
                  continue;
                }
                const assistantFailureVerdict =
                  failoverFailure || timedOut || authFailure || rateLimitFailure || billingFailure
                    ? await reportThroughSeam(
                        outboundTransportFailure ??
                          (lastAssistant?.errorMessage?.trim()
                            ? lastAssistant.errorMessage
                            : new FailoverError(timedOut ? "LLM request timed out." : "LLM request failed.", {
                                reason: timedOut
                                  ? "timeout"
                                  : rateLimitFailure
                                    ? "rate_limit"
                                    : billingFailure
                                      ? "billing"
                                      : authFailure
                                        ? "auth"
                                        : (preliminaryAssistantFailoverReason ?? "unknown"),
                              })),
                        attempt.virtualAccountFailureTrace,
                      )
                    : undefined;
                const assistantFailoverReason =
                  assistantFailureVerdict?.failoverReason ?? preliminaryAssistantFailoverReason;
                const assistantProfileFailureReason = assistantFailureVerdict?.profileFailureReason ?? null;
                // Capture the failing profile before auth-profile rotation mutates `lastProfileId`.
                const failedAssistantProfileId = attemptProfileId;
                const logAssistantFailoverDecision = createFailoverDecisionLogger({
                  stage: "assistant",
                  runId: params.runId,
                  rawError: lastAssistant?.errorMessage?.trim(),
                  failoverReason: assistantFailoverReason,
                  profileFailureReason: assistantProfileFailureReason,
                  provider: activeErrorContext.provider,
                  model: activeErrorContext.model,
                  profileId: failedAssistantProfileId,
                  fallbackConfigured,
                  timedOut,
                  aborted,
                });
                if (imageDimensionError && lastProfileId) {
                  const details = [
                    imageDimensionError.messageIndex !== undefined
                      ? `message=${imageDimensionError.messageIndex}`
                      : null,
                    imageDimensionError.contentIndex !== undefined
                      ? `content=${imageDimensionError.contentIndex}`
                      : null,
                    imageDimensionError.maxDimensionPx !== undefined
                      ? `limit=${imageDimensionError.maxDimensionPx}px`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" ");
                  log.warn(`Profile ${lastProfileId} rejected image payload${details ? ` (${details})` : ""}.`);
                }

                if (assistantFailureVerdict?.rescued && !aborted) {
                  // #498: same account, fresh credential; no bench happened.
                  logAssistantFailoverDecision("refresh_rescue");
                  continue;
                }
                const shouldFailover = (!aborted && failoverFailure) || (timedOut && !timedOutDuringCompaction);
                const watchedRefusal =
                  (assistantFailureVerdict !== undefined || shouldFailover || lastAssistant?.stopReason === "error") &&
                  noteRefusal(assistantFailoverReason, lastAssistant?.errorMessage, assistantClean);
                const isCutConnectionFailure =
                  lastAssistant?.stopReason === "error" &&
                  (isTransientNetworkOrStreamDropMessage(lastAssistant.errorMessage ?? "") ||
                    (outboundTransportFailure !== undefined &&
                      isTransientNetworkOrStreamDropMessage(outboundTransportFailure.message)));
                if (
                  !aborted &&
                  !timedOut &&
                  !attempt.preContentRetriesExhausted &&
                  assistantFailureVerdict &&
                  !assistantFailureVerdict.rescued &&
                  assistantFailureVerdict.transientRetryable &&
                  attemptProfileId &&
                  !transientRetriedProfiles.has(attemptProfileId) &&
                  !isProfileUnavailableForModel(authStore, attemptProfileId, modelId) &&
                  (!assistantMessageHasOutputOrToolCall(lastAssistant) ||
                    (!assistantMessageHasVisibleOutputOrToolCall(lastAssistant) && isCutConnectionFailure))
                ) {
                  // 1 bounded in-place retry on transient 5xx / 408 / network drop preserves prompt cache before rotating accounts.
                  log.warn(
                    `evt=transient_same_account_retry stage=assistant runId=${params.runId} ` +
                      `provider=${activeErrorContext.provider}/${activeErrorContext.model} ` +
                      `reason=${assistantFailoverReason ?? "unknown"}`,
                  );
                  transientRetriedProfiles.add(attemptProfileId);
                  continue;
                }

                // Retryable path failures may still try another account in this turn,
                // but only the account-failure reporter decides whether that account
                // is benched or receives a deliberate usage cooldown.
                // A usage limit on this model alone, just recorded as its cooldown (a router's per-model 429): when
                // nothing else can serve this turn, it reads as the card does from the next turn on.
                const modelLimitTurnText =
                  shouldFailover &&
                  assistantFailureVerdict &&
                  !assistantFailureVerdict.rescued &&
                  assistantFailureVerdict.failoverReason === "rate_limit" &&
                  !assistantFailureVerdict.genuineRateLimit &&
                  assistantFailureVerdict.cooldownUntil !== undefined
                    ? modelUsageLimitTurnText({
                        provider: activeErrorContext.provider,
                        model: activeErrorContext.model,
                        resetAtMs: assistantFailureVerdict.cooldownUntil,
                      })
                    : undefined;

                if (shouldFailover) {
                  if (cloudCodeAssistFormatError && lastProfileId) {
                    log.warn(
                      `Profile ${lastProfileId} hit Cloud Code Assist format error. Tool calls will be sanitized on retry.`,
                    );
                  }

                  // As on the prompt side: the recommendation's refusal stays on the connection that gave it.
                  const leavesModelAtOnce = leavesRefusedModelAtOnce(assistantFailoverReason);
                  const rotated = !leavesModelAtOnce && (await advanceAuthProfile(assistantFailoverReason));
                  if (rotated) {
                    logAssistantFailoverDecision("rotate_profile");
                    if (!outboundTransportFailure) {
                      await maybeBackoffBeforeOverloadFailover(assistantFailoverReason);
                    }
                    continue;
                  }

                  const restUntil =
                    assistantFailureVerdict && !assistantFailureVerdict.rescued
                      ? assistantFailureVerdict.routerPausedUntil
                      : undefined;
                  const waitsForRest =
                    restUntil !== undefined &&
                    !modelsBehind &&
                    !routerRest.waited &&
                    !aborted &&
                    turnPersisted &&
                    attempt.assistantTexts.length === 0 &&
                    !assistantMessageHasOutputOrToolCall(lastAssistant) &&
                    routerRestWaitMs(restUntil, Date.now()) !== undefined &&
                    waitsOutRouterRest(params, turnOrigin);
                  if (waitsForRest) {
                    noteAgentRunRefusedBeforeWork(params.runId, null);
                  }
                  if (
                    !waitsForRest &&
                    (fallbackConfigured || (params.onModelRefusal && isModelRefusalReason(assistantFailoverReason)))
                  ) {
                    await maybeBackoffBeforeOverloadFailover(assistantFailoverReason);
                    // Prefer formatted error message (user-friendly) over raw errorMessage
                    const message =
                      (lastAssistant
                        ? formatAssistantErrorText(lastAssistant, {
                            cfg: params.config,
                            sessionKey: params.sessionKey ?? params.sessionId,
                            provider: activeErrorContext.provider,
                            model: activeErrorContext.model,
                          })
                        : undefined) ||
                      lastAssistant?.errorMessage?.trim() ||
                      (timedOut
                        ? "LLM request timed out."
                        : rateLimitFailure
                          ? "LLM request rate limited."
                          : billingFailure
                            ? formatBillingErrorMessage(activeErrorContext.provider, activeErrorContext.model)
                            : authFailure
                              ? "LLM request unauthorized."
                              : "LLM request failed.");
                    const status =
                      resolveFailoverStatus(assistantFailoverReason ?? "unknown") ??
                      (isTimeoutErrorMessage(message) ? 408 : undefined);
                    const assistantCooldownUntil =
                      assistantFailureVerdict && !assistantFailureVerdict.rescued
                        ? assistantFailureVerdict.cooldownUntil
                        : undefined;
                    const assistantRetryAfterMs =
                      assistantCooldownUntil !== undefined && assistantCooldownUntil > Date.now()
                        ? assistantCooldownUntil - Date.now()
                        : undefined;
                    logAssistantFailoverDecision("fallback_model", { status });
                    await recordHandedOverCost();
                    throw new FailoverError(message, {
                      reason: assistantFailoverReason ?? "unknown",
                      provider: activeErrorContext.provider,
                      model: activeErrorContext.model,
                      profileId: lastProfileId,
                      status,
                      ...(assistantRetryAfterMs !== undefined ? { retryAfterMs: assistantRetryAfterMs } : {}),
                    });
                  }
                  if (waitsForRest) {
                    routerRest.pending = { until: restUntil, provider, model: modelId };
                  }
                  if (routerRest.waited && assistantFailoverReason === "overloaded") {
                    routerRest.failure = routerRestFailure({
                      provider: activeErrorContext.provider,
                      model: activeErrorContext.model,
                      error: isSandboxedSession()
                        ? genericProviderAttemptError(activeErrorContext.provider)
                        : lastAssistant?.errorMessage?.trim() || "Overloaded",
                    });
                  }
                  // Also with a wait pending: one the router asks too long for never starts. A wait that does start
                  // says so itself (`provider_wait`), and that is what the queue goes by then.
                  const teammateUnanswered =
                    !aborted &&
                    turnPersisted &&
                    isInsideTeammateRun(params, turnOrigin) &&
                    (!watchedRefusal || waitsForRest);
                  if (assistantFailoverReason === "overloaded" && !routerRest.waited && teammateUnanswered) {
                    overloadedEnd = turnHadBegun ? "partway" : "at-once";
                  } else if (isCutConnectionFailure && teammateUnanswered) {
                    connectionCutEnd = true;
                  }
                  if (!aborted && !waitsForRest && !isIsolatedAuthProfileProbe) {
                    const refused = describeRefusedTurn({
                      cfg: params.config,
                      store: authStore,
                      ...(activePoolId ? { poolId: activePoolId } : {}),
                      provider,
                      model: modelId,
                      error: lastAssistant?.errorMessage?.trim() || "LLM request failed.",
                      ...(assistantFailoverReason ? { reason: assistantFailoverReason } : {}),
                      ...(attemptProfileId ? { profileId: attemptProfileId } : {}),
                      requiresImageInput: turnCarriesImageInput({ prompt: params.prompt, images: params.images }),
                      requiresTools: params.disableTools !== true,
                      context: turnContext,
                      sandboxed: isSandboxedSession(),
                      runId: params.runId,
                      ownMessage: isOperatorRun(params, turnOrigin),
                    });
                    refusedTurn = refused?.forOwnerOnly ? undefined : refused;
                    ownersRefusedTurn = refused?.forOwnerOnly ? refused : undefined;
                  }
                  logAssistantFailoverDecision("surface_error");
                }

                // A3: the account served. A Player One AI plan account's next refusal may check the plan again, and
                // its chat is told once per usage window when the plan runs low (no-op for any other account).
                if (!aborted && !promptError && lastAssistant && lastAssistant.stopReason !== "error") {
                  notePlayerOnePlanTurnServed({ profileId: attemptProfileId, sessionKey: params.sessionKey });
                }

                // The session's trigger crossed on the turn's last reply: a run
                // that only compacts is queued behind this one on the session's
                // lane, and this run returns its reply without waiting for it
                // (run/end-of-turn-compaction.ts). Not awaited: it waits for
                // the lane this run holds.
                const compactAfterTurn =
                  isEndOfTurnTrigger({
                    request: attempt.playerOneCompactionRequest,
                    paused: attempt.playerOneCompactionPaused === true,
                    sessionKey: params.sessionKey,
                  }) &&
                  !aborted &&
                  !promptError &&
                  lastAssistant?.stopReason !== "error";
                if (compactAfterTurn) {
                  // A compaction after the turn serves whatever was asked of it too.
                  unservedAskedCompaction = undefined;
                  await queueCompactionAfterTurn({
                    route: {
                      provider: lastAssistant?.provider ?? provider,
                      model: lastAssistant?.model ?? modelId,
                      ...(lastProfileId ? { authProfileId: lastProfileId } : {}),
                    },
                    ...(attempt.playerOneCompactionRequest ? { request: attempt.playerOneCompactionRequest } : {}),
                  });
                }

                if (
                  !compactAfterTurn &&
                  attempt.playerOneCompactionRequest &&
                  !aborted &&
                  !promptError &&
                  (attempt.playerOneCompactionPaused || lastAssistant?.stopReason !== "error")
                ) {
                  const request = attempt.playerOneCompactionRequest;
                  // The run compacts now: whatever was asked of this turn is served.
                  unservedAskedCompaction = undefined;
                  // Asked for by the agent or by the operator while the turn ran.
                  const askedFor = isAskedCompactionCause(request.cause);
                  // The output floor and an asked-for compaction compact now,
                  // below any threshold, as a manual /compact does. The
                  // session's trigger compacts to its threshold, mid-turn at the
                  // seam or, crossed on the last reply, as the turn ends.
                  const forcedCompaction = request.cause === "output_allowance_exhausted" || askedFor;
                  const localCompactionDiagId = createCompactionDiagId();
                  // The episode the attempt's compaction call opened, when it made
                  // one: this compaction is that call's, so the run's edges and the
                  // compactor under it write under the id the chat was told
                  // (run/compaction-call-signal.ts).
                  const localCompactionOperationId =
                    readCompactionCallSignalEpisodeId({ sessionKey: params.sessionKey, runId: params.runId }) ??
                    `${params.runId}:${localCompactionDiagId}`;
                  const localRuntimeContext = {
                    ...buildEmbeddedCompactionRuntimeContext({
                      sessionKey: params.sessionKey,
                      messageChannel: params.messageChannel,
                      messageProvider: params.messageProvider,
                      agentAccountId: params.agentAccountId,
                      currentChannelId: params.currentChannelId,
                      currentThreadTs: params.currentThreadTs,
                      currentMessageId: params.currentMessageId,
                      authProfileId: lastProfileId,
                      workspaceDir: resolvedWorkspace,
                      agentDir,
                      config: params.config,
                      skillsSnapshot: params.skillsSnapshot,
                      senderIsOwner: params.senderIsOwner,
                      ownerAuthoritySource: params.ownerAuthoritySource,
                      senderId: params.senderId,
                      provider,
                      modelId,
                      thinkLevel,
                      reasoningLevel: params.reasoningLevel,
                      bashElevated: params.bashElevated,
                      extraSystemPrompt: params.extraSystemPrompt,
                      ownerNumbers: params.ownerNumbers,
                      operatorPickedModel: params.operatorPickedModel,
                      onlyAccountId: params.onlyAccountId,
                      poolId: activePoolId,
                    }),
                    runId: params.runId,
                    diagId: localCompactionDiagId,
                    ...(params.keepSessionAccount ? { keepSessionAccount: true } : {}),
                    operationId: localCompactionOperationId,
                    trigger: "local_player_one",
                    mechanism: request.mechanism,
                    // Recorded on the episode's `requested` entry (compaction-status.ts):
                    // who asked, or why the runtime did.
                    ...(isAskedCompactionCause(request.cause)
                      ? {
                          requestSource: askedCompactionSource(request.cause),
                          ...(request.confirmedPins?.length ? { confirmedPins: request.confirmedPins } : {}),
                        }
                      : {
                          autoCause:
                            request.cause === "measured_threshold" ? ("trigger" as const) : ("overflow" as const),
                        }),
                    ...(request.measuredPromptTokens !== undefined
                      ? { currentTokenCount: request.measuredPromptTokens }
                      : {}),
                    triggerPolicy: request.boundaries.diagnostics,
                    // The attempt already made the summary from the turn's own request.
                    ...(attempt.compactionCacheCallCheckpoint
                      ? { cacheCallCheckpoint: attempt.compactionCacheCallCheckpoint }
                      : {}),
                  };
                  log.info(
                    `[compaction] mechanism=local_player_one provider=${provider}/${modelId} ` +
                      `cause=${request.cause} ` +
                      `contextWindow=${request.boundaries.contextWindowTokens} ` +
                      `warningBoundary=${request.boundaries.warningBoundaryTokens} ` +
                      `trigger=${request.boundaries.compactionTriggerTokens} ` +
                      `observedContext=${request.measuredPromptTokens ?? "provider_output_floor"}`,
                  );
                  const localEngineOwnsCompaction = contextEngine.info.ownsCompaction === true;
                  let durableLocalCompactionStarted = false;
                  // Named on the live push, so the listeners do not walk the
                  // session index to find the session from the file path.
                  const localBroadcastSessionKey = canonicalSessionKeyForBroadcast(params.sessionKey);
                  const localWriter = {
                    transcriptPath: params.sessionFile,
                    ...(localBroadcastSessionKey ? { sessionKey: localBroadcastSessionKey } : {}),
                  };
                  // One edge through the service: the durable entry (only when the
                  // engine owns the compaction; otherwise the direct path underneath
                  // writes it), then the live "we are compacting" signal.
                  //
                  // The signal is emitted for EVERY local compaction, not only when the
                  // engine owns it: the durable status entry reaches a browser in a
                  // transcript snapshot, which during a run generally arrives after
                  // the run has finished, so a compaction lasting minutes showed the
                  // operator a chat that simply sat there. Only the pi auto-compaction
                  // subscriber emitted this stream before, which is why the Player One path
                  // -- the one that actually runs here -- was invisible.
                  const writeDurableLocalCompactionStatus = (
                    state: "running" | "completed" | "cancelled" | "failed" | "skipped",
                  ) => {
                    const durable = localEngineOwnsCompaction && (state === "running" || durableLocalCompactionStarted);
                    const statusResult = recordCompactionEdge({
                      ...(durable ? { writer: localWriter } : {}),
                      sessionKey: params.sessionKey,
                      runId: params.runId,
                      signalRunId: params.runId,
                      operationId: localCompactionOperationId,
                      state,
                      trigger: "local_player_one",
                    });
                    if (!statusResult.ok) {
                      log.warn(
                        `local Arc compaction status entry not written: ${statusResult.error ?? "unknown error"}`,
                      );
                    }
                    return durable && statusResult.ok;
                  };
                  durableLocalCompactionStarted = writeDurableLocalCompactionStatus("running");
                  if (localEngineOwnsCompaction && hookRunner?.hasHooks("before_compaction")) {
                    try {
                      await hookRunner.runBeforeCompaction(
                        { messageCount: -1, sessionFile: params.sessionFile },
                        hookCtx,
                      );
                    } catch (hookError) {
                      log.warn(`before_compaction hook failed during local Arc compaction: ${String(hookError)}`);
                    }
                  }
                  let compactResult: Awaited<ReturnType<typeof contextEngine.compact>>;
                  try {
                    compactResult = await contextEngine.compact({
                      sessionId: params.sessionId,
                      sessionKey: params.sessionKey,
                      sessionFile: params.sessionFile,
                      tokenBudget: ctxInfo.tokens,
                      ...(request.measuredPromptTokens !== undefined
                        ? { currentTokenCount: request.measuredPromptTokens }
                        : {}),
                      force: forcedCompaction,
                      compactionTarget: forcedCompaction ? "budget" : "threshold",
                      runtimeContext: localRuntimeContext,
                    });
                    if (compactResult.ok && compactResult.compacted) {
                      autoCompactionCount += 1;
                      await runContextEngineMaintenance({
                        contextEngine,
                        sessionId: params.sessionId,
                        sessionKey: params.sessionKey,
                        sessionFile: params.sessionFile,
                        reason: "compaction",
                        runtimeContext: localRuntimeContext,
                      });
                    } else {
                      log.warn(
                        `[compaction] mechanism=local_player_one outcome=${compactResult.reason ?? "no_real_history"}`,
                      );
                    }
                  } catch (error) {
                    compactResult = { ok: false, compacted: false, reason: String(error) };
                    log.warn(
                      `[compaction] mechanism=local_player_one outcome=failed error=${describeUnknownError(error)}`,
                    );
                  }
                  writeDurableLocalCompactionStatus(
                    params.abortSignal?.aborted
                      ? "cancelled"
                      : compactResult.ok && compactResult.compacted
                        ? "completed"
                        : compactResult.ok
                          ? "skipped"
                          : "failed",
                  );
                  if (
                    localEngineOwnsCompaction &&
                    compactResult.ok &&
                    compactResult.compacted &&
                    hookRunner?.hasHooks("after_compaction")
                  ) {
                    try {
                      await hookRunner.runAfterCompaction(
                        {
                          messageCount: -1,
                          compactedCount: -1,
                          tokenCount: compactResult.result?.tokensAfter,
                          sessionFile: params.sessionFile,
                        },
                        hookCtx,
                      );
                    } catch (hookError) {
                      log.warn(`after_compaction hook failed during local Player One compaction: ${String(hookError)}`);
                    }
                  }
                  if (attempt.playerOneCompactionPaused) {
                    const heldFailure = heldAccountSummaryFailure({
                      onlyAccountId: params.onlyAccountId,
                      result: compactResult,
                      provider,
                      model: modelId,
                    });
                    if (heldFailure) {
                      throw heldFailure;
                    }
                    const pausedResolution = playerOneCompactionContinuationGate.resolvePausedCompaction({
                      ...compactResult,
                      cause: request.cause,
                      tokensBefore: compactResult.result?.tokensBefore,
                      tokensAfter: compactResult.result?.tokensAfter,
                      ...(compactResult.result?.nonReductive ? { nonReductive: true } : {}),
                      triggerTokens: request.boundaries.compactionTriggerTokens, // secret-scan-ok -- token count
                    });
                    if (pausedResolution.action === "resume_after_compaction") {
                      // The persisted assistant/tool batch remains the active turn.
                      // Reload it and continue before the provider subcall we paused.
                      continue;
                    }
                    if (pausedResolution.action === "impossible_fit") {
                      return buildCompactionImpossibleFitRunResult({
                        reason: pausedResolution.reason,
                        startedAtMs: started,
                        sessionId: sessionIdUsed,
                        provider,
                        model: model.id,
                        modelLabel: model.name,
                        contextWindowTokens: effectiveModel.contextWindow,
                        usageAccumulator,
                        lastRunPromptUsage,
                        lastCallUsage: lastRunCallUsage,
                        lastAssistant,
                        lastTurnTotal,
                        systemPromptReport: attempt.systemPromptReport,
                      });
                    }
                    throw new Error(
                      `Arc compaction could not resume the paused tool loop: ${pausedResolution.reason ?? "unknown"}`,
                    );
                  }
                }

                const usage = toNormalizedUsage(usageAccumulator);
                if (usage && lastTurnTotal && lastTurnTotal > 0) {
                  usage.total = lastTurnTotal;
                }
                // Extract the last individual API call's usage for context-window
                // utilization display. The accumulated `usage` sums input tokens
                // across all calls (tool-use loops, compaction retries), which
                // overstates the actual context size. `lastCallUsage` reflects only
                // the final real call, giving an accurate snapshot of current context.
                const lastCallUsage =
                  lastRunCallUsage ?? (hasNonzeroUsage(lastAssistantUsage) ? lastAssistantUsage : undefined);
                const promptTokens = derivePromptTokens(lastRunPromptUsage);
                const agentMeta: EmbeddedPiAgentMeta = {
                  sessionId: sessionIdUsed,
                  provider: lastAssistant?.provider ?? provider,
                  model: lastAssistant?.model ?? model.id,
                  usage,
                  lastCallUsage: lastCallUsage ?? undefined,
                  promptTokens,
                  compactionCount: autoCompactionCount > 0 ? autoCompactionCount : undefined,
                  ...(accountServesOnPlan(effectiveModel.provider, apiKeyInfo, { store: authStore }, effectiveModel.id)
                    ? { accountPlan: true as const }
                    : {}),
                };
                // The turn's shape and its last measured request on the
                // session's row, so a compaction after a restart repeats it and
                // idle can be timed from it (run/session-last-turn-store.ts).
                const limitMovedFrom = params.keepSessionAccount
                  ? undefined
                  : placedAccountMovedAtLimit({
                      store: authStore,
                      startedOn: rowAccount ?? preferredProfileId,
                      startedOnSource: preferredSource,
                      servedOn: lastProfileId,
                      limitedThisRun: limitedProfiles,
                      unavailableThisRun: unavailableProfiles,
                      provider,
                      modelId,
                    });
                const endMovedFrom =
                  limitMovedFrom ??
                  (mayStay
                    ? placedAccountFellOver({
                        store: authStore,
                        startedOn: rowAccount,
                        startedOnSource: "auto",
                        servedOn: lastProfileId,
                      })
                    : undefined);
                await persistSessionLastTurn({
                  run: params,
                  sessionIdUsed,
                  reply: lastAssistant,
                  authProfileId: lastProfileId,
                  // The placed account, when another one answered in its place, for whatever reason:
                  // the session keeps the account it moved to.
                  // A move already written when the run left it (above) is not written twice.
                  accountMovedFrom: endMovedFrom,
                  ...(leftRoute(endMovedFrom).fromRoute ? { accountMovedFromRoute: true } : {}),
                  ...(endMovedFrom && lastProfileId
                    ? {
                        accountMoveFacts: accountMoveFacts({
                          store: authStore,
                          from: endMovedFrom,
                          to: lastProfileId,
                          modelId,
                        }),
                      }
                    : {}),
                  ...(endMovedFrom &&
                  (!limitMovedFrom || unavailableProfiles.has(endMovedFrom) || !authStore.profiles?.[endMovedFrom])
                    ? { accountMoveCause: "unavailable" as const }
                    : {}),
                });

                const sandboxedProviderFailureText =
                  isSandboxedSession() && attempt.lastAssistant?.stopReason === "error"
                    ? isLikelyContextOverflowError(attempt.lastAssistant.errorMessage)
                      ? CONTEXT_OVERFLOW_NOTICE
                      : (attempt.lastAssistant.errorMessage &&
                            isAbortStopMessage(attempt.lastAssistant.errorMessage)) ||
                          (aborted && !attempt.lastAssistant.errorMessage?.trim())
                        ? undefined
                        : genericProviderAttemptError(activeErrorContext.provider)
                    : undefined;
                const payloads = params.suppressAssistantDisplay
                  ? []
                  : buildEmbeddedRunPayloads({
                      earlierTexts: textsBeforeSwitch(params.runId),
                      lastAssistantIsEarlier: lastSpokeBeforeSwitch(params.runId, attempt),
                      assistantTexts: attempt.assistantTexts,
                      toolMetas: attempt.toolMetas,
                      lastAssistant: attempt.lastAssistant,
                      lastToolError: attempt.lastToolError,
                      config: params.config,
                      sessionKey: params.sessionKey ?? params.sessionId,
                      provider: activeErrorContext.provider,
                      model: activeErrorContext.model,
                      verboseLevel: params.verboseLevel,
                      reasoningLevel: params.reasoningLevel,
                      toolResultFormat: resolvedToolResultFormat,
                      suppressToolErrorWarnings: params.suppressToolErrorWarnings,
                      inlineToolResultsAllowed: false,
                      didSendViaMessagingTool: attempt.didSendViaMessagingTool,
                      didSendDeterministicApprovalPrompt: attempt.didSendDeterministicApprovalPrompt,
                      // A second refusal after a wait says so in its own words.
                      ...(routerRest.failure
                        ? { failureText: routerRest.failure.text }
                        : refusedTurn?.text
                          ? { failureText: refusedTurn.text }
                          : modelLimitTurnText
                            ? { failureText: modelLimitTurnText }
                            : sandboxedProviderFailureText
                              ? { failureText: sandboxedProviderFailureText }
                              : {}),
                    });
                const malformedToolCall = detectMalformedToolCall(attempt.lastAssistant);

                // Timeout aborts can leave the run without any assistant payloads.
                // Emit an explicit timeout error instead of silently completing, so
                // callers do not lose the turn as an orphaned user message.
                if (
                  !params.suppressAssistantDisplay &&
                  timedOut &&
                  !timedOutDuringCompaction &&
                  payloads.length === 0
                ) {
                  return {
                    payloads: [
                      {
                        text:
                          "Request timed out before a response was generated. " +
                          "Please try again, or increase `agents.defaults.timeoutSeconds` in your config.",
                        isError: true,
                      },
                    ],
                    meta: {
                      durationMs: Date.now() - started,
                      agentMeta,
                      aborted,
                      stopReason: "timeout",
                      abortReason: abortReason ?? "request_timeout",
                      systemPromptReport: attempt.systemPromptReport,
                    },
                    didSendViaMessagingTool: attempt.didSendViaMessagingTool,
                    didSendDeterministicApprovalPrompt: attempt.didSendDeterministicApprovalPrompt,
                    messagingToolSentTexts: attempt.messagingToolSentTexts,
                    messagingToolSentMediaUrls: attempt.messagingToolSentMediaUrls,
                    messagingToolSentTargets: attempt.messagingToolSentTargets,
                    successfulCronAdds: attempt.successfulCronAdds,
                  };
                }

                log.debug(
                  `embedded run done: runId=${params.runId} sessionId=${params.sessionId} durationMs=${Date.now() - started} aborted=${aborted}`,
                );
                // A terminal assistant error can resolve here when no sibling or model
                // fallback is available. Only successful attempts may set lastGood or
                // clear the profile's recorded failure state via markAuthProfileUsed.
                // What the account is known to offer, for a harness's start on a newly recommended model: a reply that
                // came back, not a turn stopped or refused on the way.
                if (
                  lastProfileId &&
                  !aborted &&
                  !promptError &&
                  lastAssistant &&
                  lastAssistant.stopReason !== "error"
                ) {
                  noteModelServedByAccount({ provider, modelId, profileId: lastProfileId });
                }
                if (lastProfileId && lastAssistant?.stopReason !== "error") {
                  await markAuthProfileUsed({
                    store: authStore,
                    profileId: lastProfileId,
                    provider,
                    agentDir: params.agentDir,
                  });
                }
                if (
                  lastProfileId &&
                  lastProfileId === trialModelCooldownProbeProfileId &&
                  !aborted &&
                  !promptError &&
                  lastAssistant &&
                  lastAssistant.stopReason !== "error" &&
                  isProfileModelInCooldown(authStore, lastProfileId, modelId)
                ) {
                  await clearProfileModelCooldown({
                    store: authStore,
                    profileId: lastProfileId,
                    modelId,
                    agentDir: params.agentDir,
                  });
                }
                // Out of output again after the continuation, or with no lower
                // effort to continue at: the run fails with it named, so the
                // chat shows it and a teammate's manager is woken (#87).
                if (!aborted && isOutputSpentOnThinking(lastAssistant)) {
                  const ranAt = clampEffortLevel(
                    thinkLevel,
                    resolveEffectiveEffortSpecOrDerived({
                      provider,
                      modelId,
                      reasoning: model.reasoning,
                      cfg: params.config,
                    }),
                  );
                  const message = describeOutputSpentOnThinking({
                    efforts: thinkingSpentAt ? [thinkingSpentAt, ranAt] : [ranAt],
                    outputTokens: lastAssistantUsage?.output, // secret-scan-ok -- token count
                  });
                  log.warn(
                    `evt=output-spent-on-thinking-failed runId=${params.runId} model=${provider}/${modelId} ` +
                      `effort=${ranAt} continued=${thinkingSpentAt !== undefined}`,
                  );
                  return {
                    payloads: params.suppressAssistantDisplay
                      ? undefined
                      : [...payloads, { text: message, isError: true }],
                    meta: {
                      durationMs: Date.now() - started,
                      agentMeta,
                      aborted,
                      systemPromptReport: attempt.systemPromptReport,
                      stopReason: passthroughStopReason(lastAssistant?.stopReason),
                      error: { kind: OUTPUT_SPENT_ON_THINKING, message },
                    },
                    didSendViaMessagingTool: attempt.didSendViaMessagingTool,
                    didSendDeterministicApprovalPrompt: attempt.didSendDeterministicApprovalPrompt,
                    messagingToolSentTexts: attempt.messagingToolSentTexts,
                    messagingToolSentMediaUrls: attempt.messagingToolSentMediaUrls,
                    messagingToolSentTargets: attempt.messagingToolSentTargets,
                    successfulCronAdds: attempt.successfulCronAdds,
                  };
                }
                return {
                  payloads: payloads.length ? payloads : undefined,
                  meta: {
                    durationMs: Date.now() - started,
                    agentMeta,
                    aborted,
                    abortReason: aborted
                      ? (abortReason ?? (timedOut && !timedOutDuringCompaction ? "request_timeout" : undefined))
                      : undefined,
                    systemPromptReport: attempt.systemPromptReport,
                    // Handle client tool calls (OpenResponses hosted tools)
                    // Propagate the LLM stop reason so callers (lifecycle events,
                    // ACP bridge) can distinguish end_turn from max_tokens.
                    stopReason:
                      timedOut && !timedOutDuringCompaction
                        ? "timeout"
                        : attempt.clientToolCall
                          ? "tool_calls"
                          : attempt.yieldDetected
                            ? "end_turn"
                            : passthroughStopReason(lastAssistant?.stopReason),
                    pendingToolCalls: attempt.clientToolCall
                      ? [
                          {
                            id: randomBytes(5).toString("hex").slice(0, 9),
                            name: attempt.clientToolCall.name,
                            arguments: JSON.stringify(attempt.clientToolCall.params),
                          },
                        ]
                      : undefined,
                    ...(malformedToolCall ? { malformedToolCall } : {}),
                    ...(!isSandboxedSession() && attempt.virtualAccountFailureTrace
                      ? { virtualAccountFailureTrace: attempt.virtualAccountFailureTrace }
                      : {}),
                  },
                  didSendViaMessagingTool: attempt.didSendViaMessagingTool,
                  didSendDeterministicApprovalPrompt: attempt.didSendDeterministicApprovalPrompt,
                  messagingToolSentTexts: attempt.messagingToolSentTexts,
                  messagingToolSentMediaUrls: attempt.messagingToolSentMediaUrls,
                  messagingToolSentTargets: attempt.messagingToolSentTargets,
                  successfulCronAdds: attempt.successfulCronAdds,
                };
              }
            } finally {
              // Whatever ended the run, no compaction signal is left showing.
              closeCompactionCallSignalIfOpen({
                sessionKey: params.sessionKey,
                runId: params.runId,
                aborted: params.abortSignal?.aborted === true,
              });
              // The turn ended or aborted before serving a compaction someone
              // asked of it: it runs straight after, as theirs.
              if (unservedAskedCompaction && !params.compactOnly) {
                const askedBy = askedCompactionSource(unservedAskedCompaction.cause);
                const confirmedPins = unservedAskedCompaction.confirmedPins;
                unservedAskedCompaction = undefined;
                try {
                  await queueCompactionAfterTurn({
                    route: { provider, model: modelId, ...(lastProfileId ? { authProfileId: lastProfileId } : {}) },
                    askedBy,
                    ...(confirmedPins?.length ? { confirmedPins } : {}),
                  });
                } catch (error) {
                  log.warn(
                    `evt=compaction_asked_after_turn_failed runId=${params.runId} ` +
                      `error=${error instanceof Error ? error.name : typeof error}`,
                  );
                }
              }
              unsubscribeCredentialUpdates();
              stopRuntimeAuthRefreshTimer();
              await contextEngine.dispose?.();
            }
          },
          // On the first pass a caller-supplied withdrawSignal can take a waiting turn out of its slot before it starts;
          // on a second pass after router rest, abortSignal stops it early.
          () => (routerRest.waited ? params.abortSignal : params.withdrawSignal),
        ),
        // The global lane is where a turn waits behind other sessions' runs:
        // `main` is a few wide and FIFO (protocol test 3: 82 s behind four).
        {
          onQueued: queuedIn(globalLane),
          source: laneSource,
          ...(params.withdrawSignal ? { signal: params.withdrawSignal } : {}),
        },
      );
      if (ownersRefusedTurn) {
        noteOwnersCard(queuedResult.meta, ownersRefusedTurn.card);
      }
      if (!terminalLifecycleObserved) {
        const terminalError = resolveResolvedRunTerminalError(queuedResult, lastAttemptError);
        if (terminalError) {
          const sandboxedSession = isSandboxedSession();
          const terminalFailureCard = routerRest.failure
            ? {
                ...routerRest.failure.card,
                ...(refusedTurn ? { noAnswer: refusedTurn.card.noAnswer } : {}),
              }
            : refusedTurn?.card;
          const isLocalNonProviderMetaError =
            queuedResult.meta.error !== undefined &&
            (isCompactionImpossibleFitReason(queuedResult.meta.error.kind) ||
              queuedResult.meta.error.kind === "context_overflow" ||
              queuedResult.meta.error.kind === "compaction_failure" ||
              queuedResult.meta.error.kind === "role_ordering" ||
              queuedResult.meta.error.kind === "image_size" ||
              queuedResult.meta.error.kind === OUTPUT_SPENT_ON_THINKING);
          const shownTerminalError =
            sandboxedSession && !isLocalNonProviderMetaError
              ? (routerRest.failure?.text ??
                genericProviderAttemptError(
                  terminalFailureCard?.attempts[0]?.provider ??
                    terminalFailureCard?.provider ??
                    queuedResult.meta.agentMeta?.provider ??
                    params.provider,
                ))
              : terminalError;
          // `agent_end` belongs to an individual embedded attempt. This is the first
          // boundary that knows OAuth/account/thinking/overflow retries are exhausted
          // for the model. Throws stay non-terminal because the outer model-fallback
          // or caller recovery loop may still continue under the same runId.
          emitResolvedRunTerminalError(
            params,
            shownTerminalError,
            trackedOnAgentEvent,
            queuedResult.meta,
            terminalFailureCard,
            overloadedEnd,
            connectionCutEnd,
          );
        } else if (
          queuedResult.meta.stopReason === "timeout" &&
          !(params.deferAttemptTimeoutLifecycle === true && queuedResult.meta.abortReason === "candidate_timeout")
        ) {
          emitResolvedRunTimeoutEnd(params, queuedResult, trackedOnAgentEvent);
        }
      }
      return queuedResult;
    },
    {
      // #481 plumbing. NO UI CONSUMER EXISTS, by operator decision on 2026-08-20
      // (round LOG + issue #481): the webchat queued-row and take-back controls
      // were built, found unreachable by hand -- a message typed mid-turn takes
      // the STEER path and joins the running turn rather than queueing here --
      // and removed. The caller's onQueued is threaded end to end and unset by
      // every caller; wiring a consumer means supplying it, not re-plumbing.
      // The runner's own record (queued-runs.ts) is the one reader: the session
      // tree and agent.wait say a waiting turn is queued, and behind what.
      onQueued: (info) => {
        queuedIn(sessionLane)(info);
        params.onQueued?.(info);
      },
      // Withdrawal is DISARMED on purpose. Passing params.abortSignal here would
      // arm it for EVERY run type -- cron, subagents, teammates, chat -- and
      // change what an abort does while a turn waits: today it starts and aborts
      // early, armed it would reject with CommandLaneWithdrawnError instead. Chat
      // handles that error; the other callers were never audited for it, and the
      // bar set for keeping this plumbing was that it cannot break normal flow.
      // A future consumer arms it for ITS OWN runs by setting withdrawSignal, and
      // must handle CommandLaneWithdrawnError on that path. Cron does, for a
      // scheduled run whose job timed out or was stopped while it waited
      // (cron/isolated-agent/run.ts).
      signal: params.withdrawSignal,
      source: laneSource,
      operator,
      // Between two attempts of this turn (a model switch, a fallback) no waiting message runs.
      claimsLane: true,
    },
  ).finally(() => {
    clearRunQueued(params.runId);
    noteIdleTurnEnded(params);
    releaseInboundReadGrant?.();
    releaseTurnOrigin?.();
    releaseOperatorText();
    releaseOperatorTypedText();
  });
  // A run that throws keeps the record: the turn may go on from it on another model.
  forgetSaidBeforeSwitch(params.runId);
  return result;
}
