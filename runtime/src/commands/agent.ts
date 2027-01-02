import { withHarnessTurnOrigin } from "../acp/control-plane/harness-turn-origin.js";
import { getAcpSessionManager } from "../acp/control-plane/manager.js";
import { harnessResumeOf, harnessResumeStillDue, type HarnessResumeOf } from "../acp/harness-heartbeat.js";
import { buildHarnessInputText } from "../acp/harness-input-text.js";
import { readHarnessLockNote } from "../acp/harness-lock-note.js";
import {
  buildHarnessSystemNoticeMarker,
  buildHarnessSystemNoticeText,
  cliSystemEntryRefusal,
  harnessSystemEntryRefusal,
} from "../acp/harness-system-notice.js";
import { isArcMcpMissingMessage } from "../acp/runtime/arc-mcp-missing.js";
import { AcpRuntimeError, toAcpRuntimeError } from "../acp/runtime/errors.js";
import { RESUME_HELD_LEAD } from "../acp/runtime/resume-held.js";
import { resolveAcpSessionCwd } from "../acp/runtime/session-identifiers.js";
import { resolveRuntimeResumeSessionId, resolveSessionIdentityFromMeta } from "../acp/runtime/session-identity.js";
import { RESTART_BEFORE_SESSION_LEAD } from "../agents/acp-spawn-parent-stream.js";
import {
  harnessAgentUseRefusal,
  harnessTurnOutsideRefusal,
  isPersonsOwnChatTurn,
  resolveAcpAgentPolicyError,
  resolveAcpDispatchPolicyError,
  scheduledHarnessTurnRefusal,
} from "../agents/harness-permissions/index.js";
import { isAgentJailed } from "../agents/policy/local-resource-principal.js";
import { sessionSandboxedOrUnknown } from "../agents/sandbox/runtime-status.js";
import { chatIsHosted, withSessionPassOnMark } from "../agents/tools/policy/inside-session.js";
// THIS is the live agent-run handler, and now the only one. The runtime
// `agent` RPC (gateway/server-methods/agent.ts -> agentCommandFromIngress),
// the CLI (cli/program/register.agent.ts), HTTP ingress (openai-http /
// openresponses-http) and the plugin SDK (plugin-sdk/agent-command.runtime.ts)
// all run through here. Post-run behaviour for the UI / homepage chat (model
// fallback promotion, dev toggles, etc.) belongs HERE.
// The orphaned near-duplicate that used to sit at src/agents/agent-command.ts
// is gone; its history is under that path if you need it.
// See engram: 2026-06-01-two-agent-command-implementations.
import { readTurnUseContextOfRun, runAnswersOwnersMessage, withTurnPool } from "../agents/turn-use-context-of-run.js";
import { runInTurnUseScope } from "../agents/turn-use-scope.js";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import { channelCanAnswerAsOperator } from "../channels/operator/inbound-authority.js";
import { clearOperatorAnswerRunGate } from "../channels/operator/operator-answer-run-gate.js";
import { sessionIndexGetSessionKeyBySessionId } from "../chat-catalog/session-index.js";
import { withEngramRunAdmission } from "../engram/admission.js";
import {
  assertEngramEmbeddedRuntime,
  isEngramAgentId,
  resolveSystemEntryToolDisable,
} from "../engram/runtime-policy.js";
import { routingProjectIdForSession } from "../engram/sleep-routing-project.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import {
  CANCELLED_TURN_MESSAGE,
  CommandLaneWithdrawnError,
  GatewayDrainingError,
  isCommandLaneCancelled,
  isGatewayDraining,
  isGatewayDrainingError,
} from "../process/command-queue.js";
import { getSessionProjectId } from "../projects/store.js";
import { tellOperatorChatIsDamaged } from "../sessions/damaged-chat-notice.js";
import { damagedChatMessage, readDamagedChat } from "../sessions/damaged-chat.js";
import { turnUseContext } from "../sessions/turn-use-context.js";
import {
  applyOnboardingKickoffRouting,
  isOnboardingKickoffSystemEntry,
  resolveOnboardingKickoffThinkingOnce,
} from "./agent-onboarding-kickoff.js";

const log = createSubsystemLogger("commands/agent");
const autoLog = createTaggedLogger(log, "auto-model");

/** The entry a restart, or the heartbeat, resumes a cut-off harness turn with (`gateway/harness-resume-input.ts`). */
const GATEWAY_RESTART_ENTRY = "gateway-restart";

// G1 patch: prepare-phase timing — the dark span BEFORE the embedded-run
// turn-timing window (turn-timing.ts only measures lane-wait onward). Gated by
// the same PLAYER_ONE_TURN_TIMING flag. Attributes the per-turn whole-store reads
// (resolveSession) and read-modify-writes (persistSessionEntry) that scale with
// session count and dominate first-turn latency on big tenants.
function ttTag(key: string | undefined): string {
  const s = key ?? "";
  return s.length > 28 ? `…${s.slice(-28)}` : s;
}

import { isOperatorStopAbortReason, readAbortReason } from "../agents/abort-reason.js";
import {
  listAgentIds,
  resolveAgentDir,
  resolveSessionAgentId,
  resolveAgentSkillsFilter,
  resolveAgentWorkspaceDir,
} from "../agents/agent-scope.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles.js";
import { storedPinOrderUse } from "../agents/auth-profiles/account-use-refusal.js";
import { withoutAgentNamedAccount } from "../agents/auth-profiles/drop-agent-named-account.js";
import {
  isCredentialExtensionNotConfirmedInstalled,
  pinnedAccountExtensionNotConfirmedInstalled,
  pinnedAccountMissingExtension,
} from "../agents/auth-profiles/extension-ready.js";
import { pickOnlyLacksModel, placeForUnservingPick } from "../agents/auth-profiles/leave-out-unserving-pick.js";
import { resolveAuthProfileOrder } from "../agents/auth-profiles/order.js";
import {
  parsePinnedModelOverride,
  resolvePinnedTurnAllowedProfiles,
  resolveStoredSessionPinProfileId,
} from "../agents/auth-profiles/payer-affinity.js";
import { pickedAccountExtensionFailure } from "../agents/auth-profiles/picked-account-extension-failure.js";
import { pickedAccountOffAlone } from "../agents/auth-profiles/picked-account-hold.js";
import { settleSessionAccountForTurn } from "../agents/auth-profiles/place-moving-session.js";
import { sessionAccountSource } from "../agents/auth-profiles/place-session-account.js";
import { resolveProviderScopedAuthProfile } from "../agents/auth-profiles/provider-scope.js";
import { returnToPlanAccount } from "../agents/auth-profiles/return-to-plan.js";
import { clearSessionAuthProfileOverride, isOverrideInActivePool } from "../agents/auth-profiles/session-override.js";
import { askAutoBeforeTurn } from "../agents/auto-model/ask.js";
import { autoMayAsk } from "../agents/auto-model/due.js";
import { resolveBootstrapWarningSignaturesSeen } from "../agents/bootstrap-budget.js";
import { clearStoppedCliTurn } from "../agents/cli-active-runs.js";
import { cliRunWasRefused } from "../agents/cli-owner-runs.js";
import { type CliRunTurn, cliRunMayStartForTurn, OUTSIDE_TURN_NO_ANSWER_MESSAGE } from "../agents/cli-owner-turn.js";
import { cliSessionIsMarked, getCliSessionId, setCliSessionId } from "../agents/cli-session.js";
import { readPendingStoppedCliTurn, runCliTurnWithLifecycle } from "../agents/cli-turn-lifecycle.js";
import { resolveContextTokensForModel } from "../agents/context.js";
import { buildAgentRequestTimeContext, buildAgentTurnPromptWithTimeContext } from "../agents/current-time.js";
import {
  resolveAgentElevatedDefault,
  resolveOwnerExecElevation,
  resolveSessionOwnerIdentity,
} from "../agents/exec-elevation-owner.js";
import { FailoverError } from "../agents/failover-error.js";
import { chatFastModeOfTurn, fastModeOfAttempt } from "../agents/fast-mode.js";
import { fixtureProviderPassesPoolFence } from "../agents/fixture-pool-fence.js";
import { harnessTurnModel } from "../agents/harness-chat-model/chat-models.js";
import { prependAgentInternalEventContext } from "../agents/internal-events.js";
import { keylessPickRunsInDefaultPool } from "../agents/keyless-pool-pick.js";
import { resolveAgentLaneDefaultTimeoutSeconds, resolveEmbeddedAgentRunTimeoutMs } from "../agents/lanes.js";
import { pinnedChoiceNeedsSignIn } from "../agents/model-auth.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import {
  createModelFallbackCompactionController,
  withFallbackCompactions,
  estimateModelFallbackPendingInputTokens,
  resolveModelFallbackInitialInputTokens,
} from "../agents/model-fallback-compaction.js";
import {
  formatTerminalModelFailureForUser,
  isModelFallbackFailureError,
  resolveCooldownWaitResetAt,
  serializeTerminalModelFailure,
} from "../agents/model-fallback-failure.js";
import {
  combineModelFallbackAbortSignals,
  maybeForceDevRateLimit,
  resolveSessionActiveModelCandidate,
  runWithModelFallback,
  shouldPromoteFallback,
  type ModelFallbackTransition,
  type ModelFallbackRunOptions,
} from "../agents/model-fallback.js";
import { BackgroundUseRefusedError } from "../agents/model-picks.js";
import { ModelRefusedError } from "../agents/model-refused-error.js";
import {
  buildAllowedModelSet,
  formatModelIgnoredRefusal,
  formatProviderSwitchedOffRefusal,
  readOperatorDisabledProviderIds,
  readOperatorIgnoredModelKeys,
  resolveRunPrimaryRefusal,
  isCliProvider,
  modelKey,
  modelRefFor,
  normalizeModelRef,
  normalizeProviderId,
  parseModelRef,
  resolveConfiguredModelRef,
  resolveModelRefFromString,
} from "../agents/model-selection.js";
import { poolRefusalCard, refusalCard, withRefusalCard } from "../agents/no-answer/refusal-card.js";
import {
  noModelToRunOnFailure,
  poolWithoutChatAccountReason,
  unlistedPickFailure,
} from "../agents/no-model-failure.js";
import { didAgentRunAnswerSuccessfully } from "../agents/pi-embedded-helpers.js";
import { compactEmbeddedPiSession } from "../agents/pi-embedded-runner/compact.js";
import { turnCarriesImageInput } from "../agents/pi-embedded-runner/run/images.js";
import { readChatAccountAt } from "../agents/pi-embedded-runner/run/keep-account.js";
import { sessionCacheColdAt } from "../agents/pi-embedded-runner/run/session-cache-cold.js";
import { isEmbeddedPiRunActive } from "../agents/pi-embedded-runner/runs.js";
import { turnTimingEnabled } from "../agents/pi-embedded-runner/turn-timing.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { isOpenChannelDm, operatorTimeZoneForTurn } from "../agents/prompt/operator-section.js";
import { chatProviderOffFailure, switchedOffProviderOf } from "../agents/provider-off.js";
import { switchedOffRouterOf } from "../agents/providers/switched-off.js";
import { sessionRowAccountInput } from "../agents/routing/chat-context.js";
import { isOperatorModelPin } from "../agents/routing/chosen-by.js";
import { logModelRouteDecision } from "../agents/routing/decision-log.js";
import { formatRouteDropReason, routeDropCause } from "../agents/routing/drop-reason.js";
import { resolveLiveSessionPoolId, sameActivePoolId } from "../agents/routing/live-session-pool.js";
import { isRoutingStoreAvailable, ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../agents/routing/pool-fence-seen.js";
import { DEFAULT_ACCOUNT_POOL_NAME, isPoolListFenced } from "../agents/routing/pools-store.js";
import { deriveRoutingContextFromSessionKey } from "../agents/routing/providers.js";
import {
  formatRemovedPinnedAccountRefusal,
  isNamedAccountPinSource,
  isPendingRouterDropIfSingleStore,
  isProfileIdForProvider,
  namedUserAccountPinOf,
  pendingRouterDropSessionPin,
  REMOVED_ACCOUNT_ERROR_CODE,
  removedDirectAccountRecordIfSingleStore,
  removedDirectSessionPin,
} from "../agents/routing/removed-account-refusal.js";
import { reportTurnPoolRow } from "../agents/routing/report-turn-pool-row.js";
import { routeAccounts } from "../agents/routing/route-accounts.js";
import {
  poolRefusalMessageForAudience,
  recommendationNotOffered,
  autoModelAfterRefusal,
  recommendedModelAfterRefusal,
  resolveRoute,
  resolveRouteFallbacksForTurn,
  fallbacksOfAutoPin,
  withRoutePrimaryAhead,
} from "../agents/routing/router.js";
import {
  payingPoolIdOf,
  resolvedPoolOfRoute,
  sessionRowRoutingPoolInput,
} from "../agents/routing/session-pool-rule.js";
import { isAuthorizedSessionAgent } from "../agents/session-agent-authority.js";
import { buildWorkspaceSkillSnapshot } from "../agents/skills.js";
import { getSkillsSnapshotVersion } from "../agents/skills/refresh.js";
import { isSkillsSnapshotStale, resolveAgentSkillsSnapshotForRun } from "../agents/skills/session-snapshot-policy.js";
import { normalizeSpawnedRunMetadata } from "../agents/spawned-context.js";
import { resolveAgentTimeoutMs } from "../agents/timeout.js";
import { readTurnOrigin } from "../agents/turn-origin.js";
import { ensureAgentWorkspace } from "../agents/workspace.js";
import { shouldHideAccount } from "../auto-reply/account-visibility.js";
import {
  buildFallbackAttemptSummaries,
  buildFallbackReasonSummary,
  notOfferedAttempt,
  notOfferedNotice,
} from "../auto-reply/fallback-state.js";
import { extractModelDirective } from "../auto-reply/model.js";
import { ownerAllowFromConfigured } from "../auto-reply/owner-allow-from.js";
import {
  runMemoryReminderIfNeeded,
  shouldTrackMemoryReminderReplies,
} from "../auto-reply/reply/agent-runner-memory.js";
import { maybeHandleHarnessModelDirective } from "../auto-reply/reply/directive-handling.harness-model.js";
import { refusedPinAnswer } from "../auto-reply/reply/directive-handling.refused-pick.js";
import { extractThinkDirective } from "../auto-reply/reply/directives.js";
import { normalizeReplyPayload } from "../auto-reply/reply/normalize-reply.js";
import { isOperatorsOwnMessage } from "../auto-reply/reply/operators-own-message.js";
import { drainSystemEventsEntry } from "../auto-reply/reply/session-system-events.js";
import {
  formatThinkingLevels,
  normalizeThinkLevel,
  normalizeVerboseLevel,
  type ThinkLevel,
  type VerboseLevel,
} from "../auto-reply/thinking.js";
import {
  explainDisplacement,
  formatDisplacementDetail,
  routeDroppedTraceSteps as buildRouteDroppedTraceSteps,
  shouldAnnounceDisplacement,
  type TraceStep,
} from "../canon/displacement.js";
import { curatedSuccessor } from "../catalog/curated-models.js";
import { resolveModelPickRefusal } from "../sessions/model-pick-refusal.js";
import {
  noteRouterOffMove,
  settleAutoWayRound,
  toldWayRound,
  wasToldWayRound,
  wayRoundTold,
} from "../sessions/provider-off-notice.js";

/** Compile drops as explainer trace rows, in chain order (the walk's first leg). */
function routeDroppedTraceSteps(
  dropped: ReadonlyArray<{ ref: string; reason: TraceStep["reason"]; needsOk?: true }> | undefined,
): TraceStep[] {
  return buildRouteDroppedTraceSteps(dropped, (ref) => {
    const parsed = parseModelRef(ref);
    return parsed ? modelKey(parsed.provider, parsed.model) : ref;
  });
}
import { checksInOrder, storedTurnEndsUnsent } from "../agents/command/stored-turn.js";
import { turnMayHaveActed } from "../agents/no-answer/turn-acted.js";
import { createHarnessPromptMark, isMessageHeldForNextProcess } from "../agents/session-input/drain-hold.js";
import { isTurnGivenBack, TurnGivenBackError } from "../agents/session-input/given-back-turn.js";
import { OUTAGE_FAILOVER_REASONS, reclaimRefused } from "../agents/session-input/outage-retry.js";
import { watchTurnWorkStarted } from "../agents/session-input/stopped-partway-notice.js";
import { resolveAttemptThinking } from "../agents/thinking-resolution.js";
import { checkAgentCommandUserPromptAnswer } from "../agents/tools/user-prompt-answer-check.js";
import { formatCliCommand } from "../cli/command-format.js";
import { resolveCommandSecretRefsViaGateway } from "../cli/command-secret-gateway.js";
import { getAgentRuntimeCommandSecretTargetIds } from "../cli/command-secret-targets.js";
import { type CliDeps, createDefaultDeps } from "../cli/deps.js";
import { loadConfig, readConfigFileSnapshotForWrite, setRuntimeConfigSnapshot } from "../config/config.js";
import {
  CURRENT_PLAYER_ONE_SESSION_VERSION,
  mutateSessionStoreEntry,
  resolveAgentIdFromSessionKey,
  resolveStorePath,
  type SessionEntry,
} from "../config/sessions.js";
import { mergeSessionEntryPreservingLoadState } from "../config/sessions/merge-load-state.js";
import { resolveSessionTranscriptFile } from "../config/sessions/transcript.js";
import {
  assertPassthroughSessionGenerationIdentity,
  establishPassthroughSessionGenerationIdentity,
} from "../gateway/passthrough-session-identity.js";
import { isSessionHalted, resolveTurnSenderSession } from "../gateway/session-lifecycle-state.js";
import { appendModelFitRefusalSystemEntry } from "../gateway/system-entry.js";
import {
  clearAgentRunContext,
  CUT_SHORT_LIFECYCLE_FIELD,
  deferAgentTerminalError,
  emitAgentEvent,
  registerAgentRunContext,
  TURN_CUT_LIFECYCLE_FIELD,
  type TurnCut,
} from "../infra/agent-events.js";
import {
  isAgentRunWorkWatched,
  noteAgentRunWorkStarted,
  readAgentRunRefusedBeforeWork,
} from "../infra/agent-run-work.js";
import { buildOutboundSessionContext } from "../infra/outbound/session-context.js";
import { runErrorCode } from "../infra/run-error-code.js";
import { getRemoteSkillEligibility } from "../infra/skills-remote.js";
import { resolveSystemEventOriginClass } from "../infra/system-event-origin.js";
import { lockGrantClaimIdFromEntry } from "../locks/notice.js";
import { isLockClaimHeld } from "../locks/store.js";
import { resolveSessionProjectSkillsContext } from "../projects/skill-context.js";
import { isValidAgentId, normalizeAgentId, normalizeMainKey } from "../routing/session-key.js";
import { defaultRuntime, type RuntimeEnv } from "../runtime.js";
import { autoPinOrigin, isAutoPinOn, moveAutoModelPin } from "../sessions/auto-model-pin.js";
import { externalDirectChatOf } from "../sessions/external-direct-chat.js";
import {
  inputProvenanceAllowsCommands,
  isReceivedSessionMessage,
  isToolsLoadContinuationInputProvenance,
} from "../sessions/input-provenance.js";
import { upgradeLegacySessionVersion } from "../sessions/legacy-session-version.js";
import { applyVerboseOverride } from "../sessions/level-overrides.js";
import { assertSessionFitsCandidateModel } from "../sessions/model-fit-check.js";
import { readModelInitiatedBy } from "../sessions/model-initiated-by.js";
import { applyModelOverrideToSessionEntry } from "../sessions/model-overrides.js";
import { resolveModelPoolRefusal, resolvePoolOfSessionRow } from "../sessions/model-pool-refusal.js";
import {
  buildPoolFenceFallback,
  buildUnlistedAccountFallback,
  clearPoolFenceFallback,
  clearUnlistedAccountFallback,
  recordPoolFenceFallback,
} from "../sessions/pin-drop-notice.js";
import { reconcileSessionModelPinDetailed } from "../sessions/reconcile-model-pin.js";
import { resolveSendPolicy } from "../sessions/send-policy.js";
import { isSoftwareSessionKey } from "../sessions/session-key-utils.js";
import type { InboundSystemEntry } from "../sessions/system-entry.js";
import {
  furtherTeamChatChain,
  holdTeamChatTurnChain,
  takeQueuedTeamChatChain,
} from "../sessions/team-chat-turn-chain.js";
import { buildTeamChatModelText } from "../sessions/team-chat.js";
import { findSystemEntryInTranscriptTail } from "../sessions/transcript-idempotency.js";
import { shareFilesHooks } from "../sharing/files-hooks.js";
import { sanitizeForLog } from "../terminal/ansi.js";
import { isChatGenerationTrashed } from "../trash/store.js";
import {
  isInternalMessageChannel,
  resolveGatewayMessageChannel,
  resolveMessageChannel,
} from "../utils/message-channel.js";
import { isTelephonyRoutingScope } from "../voice/telephony/routing-scope.js";
import { createAcpTurnTranscriptWriter } from "./acp-turn-writer.js";
import { deliverAgentCommandResult } from "./agent/delivery.js";
import { persistFailedUserTurn } from "./agent/failed-turn-persistence.js";
import { mayKeepFirstAccount, withChoiceOf } from "./agent/run-choice.js";
import { resolveAgentRunContext } from "./agent/run-context.js";
import {
  captureSessionSelectionSnapshot,
  promoteSessionFallbackModel,
  updateSessionStoreAfterAgentRun,
} from "./agent/session-store.js";
import { resolveSession } from "./agent/session.js";
import type { AgentCommandIngressOpts, AgentCommandOpts } from "./agent/types.js";

type PersistSessionEntryParams = {
  sessionStore: Record<string, SessionEntry>;
  sessionKey: string;
  storePath: string;
  entry: SessionEntry;
  generationGuard: SessionGenerationWriteGuard;
};

type SessionGenerationWriteGuard = {
  expectedSessionId: string | null;
};

async function ensurePassthroughGenerationForDispatch(params: {
  sessionKey: string;
  sessionId: string;
  sessionAgentId: string;
  storePath: string;
  sessionFile: string;
  sessionEntry: SessionEntry;
}): Promise<void> {
  await assertPassthroughSessionGenerationIdentity({
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    agentId: params.sessionAgentId,
    storePath: params.storePath,
    sessionFile: params.sessionFile,
    sessionEntry: params.sessionEntry,
  });
}

type OverrideFieldClearedByDelete =
  | "providerOverride"
  | "modelOverride"
  | "authProfileOverride"
  | "authProfileOverrideSource"
  | "authProfileOverrideCompactionCount"
  | "fallbackNoticeSelectedModel"
  | "fallbackNoticeActiveModel"
  | "fallbackNoticeReason"
  | "temporaryFallback"
  | "repinNotice"
  | "poolFenceNoticeSentKey"
  | "claudeCliSessionId"
  | "modelInitiatedBy"
  | "modelRule"
  | "autoModelPending"
  | "autoModelStartedByAgent"
  | "autoModelChoice"
  | "modelOnPlan"
  | "modelPromotedFrom"
  | "modelAccountByArc";

const OVERRIDE_FIELDS_CLEARED_BY_DELETE: OverrideFieldClearedByDelete[] = [
  "providerOverride",
  "modelOverride",
  "authProfileOverride",
  "authProfileOverrideSource",
  "authProfileOverrideCompactionCount",
  "fallbackNoticeSelectedModel",
  "fallbackNoticeActiveModel",
  "fallbackNoticeReason",
  "temporaryFallback",
  "repinNotice",
  // Cleared with the fence record it marks, so a later fence on the same models is told again.
  "poolFenceNoticeSentKey",
  "claudeCliSessionId",
  // Cleared with the pin it describes, so an operator's /model never inherits an agent's or Auto's attribution.
  "modelInitiatedBy",
  "modelRule",
  // Cleared once Auto has asked, whatever it answered, so a chat is asked once.
  "autoModelPending",
  // Spent with the start flag it describes.
  "autoModelStartedByAgent",
  // Cleared with a pin that is not Auto's (sessions/model-overrides.ts).
  "autoModelChoice",
  // Cleared with the pin a move to a plan describes.
  "modelOnPlan",
  // Cleared with the pin a promoted fallback describes.
  "modelPromotedFrom",
  // Cleared with the account a move to the default wrote in the pin.
  "modelAccountByArc",
];

const OVERRIDE_VALUE_MAX_LENGTH = 256;

function containsControlCharacters(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code === undefined) {
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function normalizeExplicitOverrideInput(raw: string, kind: "provider" | "model"): string {
  const trimmed = raw.trim();
  const label = kind === "provider" ? "Provider" : "Model";
  if (!trimmed) {
    throw new Error(`${label} override must be non-empty.`);
  }
  if (trimmed.length > OVERRIDE_VALUE_MAX_LENGTH) {
    throw new Error(`${label} override exceeds ${String(OVERRIDE_VALUE_MAX_LENGTH)} characters.`);
  }
  if (containsControlCharacters(trimmed)) {
    throw new Error(`${label} override contains invalid control characters.`);
  }
  return trimmed;
}

async function persistSessionEntry(params: PersistSessionEntryParams): Promise<void> {
  const ttAt = turnTimingEnabled() ? Date.now() : 0;
  // Point write (O(1)): read-merge-write only this session's row, under the store
  // lock. Replaces the whole-store read-modify-write (updateSessionStore), which
  // parsed + reserialised EVERY row of the agent's store on every turn -- ~600ms
  // on a 22k-session tenant, on the critical pre-run path. Safe to point-convert
  // because this only ever writes the single `sessionKey`, never the whole map.
  const persisted = await mutateSessionStoreEntry({
    storePath: params.storePath,
    sessionKey: params.sessionKey,
    mutate: (existing) => {
      const actualSessionId = existing?.sessionId ?? null;
      // The first write atomically claims expected -> target; every later write
      // advances the guard to target and must still see that generation. This
      // keeps pre-transcript metadata writes from overwriting a concurrent reset.
      if (actualSessionId !== params.generationGuard.expectedSessionId) {
        throw new Error(
          `session generation changed before session entry persistence (${params.generationGuard.expectedSessionId ?? "missing"} -> ${actualSessionId ?? "missing"})`,
        );
      }
      // Preserve the live row's plugin-owned loadedTools/loadedSkills: params.entry
      // is a run-start working copy, so a mid-run tools_load on this key must not be
      // reverted by this snapshot spread (the mutate path isn't covered by upsert's
      // round-4 auto-preserve). The OVERRIDE_FIELDS reflect-delete below is unaffected
      // (it never touches load state).
      const merged = mergeSessionEntryPreservingLoadState(existing, params.entry);
      // Preserve explicit `delete` clears done by session override helpers.
      for (const field of OVERRIDE_FIELDS_CLEARED_BY_DELETE) {
        if (!Object.hasOwn(params.entry, field)) {
          Reflect.deleteProperty(merged, field);
        }
      }
      return merged;
    },
  });
  if (persisted) {
    params.sessionStore[params.sessionKey] = persisted;
    params.generationGuard.expectedSessionId = persisted.sessionId;
  }
  if (ttAt) {
    log.info(`[turn-timing] persist-session-entry session=${ttTag(params.sessionKey)} ms=${Date.now() - ttAt}`);
  }
}

// Walks `.cause` for wrapped ACP drain errors; `isGatewayDrainingError` stays direct so model-fallback failures keep `nothingRan`.
function hasGatewayDrainingCause(error: unknown): boolean {
  for (let cur: unknown = error, i = 0; cur && i < 6; i += 1, cur = (cur as { cause?: unknown }).cause) {
    if (isGatewayDrainingError(cur)) {
      return true;
    }
  }
  return false;
}

/**
 * Who a prompt to a coding harness is from, for a turn of it the prompt cuts
 * short (`AcpRunTurnInput.sentBy`): the operator for a person's message in the
 * chat, else the session whose message it is. Nobody for a notice, a timer, a
 * restart's resume or another installation's agent, whose cut names no one.
 */
function harnessPromptSender(opts: Pick<AgentCommandOpts, "inputProvenance" | "teamChat">): string | undefined {
  if (opts.inputProvenance?.kind === "external_user") {
    return "operator";
  }
  return resolveTurnSenderSession({
    teamChat: opts.teamChat,
    inputProvenance: opts.inputProvenance,
  });
}

/** The turn a command-line run of this command answers: the same fields the embedded run reads its turn from. */
function cliTurnOfAgentCommand(
  opts: AgentCommandOpts,
  messageChannel: string | undefined,
  runContext: { routing?: { scope?: string } },
): CliRunTurn {
  return {
    run: {
      trigger: "user",
      messageChannel,
      senderIsOwner: opts.senderIsOwner,
      ownerAuthoritySource: opts.ownerAuthoritySource,
      inputSystemEntry: opts.inputSystemEntry,
      inputSystemEntries: opts.inputSystemEntries,
      inputProvenance: opts.inputProvenance,
      ...(isTelephonyRoutingScope(runContext.routing?.scope) ? { telephonyTurn: true } : {}),
    },
  };
}

/**
 * Who cut a harness's turn short, when its end can name them: the operator's
 * Stop (the turn's own signal, aborted by `chat.abort`), or a newer prompt and
 * its sender. A newer prompt counts first, since only the first cut aborts the
 * turn and a Stop pressed after it finds it already ending.
 */
function harnessTurnCut(params: { supersededBy?: string; signal?: AbortSignal }): TurnCut | undefined {
  if (params.supersededBy) {
    return { by: params.supersededBy, why: "new-message" };
  }
  const signal = params.signal;
  return signal?.aborted && isOperatorStopAbortReason(readAbortReason(signal.reason))
    ? { by: "operator", why: "stop" }
    : undefined;
}

async function runAgentAttempt(params: {
  providerOverride: string;
  modelOverride: string;
  candidateAbortSignal?: AbortSignal;
  cfg: ReturnType<typeof loadConfig>;
  sessionEntry: SessionEntry | undefined;
  sessionId: string;
  sessionKey: string | undefined;
  sessionAgentId: string;
  sessionFile: string;
  workspaceDir: string;
  body: string;
  /** Stable hidden context computed once for the whole request and all fallback attempts. */
  requestSystemContext: string;
  /**
   * Typed model-only entries written just before the turn (the session's
   * queued system events), drained once for the whole request: every attempt
   * writes them under the run's idempotency key, so a fallback adds no copy.
   */
  inboundSystemEntries?: InboundSystemEntry[];
  /** Timestamp used to build requestSystemContext. */
  requestTimestampMs: number;
  /** Opening replies are stamped even when they start in the statement's minute. */
  isOpeningTurn: boolean;
  /** Non-primary fallback attempt (attempt index > 0): skips hook model overrides in the runner. */
  isFallbackRetry: boolean;
  /**
   * A PREVIOUS failed attempt persisted the user turn (post-prompt failure), so
   * continue Pi's existing turn without appending another user message or
   * resending its images. Pre-prompt failures still start the real task.
   */
  resumeFailedTurn: boolean;
  onTurnPersisted?: () => void;
  beforeSessionAccess?: () => void | Promise<void>;
  onProviderPromptTokens?: (promptTokens: number) => void;
  /** Requested model replaced before provider dispatch (routing/catalogue validation). */
  preDispatchFallbackTransition?: ModelFallbackTransition;
  fallbackTransition?: ModelFallbackTransition;
  resolvedThinkLevel: ThinkLevel;
  timeoutMs: number;
  runId: string;
  opts: AgentCommandOpts & { senderIsOwner: boolean };
  runContext: ReturnType<typeof resolveAgentRunContext>;
  spawnedBy: string | undefined;
  messageChannel: ReturnType<typeof resolveMessageChannel>;
  skillsSnapshot: ReturnType<typeof buildWorkspaceSkillSnapshot> | undefined;
  resolvedVerboseLevel: VerboseLevel | undefined;
  agentDir: string;
  /** True when the session holds a deliberate pin whose account has a `removed_accounts` record. */
  hasRemovedUserPin?: boolean;
  /** Passed only while the turn has not yet started (`!runStarted`). */
  withdrawSignal?: AbortSignal;
  onRunStarted?: () => void;
  onAgentEvent: (evt: { stream: string; data?: Record<string, unknown> }) => void;
  authProfileProvider: string;
  sessionStore?: Record<string, SessionEntry>;
  storePath?: string;
  sessionGenerationWriteGuard: SessionGenerationWriteGuard;
  allowTransientCooldownProbe?: boolean;
  onModelRefusal?: "leave" | "leave-after-accounts";
  /** The walk has models behind this one (`RunEmbeddedPiAgentParams.callerHasFallbacks`). */
  callerHasFallbacks?: boolean;
  /** `RunEmbeddedPiAgentParams.callerHasNextCandidate`. */
  callerHasNextCandidate?: boolean;
  allowedProfileIds?: readonly string[];
  allowedInOrder?: boolean;
  /** `RunEmbeddedPiAgentParams.onlyAccountId`. */
  onlyAccountId?: string;
  /** The walk's `routeAccount` for this attempt. */
  routeAccount?: ModelFallbackRunOptions["routeAccount"];
  /** The walk's `pickedAccountId` for this attempt. */
  pickedAccountId?: string;
  /** The walk's `operatorPickedModel` for this attempt (`ModelFallbackRunOptions`). */
  operatorPickedModel?: boolean;
  pinnedProfileId?: string;
  poolId?: string;
  /** `RunEmbeddedPiAgentParams.poolStoreUnavailableFenced`. */
  poolStoreUnavailableFenced?: true;
  /** `RunEmbeddedPiAgentParams.keepSessionAccount`. */
  keepSessionAccount?: true;
  /** The chat's fast mode switch for this attempt. */
  fast: ReturnType<typeof fastModeOfAttempt>;
}) {
  const effectivePrompt = params.body;
  const bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(
    params.sessionEntry?.systemPromptReport,
  );
  const bootstrapPromptWarningSignature =
    bootstrapPromptWarningSignaturesSeen[bootstrapPromptWarningSignaturesSeen.length - 1];
  const cliProvider = isCliProvider(params.providerOverride, params.cfg);
  if (cliProvider && params.onlyAccountId) {
    throw new Error("A model that runs as a program here can't be held to one account.");
  }
  if (cliProvider) {
    assertEngramEmbeddedRuntime({ agentId: params.sessionAgentId, runtime: "cli" });
  }
  // A trusted contact's message or question runs on API-backed models only, as the chat's model or as a fallback.
  if (cliProvider && (params.opts.inputProvenance?.origin === "trusted" || params.opts.teamChat?.record.toContact)) {
    throw new Error("A contact's message cannot run on a CLI-backed model. Select an API-backed model for this chat.");
  }
  if (cliProvider) {
    const systemEntries =
      params.opts.inputSystemEntries ?? (params.opts.inputSystemEntry ? [params.opts.inputSystemEntry] : undefined);
    const systemRefusal = systemEntries ? cliSystemEntryRefusal(systemEntries) : undefined;
    if (systemRefusal) {
      throw new Error(systemRefusal);
    }
    let pendingSystemEntries = systemEntries;
    if (systemEntries && !params.resumeFailedTurn && params.sessionFile) {
      const checks = await Promise.all(
        systemEntries.map((entry) => findSystemEntryInTranscriptTail(params.sessionFile, entry.idempotencyKey)),
      );
      pendingSystemEntries = systemEntries.filter((_, i) => !checks[i]);
      if (pendingSystemEntries.length === 0) {
        return { payloads: [], meta: { durationMs: 0 } };
      }
    }
    const cliSessionId = getCliSessionId(params.sessionEntry, params.providerOverride);
    const cliPrompt = pendingSystemEntries
      ? buildHarnessSystemNoticeText(pendingSystemEntries)
      : params.opts.teamChat && !isToolsLoadContinuationInputProvenance(params.opts.inputProvenance)
        ? buildTeamChatModelText(effectivePrompt, params.opts.teamChat.record)
        : effectivePrompt;
    const requestPrompt = buildAgentTurnPromptWithTimeContext({
      // A CLI backend takes one prompt and writes no typed entries, so the
      // turn's entries join the request context there (as on the auto-reply path).
      requestSystemContext: [
        params.requestSystemContext,
        ...(params.inboundSystemEntries ?? []).map((entry) => entry.text),
      ]
        .filter(Boolean)
        .join("\n\n"),
      prompt: cliPrompt,
      requestTimestampMs: params.requestTimestampMs,
      replyTimestampMs: Date.now(),
      forceReplyTimestamp: params.isOpeningTurn,
      timeZone: operatorTimeZoneForTurn({
        agentId: params.sessionAgentId,
        sessionKey: params.sessionKey,
        telephonyTurn: isTelephonyRoutingScope(params.runContext.routing?.scope),
        senderIsOwner: params.opts.senderIsOwner,
      }),
    });
    let cliLifecycleStarted = false;
    const emitCliLifecycleStart = () => {
      if (cliLifecycleStarted) {
        return;
      }
      cliLifecycleStarted = true;
      emitAgentEvent({
        runId: params.runId,
        sessionKey: params.sessionKey,
        stream: "lifecycle",
        data: { phase: "start", startedAt: Date.now() },
      });
    };
    const runCliWithSession = (nextCliSessionId: string | undefined, allowWithdraw: boolean) => {
      return runCliTurnWithLifecycle({
        cli: {
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
          turn: cliTurnOfAgentCommand(params.opts, params.messageChannel, params.runContext),
          agentId: params.sessionAgentId,
          background: params.opts.teamChat !== undefined,
          sessionFile: params.sessionFile,
          workspaceDir: params.workspaceDir,
          config: params.cfg,
          prompt: requestPrompt,
          userRequestText: params.body,
          allowOperatorStop:
            params.opts.allowCliOperatorStop === true &&
            params.opts.deliver !== true &&
            params.opts.teamChat === undefined &&
            params.opts.suppressAssistantDisplay !== true,
          provider: params.providerOverride,
          model: params.modelOverride,
          thinkLevel: params.resolvedThinkLevel,
          timeoutMs: params.timeoutMs,
          abortSignal: combineModelFallbackAbortSignals(params.opts.abortSignal, params.candidateAbortSignal),
          ...(allowWithdraw && params.withdrawSignal ? { withdrawSignal: params.withdrawSignal } : {}),
          runId: params.runId,
          extraSystemPrompt: params.opts.extraSystemPrompt,
          cliSessionId: nextCliSessionId,
          cliSessionMarked: cliSessionIsMarked(params.sessionEntry, params.providerOverride, nextCliSessionId),
          bootstrapPromptWarningSignaturesSeen,
          bootstrapPromptWarningSignature,
          images: params.resumeFailedTurn ? undefined : params.opts.images,
          streamParams: params.opts.streamParams,
        },
        storePath: params.storePath,
        sessionStore: params.sessionStore,
        getSessionEntry: () => params.sessionEntry,
        onSessionEntryUpdated: (updatedEntry) => {
          params.sessionEntry = updatedEntry;
          params.sessionGenerationWriteGuard.expectedSessionId = updatedEntry.sessionId;
        },
        onRunStarted: () => {
          emitCliLifecycleStart();
          params.onRunStarted?.();
        },
        onBeforeAftermath: emitCliLifecycleStart,
        onTurnPersisted: params.onTurnPersisted,
        onAftermathError: (kind, error) => {
          const label =
            kind === "stopped"
              ? "CLI stopped-turn persistence"
              : kind === "session"
                ? "CLI session-id persistence"
                : "CLI transcript persistence";
          log.warn(
            `${label} failed for ${params.sessionKey}: ${error instanceof Error ? error.message : String(error)}`,
          );
        },
        transcript: {
          body: params.body,
          sessionAgentId: params.sessionAgentId,
          sessionCwd: params.workspaceDir,
          sessionFile: params.sessionFile,
          useStoreForTranscript: true,
          threadId: params.opts.threadId,
          userIdempotencyKey: params.runId,
          skipUserMessage: params.resumeFailedTurn || params.opts.storedTurn !== undefined,
          ...(pendingSystemEntries ? { systemEntries: pendingSystemEntries } : {}),
          beforeTranscriptWrite: params.beforeSessionAccess,
          clientMessageId: params.opts.clientMessageId,
          uiResponse: params.opts.uiResponse,
          inputProvenance: params.opts.inputProvenance,
          teamChat: params.opts.teamChat,
          suppressAssistantDisplay: params.opts.suppressAssistantDisplay,
          expectedSessionId: params.sessionGenerationWriteGuard.expectedSessionId,
        },
      });
    };
    return runCliWithSession(cliSessionId, true).catch(async (err) => {
      // Handle CLI session expired error (skip re-spawning for queued session-input
      // turns where supervisor.spawn already marked unobservable work started).
      if (
        err instanceof FailoverError &&
        err.reason === "session_expired" &&
        !isAgentRunWorkWatched(params.runId) &&
        cliSessionId &&
        params.sessionKey &&
        params.sessionStore &&
        params.storePath
      ) {
        log.warn(
          `CLI session expired, clearing from session store: provider=${params.providerOverride} sessionKey=${params.sessionKey}`,
        );

        // Clear the expired session ID from the session store
        const entry = params.sessionStore[params.sessionKey];
        if (entry) {
          const updatedEntry = { ...entry };
          if (params.providerOverride === "claude-cli") {
            delete updatedEntry.claudeCliSessionId;
          }
          if (updatedEntry.cliSessionIds) {
            const normalizedProvider = normalizeProviderId(params.providerOverride);
            const newCliSessionIds = { ...updatedEntry.cliSessionIds };
            delete newCliSessionIds[normalizedProvider];
            updatedEntry.cliSessionIds = newCliSessionIds;
          }
          updatedEntry.updatedAt = Date.now();

          await persistSessionEntry({
            sessionStore: params.sessionStore,
            sessionKey: params.sessionKey,
            storePath: params.storePath,
            entry: updatedEntry,
            generationGuard: params.sessionGenerationWriteGuard,
          });

          // Update the session entry reference
          params.sessionEntry = updatedEntry;
        }

        // Retry with no session ID (will create a new session)
        return runCliWithSession(undefined, false).then(async (result) => {
          // Update session store with new CLI session ID if available
          if (
            result.meta.agentMeta?.sessionId &&
            !result.meta.agentMeta.cliSessionPersisted &&
            params.sessionKey &&
            params.sessionStore &&
            params.storePath
          ) {
            const entry = params.sessionStore[params.sessionKey];
            if (entry) {
              const updatedEntry = { ...entry };
              setCliSessionId(updatedEntry, params.providerOverride, result.meta.agentMeta.sessionId, {
                startedHere: result.meta.agentMeta.cliSessionStarted === true,
              });
              updatedEntry.updatedAt = Date.now();

              await persistSessionEntry({
                sessionStore: params.sessionStore,
                sessionKey: params.sessionKey,
                storePath: params.storePath,
                entry: updatedEntry,
                generationGuard: params.sessionGenerationWriteGuard,
              });
            }
          }
          return result;
        });
      }
      throw err;
    });
  }

  const rawAuthProfile = resolveProviderScopedAuthProfile({
    provider: params.providerOverride,
    primaryProvider: params.authProfileProvider,
    authProfileId: params.pinnedProfileId ?? params.sessionEntry?.authProfileOverride,
    authProfileIdSource: params.pinnedProfileId
      ? "user"
      : params.hasRemovedUserPin
        ? "user"
        : params.sessionEntry?.authProfileOverrideSource,
  });
  const authProfile =
    params.allowedProfileIds &&
    params.allowedProfileIds.length > 0 &&
    (!rawAuthProfile.authProfileId || !params.allowedProfileIds.includes(rawAuthProfile.authProfileId))
      ? { authProfileId: params.allowedProfileIds[0], authProfileIdSource: "auto" as const }
      : rawAuthProfile;

  // The one entry-point resolver: this run's exec elevation comes from the
  // SESSION's owner, resolved from the session and never from how the message
  // arrived. A spawned child resolves its PARENT session's owner again -- off
  // the persisted lineage the gateway canonicalised, never a caller-supplied
  // parent, never a copied decision -- and every other run resolves its own.
  // What a resolved level then permits is the exec table's rule
  // (bash-tools.exec-elevation.ts): an inherited level is availability, so it
  // elevates nothing below `full` that the call did not ask for. Logged because
  // elevation is otherwise invisible until a command is refused, and an
  // operator reading a refusal needs to know whether the run had a decision.
  const spawnedByKey = params.spawnedBy?.trim() || undefined;
  const elevationOwnerSessionKey = spawnedByKey ?? params.sessionKey;
  const runElevation = resolveOwnerExecElevation({
    cfg: params.cfg,
    agentId: params.sessionAgentId,
    owner: resolveSessionOwnerIdentity({ sessionKey: elevationOwnerSessionKey }),
    // A spawned child does not carry its parent's per-conversation `/elevated`
    // level: it re-resolves the owner and the agent default only. A first-class
    // turn does carry its own session's stored level.
    sessionElevatedLevel: spawnedByKey ? undefined : params.sessionEntry?.elevatedLevel,
    agentElevatedDefault: resolveAgentElevatedDefault(params.cfg, params.sessionAgentId),
  });
  if (spawnedByKey) {
    log.info(`[subagent:${params.sessionKey}] elevation ${runElevation.decision}`);
  }
  // Passive typed internal turns are deliberately LLM-only. Explicit
  // work-bearing callbacks and restart recovery keep the session's normal
  // role-scoped tools. Coordinator-admitted Engram context and health turns
  // retain only Engram's clamped native tools.
  const disableTools = resolveSystemEntryToolDisable({
    agentId: params.sessionAgentId,
    lane: params.opts.lane,
    inputType: params.opts.inputSystemEntry?.type,
    inputDataKind: params.opts.inputSystemEntry?.data?.kind,
    admission: params.opts.engramAdmission,
  });
  return runEmbeddedPiAgent({
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    agentId: params.sessionAgentId,
    trigger: "user",
    messageChannel: params.messageChannel,
    agentAccountId: params.runContext.accountId,
    origin: params.runContext.turnSource,
    messageTo: params.opts.replyTo ?? params.opts.to,
    messageThreadId: params.opts.threadId,
    groupId: params.runContext.groupId,
    groupChannel: params.runContext.groupChannel,
    groupSpace: params.runContext.groupSpace,
    spawnedBy: params.spawnedBy,
    currentChannelId: params.runContext.currentChannelId,
    currentThreadTs: params.runContext.currentThreadTs,
    replyToMode: params.runContext.replyToMode,
    hasRepliedRef: params.runContext.hasRepliedRef,
    senderIsOwner: params.opts.senderIsOwner,
    ownerAuthoritySource: params.opts.ownerAuthoritySource,
    ...(params.opts.primaryOperatorTurn === true ? { primaryOperatorTurn: true } : {}),
    ...(params.opts.operatorTypedText ? { operatorTypedText: params.opts.operatorTypedText } : {}),
    bashElevated: runElevation.defaults,
    // The dashboard's own chat turns enter through this handler (the `agent`
    // RPC), and they have a person in front of them: they count as attended, so
    // exec may raise an approval card here. A spawned subagent never does --
    // there is nobody to answer -- and absent means unattended
    // (bash-tools.exec-types.ts), so only a first-class turn marks it.
    attended: spawnedByKey ? undefined : true,
    sessionFile: params.sessionFile,
    workspaceDir: params.workspaceDir,
    config: params.cfg,
    skillsSnapshot: params.skillsSnapshot,
    prompt: effectivePrompt,
    inboundSystemContext: params.requestSystemContext,
    ...(params.inboundSystemEntries ? { inboundSystemEntries: params.inboundSystemEntries } : {}),
    ...(params.opts.inboundReadGrants?.length ? { inboundReadGrants: params.opts.inboundReadGrants } : {}),
    inputSystemEntry: params.opts.inputSystemEntry,
    inputSystemEntries: params.opts.inputSystemEntries,
    suppressAssistantDisplay: params.opts.suppressAssistantDisplay,
    images: params.resumeFailedTurn ? undefined : params.opts.images,
    clientTools: params.opts.inputSystemEntry ? undefined : params.opts.clientTools,
    disableTools,
    provider: params.providerOverride,
    model: params.modelOverride,
    isFallbackRetry: params.isFallbackRetry,
    resumeFailedTurn: params.resumeFailedTurn,
    // Every runAgentAttempt runs inside the walk: an agent's own model
    // switch moves this turn, unless it is held to one account.
    acceptsModelSwitch: params.onlyAccountId === undefined,
    ...(params.onlyAccountId ? { onlyAccountId: params.onlyAccountId } : {}),
    ...(params.callerHasFallbacks ? { callerHasFallbacks: true } : {}),
    ...(params.callerHasNextCandidate ? { callerHasNextCandidate: true } : {}),
    onTurnPersisted: params.onTurnPersisted,
    beforeSessionAccess: params.beforeSessionAccess,
    onProviderPromptTokens: params.onProviderPromptTokens, // secret-scan-ok -- token callback
    fallbackTransition: params.fallbackTransition,
    preDispatchFallbackTransition: params.preDispatchFallbackTransition,
    ...authProfile,
    ...(params.allowedProfileIds !== undefined ? { allowedProfileIds: params.allowedProfileIds } : {}),
    ...(params.allowedInOrder ? { allowedInOrder: true } : {}),
    ...(params.routeAccount ? { routeAccount: params.routeAccount } : {}),
    ...(params.pickedAccountId ? { pickedAccountId: params.pickedAccountId } : {}),
    ...(params.operatorPickedModel ? { operatorPickedModel: true } : {}),
    ...(params.poolId ? { poolId: params.poolId } : {}),
    ...(params.poolStoreUnavailableFenced ? { poolStoreUnavailableFenced: true as const } : {}),
    ...(params.keepSessionAccount ? { keepSessionAccount: true } : {}),
    thinkLevel: params.resolvedThinkLevel,
    ...params.fast,
    verboseLevel: params.resolvedVerboseLevel,
    timeoutMs: resolveEmbeddedAgentRunTimeoutMs(params.opts.lane, params.timeoutMs, params.sessionAgentId),
    runId: params.runId,
    lane: params.opts.lane,
    abortSignal: combineModelFallbackAbortSignals(params.opts.abortSignal, params.candidateAbortSignal),
    ...(params.withdrawSignal ? { withdrawSignal: params.withdrawSignal } : {}),
    ...(params.onRunStarted ? { onRunStarted: params.onRunStarted } : {}),
    discardAbortedTurnWithoutReply:
      params.opts.discardAbortedTurnWithoutReply ?? isTelephonyRoutingScope(params.runContext.routing?.scope),
    ...(isTelephonyRoutingScope(params.runContext.routing?.scope) ? { telephonyTurn: true } : {}),
    deferAttemptTimeoutLifecycle: true,
    extraSystemPrompt: params.opts.extraSystemPrompt,
    clientMessageId: params.opts.clientMessageId,
    uiResponse: params.opts.uiResponse,
    inputProvenance: params.opts.inputProvenance,
    teamChat: params.opts.teamChat,
    streamParams: params.opts.streamParams,
    agentDir: params.agentDir,
    allowGatewaySubagentBinding: params.opts.allowGatewaySubagentBinding,
    allowTransientCooldownProbe: params.allowTransientCooldownProbe,
    ...(params.onModelRefusal ? { onModelRefusal: params.onModelRefusal } : {}),
    onAgentEvent: params.onAgentEvent,
    bootstrapPromptWarningSignaturesSeen,
    bootstrapPromptWarningSignature,
  });
}

// Rendering lives beside the reason union (routing/drop-reason.ts) so the
// vocabulary and its presentation cannot drift apart -- an inline copy here is
// how an operator's deliberate ignore came to read "model not found" (#496).

async function prepareAgentCommandExecution(opts: AgentCommandOpts & { senderIsOwner: boolean }, runtime: RuntimeEnv) {
  const rawMessage = (opts.message ?? "").trim();
  if (!rawMessage) {
    throw new Error("Message (--message) is required");
  }
  // This stays outside the base/system prompt. Reuse it across preparation,
  // retries and fallback candidates so its exact timestamp stays immutable.
  // The context itself is built once the session is known, in its zone.
  const requestTimestampMs = Date.now();

  // Non-external_user turns (inter_session teammate/subagent sends,
  // internal_system/timer/system-entry turns, remote_peer turns, HTTP API apps,
  // and explicit opt-outs) must never parse, strip, or apply inline directives:
  // their literal text (e.g. relayed error messages containing "/model ...")
  // reaches the model untouched (T-1205).
  const inlineDirectivesEnabled =
    opts.parseInlineDirectives !== false &&
    opts.inputSystemEntry === undefined &&
    (opts.inputSystemEntries?.length ?? 0) === 0 &&
    opts.teamChat === undefined &&
    inputProvenanceAllowsCommands(opts.inputProvenance);
  // Extract /model directive from message text (UI sends "/model provider/model"
  // standalone or prepended to a message).
  const modelDirective = inlineDirectivesEnabled
    ? extractModelDirective(rawMessage)
    : { cleaned: rawMessage, hasDirective: false as const };
  const message = modelDirective.hasDirective ? modelDirective.cleaned : rawMessage;
  // When the directive is the entire message there is no user prompt left;
  // the caller will short-circuit before an LLM turn instead of resending the
  // raw "/model ..." string as a user message on the freshly switched model.
  const isDirectiveOnly = modelDirective.hasDirective && !modelDirective.cleaned.trim();
  const body = isDirectiveOnly ? "" : prependAgentInternalEventContext(message || rawMessage, opts.internalEvents);
  if (!opts.to && !opts.sessionId && !opts.sessionKey && !opts.agentId) {
    throw new Error("Pass --to <E.164>, --session-id, or --agent to choose a session");
  }

  const ttPrep = turnTimingEnabled();
  const ttT0 = ttPrep ? Date.now() : 0;
  const loadedRaw = loadConfig();
  const ttAfterLoadConfig = ttPrep ? Date.now() : 0;
  const sourceConfig = await (async () => {
    try {
      const { snapshot } = await readConfigFileSnapshotForWrite();
      if (snapshot.valid) {
        return snapshot.resolved;
      }
    } catch {
      // Fall back to runtime-loaded config when source snapshot is unavailable.
    }
    return loadedRaw;
  })();
  const ttAfterConfig = ttPrep ? Date.now() : 0;
  const { resolvedConfig: cfg, diagnostics } = await resolveCommandSecretRefsViaGateway({
    config: loadedRaw,
    commandName: "agent",
    targetIds: getAgentRuntimeCommandSecretTargetIds(),
  });
  setRuntimeConfigSnapshot(cfg, sourceConfig);
  const ttAfterSecrets = ttPrep ? Date.now() : 0;
  const normalizedSpawned = normalizeSpawnedRunMetadata({
    spawnedBy: opts.spawnedBy,
    groupId: opts.groupId,
    groupChannel: opts.groupChannel,
    groupSpace: opts.groupSpace,
    workspaceDir: opts.workspaceDir,
  });
  for (const entry of diagnostics) {
    runtime.log(`[secrets] ${entry}`);
  }
  const agentIdOverrideRaw = opts.agentId?.trim();
  if (agentIdOverrideRaw && !isValidAgentId(agentIdOverrideRaw)) {
    throw new Error(`Invalid agent id "${agentIdOverrideRaw}".`);
  }
  const agentIdOverride = agentIdOverrideRaw ? normalizeAgentId(agentIdOverrideRaw) : undefined;
  if (agentIdOverride) {
    const knownAgents = listAgentIds(cfg);
    if (!knownAgents.includes(agentIdOverride)) {
      throw new Error(
        `Unknown agent id "${agentIdOverrideRaw}". Use "${formatCliCommand("1p agents list")}" to see configured agents.`,
      );
    }
  }
  if (agentIdOverride && opts.sessionKey) {
    const sessionAgentId = resolveAgentIdFromSessionKey(opts.sessionKey);
    if (sessionAgentId !== agentIdOverride) {
      throw new Error(`Agent id "${agentIdOverrideRaw}" does not match session key agent "${sessionAgentId}".`);
    }
  }
  const agentCfg = cfg.agents?.defaults;
  // The hint names the default model's levels; with no default model (no
  // provider connected) it names the generic ladder.
  const configuredModel = resolveConfiguredModelRef({ cfg });
  const thinkingLevelsHint = formatThinkingLevels(configuredModel?.provider, configuredModel?.model);

  const thinkOverride = normalizeThinkLevel(opts.thinking);
  const thinkOnce = normalizeThinkLevel(opts.thinkingOnce);
  if (opts.thinking && !thinkOverride) {
    throw new Error(`Invalid thinking level. Use one of: ${thinkingLevelsHint}.`);
  }
  if (opts.thinkingOnce && !thinkOnce) {
    throw new Error(`Invalid one-shot thinking level. Use one of: ${thinkingLevelsHint}.`);
  }

  const verboseOverride = normalizeVerboseLevel(opts.verbose);
  if (opts.verbose && !verboseOverride) {
    throw new Error('Invalid verbose level. Use "on", "full", or "off".');
  }

  const laneRaw = typeof opts.lane === "string" ? opts.lane.trim() : "";
  const timeoutSecondsRaw =
    opts.timeout !== undefined ? Number.parseInt(opts.timeout, 10) : resolveAgentLaneDefaultTimeoutSeconds(laneRaw);
  if (timeoutSecondsRaw !== undefined && (Number.isNaN(timeoutSecondsRaw) || timeoutSecondsRaw < 0)) {
    throw new Error("--timeout must be a non-negative integer (seconds; 0 means no timeout)");
  }
  const timeoutMs = resolveAgentTimeoutMs({
    cfg,
    overrideSeconds: timeoutSecondsRaw,
  });

  const ttBeforeResolve = ttPrep ? Date.now() : 0;
  const sessionResolution = resolveSession({
    cfg,
    to: opts.to,
    sessionId: opts.sessionId,
    sessionKey: opts.sessionKey,
    agentId: agentIdOverride,
  });
  const ttAfterResolve = ttPrep ? Date.now() : 0;

  const {
    sessionId,
    sessionKey,
    sessionEntry: sessionEntryRaw,
    sessionStore,
    storePath,
    isNewSession,
    persistedThinking,
    persistedVerbose,
    expectedSessionId,
  } = sessionResolution;
  // Only a chat with no matching row is read again: a damaged row answers as none. When a turn
  // passes only a session id and no row matched it, check the catalogue to find its chat key too.
  let damagedSessionKey = sessionKey;
  let damagedChat =
    expectedSessionId === null ? readDamagedChat(storePath, sessionKey, { mainKey: cfg.session?.mainKey }) : undefined;
  const requestedSessionId = opts.sessionId?.trim();
  if (!damagedChat && requestedSessionId && expectedSessionId !== requestedSessionId) {
    const catalogHit = sessionIndexGetSessionKeyBySessionId(requestedSessionId, agentIdOverride);
    if (catalogHit?.sessionKey) {
      const catalogAgentId = catalogHit.agentId || resolveAgentIdFromSessionKey(catalogHit.sessionKey);
      const catalogStorePath = resolveStorePath(cfg.session?.store, { agentId: catalogAgentId });
      damagedChat = readDamagedChat(catalogStorePath, catalogHit.sessionKey, {
        mainKey: cfg.session?.mainKey,
      });
      if (damagedChat) {
        damagedSessionKey = catalogHit.sessionKey;
      }
    }
  }
  if (damagedChat) {
    log.warn(`evt=chat-stopped-damaged-settings session=${damagedSessionKey} replaceable=${damagedChat.replaceable}`);
    if (opts.senderIsOwner !== true && damagedSessionKey) {
      tellOperatorChatIsDamaged(damagedSessionKey);
    }
    throw new Error(opts.senderIsOwner === true ? damagedChatMessage(damagedChat) : CONTACT_FAILURE_TEXT);
  }
  const principalSessionKey = opts.sessionKey?.trim() || sessionKey;
  const principalAgentId = principalSessionKey ? resolveAgentIdFromSessionKey(principalSessionKey) : undefined;
  const isPreparedPassthroughRun =
    principalAgentId === "passthrough" &&
    (opts.allowPassthroughSession === true ||
      principalSessionKey?.startsWith("agent:passthrough:prepared-task:") === true);
  if (
    principalSessionKey &&
    !isPreparedPassthroughRun &&
    !isEngramAgentId(principalAgentId) &&
    !isAuthorizedSessionAgent({
      cfg: loadedRaw,
      sessionKey: principalSessionKey,
      entry: sessionEntryRaw,
    })
  ) {
    throw new Error("Session agent is not registered or its ACP runtime is unavailable.");
  }
  const sessionAgentId =
    agentIdOverride ??
    resolveSessionAgentId({
      sessionKey: sessionKey ?? opts.sessionKey?.trim(),
      config: cfg,
    });
  // In the operator's zone, except for a sandboxed agent or a chat another
  // instance started, which keep UTC (`operatorTimeZoneForTurn`).
  const requestSystemContext = buildAgentRequestTimeContext(
    requestTimestampMs,
    operatorTimeZoneForTurn({
      agentId: sessionAgentId,
      sessionKey,
      telephonyTurn: isTelephonyRoutingScope(opts.runContext?.routing?.scope),
      senderIsOwner: opts.senderIsOwner,
    }),
  );
  const outboundSession = buildOutboundSessionContext({
    cfg,
    agentId: sessionAgentId,
    sessionKey,
  });
  // Internal callers (for example subagent spawns) may pin workspace inheritance.
  const workspaceDirRaw = normalizedSpawned.workspaceDir ?? resolveAgentWorkspaceDir(cfg, sessionAgentId);
  const agentDir = resolveAgentDir(cfg, sessionAgentId);
  const workspace = await ensureAgentWorkspace({
    dir: workspaceDirRaw,
    ensureBootstrapFiles: !agentCfg?.skipBootstrap,
    agentId: sessionAgentId,
  });
  const workspaceDir = workspace.dir;
  const runId = opts.runId?.trim() || sessionId;
  const acpManager = getAcpSessionManager();
  const acpResolution = sessionKey
    ? acpManager.resolveSession({
        cfg,
        sessionKey,
      })
    : null;
  // In a chat on a coding harness, `/think` sets the harness's effort beside `/model`, by the same write
  // (`directive-handling.harness-model.ts`), so a message of those two alone is a directive-only turn there too.
  const harnessThink =
    acpResolution?.kind === "ready" && inlineDirectivesEnabled ? extractThinkDirective(message) : undefined;
  const harnessDirectiveOnly = Boolean(
    harnessThink && (modelDirective.hasDirective || harnessThink.hasDirective) && !harnessThink.cleaned.trim(),
  );

  if (ttPrep) {
    const ttEnd = Date.now();
    log.info(
      `[turn-timing] prepare session=${ttTag(sessionKey)} loadConfig=${ttAfterLoadConfig - ttT0}ms ` +
        `snapshot=${ttAfterConfig - ttAfterLoadConfig}ms secrets=${ttAfterSecrets - ttAfterConfig}ms ` +
        `session-resolve=${ttAfterResolve - ttBeforeResolve}ms workspace+rest=${ttEnd - ttAfterResolve}ms ` +
        `prepare-total=${ttEnd - ttT0}ms isNew=${isNewSession}`,
    );
  }

  return {
    body,
    requestSystemContext,
    requestTimestampMs,
    cfg,
    normalizedSpawned,
    agentCfg,
    thinkOverride,
    thinkOnce,
    verboseOverride,
    timeoutMs,
    sessionId,
    sessionKey,
    sessionEntry: sessionEntryRaw,
    sessionStore,
    storePath,
    isNewSession,
    persistedThinking,
    persistedVerbose,
    expectedSessionId,
    sessionAgentId,
    outboundSession,
    workspaceDir,
    agentDir,
    runId,
    acpManager,
    acpResolution,
    modelDirective,
    harnessThink,
    isDirectiveOnly: isDirectiveOnly || harnessDirectiveOnly,
  };
}

async function agentCommandInternalAdmitted(
  opts: AgentCommandOpts & { senderIsOwner: boolean },
  runtime: RuntimeEnv = defaultRuntime,
  deps: CliDeps = createDefaultDeps(),
) {
  if (opts.inputSystemEntries) {
    if (opts.inputSystemEntries.length === 0 || opts.inputSystemEntries.length > 64) {
      throw new Error("inputSystemEntries must contain between 1 and 64 entries.");
    }
    const primary = opts.inputSystemEntries.at(-1)!;
    if (opts.inputSystemEntry && opts.inputSystemEntry !== primary) {
      throw new Error("inputSystemEntry must be the final prepared entry when both are supplied.");
    }
    opts = { ...opts, inputSystemEntry: primary };
  }
  const prepared = await prepareAgentCommandExecution(opts, runtime);
  const {
    body,
    requestSystemContext,
    requestTimestampMs,
    cfg,
    normalizedSpawned,
    agentCfg,
    thinkOverride,
    thinkOnce,
    verboseOverride,
    timeoutMs,
    sessionId,
    sessionKey,
    sessionStore,
    storePath,
    isNewSession,
    persistedThinking,
    persistedVerbose,
    expectedSessionId,
    sessionAgentId,
    outboundSession,
    workspaceDir,
    agentDir,
    runId,
    acpManager,
    acpResolution,
    modelDirective,
    harnessThink,
    isDirectiveOnly,
  } = prepared;
  let sessionEntry = prepared.sessionEntry;
  const sessionGenerationWriteGuard: SessionGenerationWriteGuard = {
    expectedSessionId,
  };
  let sessionFile = "";
  let passthroughGeneration: {
    sessionKey: string;
    sessionStore: Record<string, SessionEntry>;
    sessionEntry: SessionEntry;
  } | null = null;
  let passthroughGenerationInvalidated = false;
  const assertCurrentPassthroughGeneration = async (): Promise<void> => {
    if (!passthroughGeneration) {
      return;
    }
    try {
      await ensurePassthroughGenerationForDispatch({
        sessionKey: passthroughGeneration.sessionKey,
        sessionId,
        sessionAgentId,
        storePath,
        sessionFile,
        sessionEntry: sessionEntry ?? passthroughGeneration.sessionEntry,
      });
    } catch (error) {
      passthroughGenerationInvalidated = true;
      throw error;
    }
  };
  const resolvedModelDirective =
    modelDirective.hasDirective && modelDirective.rawModel
      ? resolveModelRefFromString({
          raw: modelDirective.rawModel,
          cfg,
        })
      : undefined;
  let modelDirectiveRefused = false;

  try {
    if (opts.deliver === true) {
      const sendPolicy = resolveSendPolicy({
        cfg,
        entry: sessionEntry,
        sessionKey,
        channel: sessionEntry?.channel,
        chatType: sessionEntry?.chatType,
      });
      if (sendPolicy === "deny") {
        throw new Error("send blocked by session policy");
      }
    }

    if (acpResolution?.kind === "stale") {
      throw acpResolution.error;
    }

    if (
      sessionAgentId === "passthrough" &&
      sessionKey?.startsWith("agent:passthrough:") === true &&
      sessionStore &&
      sessionEntry
    ) {
      const claimed = await resolveSessionTranscriptFile({
        sessionId,
        sessionKey,
        sessionStore,
        storePath,
        sessionEntry,
        agentId: sessionAgentId,
        threadId: opts.threadId,
        expectedSessionId: sessionGenerationWriteGuard.expectedSessionId,
        commit: (current) => {
          if (!current.sessionFile) {
            throw new Error("passthrough transcript path disappeared during generation claim");
          }
          establishPassthroughSessionGenerationIdentity({
            sessionKey,
            sessionId,
            expectedSessionId: sessionGenerationWriteGuard.expectedSessionId,
            agentId: sessionAgentId,
            storePath,
            sessionFile: current.sessionFile,
            sessionEntry: current,
          });
        },
      });
      sessionFile = claimed.sessionFile;
      sessionEntry = claimed.sessionEntry;
      if (!sessionEntry) {
        throw new Error("passthrough generation disappeared after identity publication");
      }
      sessionGenerationWriteGuard.expectedSessionId = sessionId;
      passthroughGeneration = { sessionKey, sessionStore, sessionEntry };
    }

    // A harness chat's `/model` is its harness's (below), and Arc's context window says nothing about the harness's.
    if (resolvedModelDirective && sessionKey && acpResolution?.kind !== "ready") {
      // A session id the caller chose may have no row yet; the writes below make one, so its pick is asked about too.
      const rowOfPick: SessionEntry = sessionEntry ?? {
        sessionId,
        playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
        updatedAt: Date.now(),
      };
      // Both windows by provider plus id, as the chat directive's fit check
      // reads them (#589): the same id can have a different window on each
      // provider, and a bare read could judge a thread to fit a model it does not.
      const currentModel =
        resolveSessionActiveModelCandidate(rowOfPick) ??
        (rowOfPick.modelOverride
          ? { provider: rowOfPick.providerOverride, model: rowOfPick.modelOverride }
          : undefined);
      const fitCheck = assertSessionFitsCandidateModel({
        entry: rowOfPick,
        candidateProvider: resolvedModelDirective.ref.provider,
        candidateModel: resolvedModelDirective.ref.model,
        candidateContextWindow: resolveContextTokensForModel({
          cfg,
          provider: resolvedModelDirective.ref.provider,
          model: resolvedModelDirective.ref.model,
          allowAsyncLoad: false,
        }),
        currentContextWindow: currentModel
          ? resolveContextTokensForModel({
              cfg,
              provider: currentModel.provider,
              model: currentModel.model,
              allowAsyncLoad: false,
            })
          : undefined,
      });
      // Asked first, as the chat's directives ask it: an ignored model, a switched-off provider, one that can't chat.
      const pickRefusal = resolveModelPickRefusal(resolvedModelDirective.ref);
      // Then a model this chat's account pool can't run: the next turn would answer on another one.
      const refusal =
        (pickRefusal
          ? refusedPinAnswer(pickRefusal, {
              forOwner: opts.senderIsOwner === true,
              sessionKey,
              ...(rowOfPick.chatType ? { chatType: rowOfPick.chatType } : {}),
            }).refusal
          : undefined) ??
        resolveModelPoolRefusal({
          cfg,
          entry: rowOfPick,
          sessionKey,
          store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
          pool: resolvePoolOfSessionRow({ entry: rowOfPick, sessionKey, agentId: sessionAgentId }),
          pick: {
            provider: resolvedModelDirective.ref.provider,
            model: resolvedModelDirective.ref.model,
            ...(modelDirective.rawProfile ? { profileId: modelDirective.rawProfile } : {}),
          },
        }) ??
        (fitCheck.ok ? undefined : fitCheck.refusal);
      if (refusal) {
        const appended = await appendModelFitRefusalSystemEntry({
          sessionKey,
          refusal,
          idempotencyKey: `${runId}:model-refused:${refusal.candidate}`,
          sessionEntry: rowOfPick,
          ...(storePath ? { storePath } : {}),
          agentId: sessionAgentId,
          beforeTranscriptWrite: passthroughGeneration ? assertCurrentPassthroughGeneration : undefined,
        });
        if (!appended.ok) {
          throw new Error(`Failed to persist model refusal: ${appended.error}`);
        }
        modelDirectiveRefused = true;
      }
    }

    // Directive-only turn (e.g. "/model anthropic/claude-sonnet-4-6" with no
    // other text): apply the override(s) to the session entry and return
    // without invoking the LLM. Sending the raw directive to the new model as
    // a user prompt would cost a full bootstrap + reply on a cold cache for no
    // user value.
    if (isDirectiveOnly) {
      const startedAt = Date.now();
      if (sessionKey) {
        registerAgentRunContext(runId, { sessionKey });
      }
      emitAgentEvent({
        runId,
        stream: "lifecycle",
        data: { phase: "start", startedAt },
      });

      // A chat on a coding harness: `/model` and `/think` take the picker's check and write
      // (`directive-handling.harness-model.ts`), never Arc's pin by its routing or its own thinking level, which the
      // harness would not read. An agent's message meets the operator's rules on models kept out of automatic use there.
      const fromOperator = isOperatorsOwnMessage(opts);
      const harnessForOwner = opts.senderIsOwner === true || fromOperator;
      const isGroupTurn = Boolean(opts.groupId || opts.runContext?.groupId);
      const harnessDm = sessionKey ? externalDirectChatOf(sessionKey) : undefined;
      const harnessUnownedLocalDm =
        !harnessForOwner &&
        !isGroupTurn &&
        sessionEntry?.chatType !== "group" &&
        sessionEntry?.chatType !== "channel" &&
        !sessionSandboxedOrUnknown({ cfg, sessionKey, sessionId }) &&
        !isAgentJailed(sessionAgentId, { sessionKey }) &&
        !chatIsHosted({ sessionKey }) &&
        !ownerAllowFromConfigured(cfg.commands?.ownerAllowFrom) &&
        Boolean(harnessDm && channelCanAnswerAsOperator(harnessDm.channel) && !isOpenChannelDm(cfg, harnessDm));
      const hideHarnessAccount =
        !harnessUnownedLocalDm &&
        (isGroupTurn ||
          chatIsHosted({ sessionKey }) ||
          Boolean(sessionKey && isSoftwareSessionKey(sessionKey)) ||
          shouldHideAccount({
            forOwner: harnessForOwner,
            sessionKey: sessionKey ?? "",
            isGroup: isGroupTurn,
            chatType: sessionEntry?.chatType,
          }));
      const harnessModelReply =
        acpResolution?.kind === "ready" && sessionKey && (modelDirective.hasDirective || harnessThink?.hasDirective)
          ? await maybeHandleHarnessModelDirective({
              cfg,
              sessionKey,
              sessionEntry,
              sessionStore: sessionStore ?? {},
              ...(storePath ? { storePath } : {}),
              directives: {
                hasModelDirective: modelDirective.hasDirective,
                ...(modelDirective.rawModel ? { rawModelDirective: modelDirective.rawModel } : {}),
                ...(modelDirective.rawProfile ? { rawModelProfile: modelDirective.rawProfile } : {}),
                hasThinkDirective: harnessThink?.hasDirective === true,
                ...(harnessThink?.rawLevel ? { rawThinkLevel: harnessThink.rawLevel } : {}),
              },
              ...(opts.senderIsOwner === true || opts.inputProvenance?.kind === "external_user"
                ? {}
                : { initiatedBy: "agent" as const }),
              fromOperator,
              ...(hideHarnessAccount ? { hideAccount: true } : {}),
            })
          : undefined;
      if (harnessModelReply) {
        emitAgentEvent({
          runId,
          stream: "lifecycle",
          data: { phase: "end", startedAt, endedAt: Date.now(), aborted: false },
        });
        return await deliverAgentCommandResult({
          cfg,
          deps,
          runtime,
          opts,
          outboundSession,
          sessionEntry,
          result: {
            payloads: [harnessModelReply],
            meta: { durationMs: Date.now() - startedAt, aborted: false },
          } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>,
          payloads: [harnessModelReply],
        });
      }

      if (sessionStore && sessionKey) {
        const baseEntry = sessionStore[sessionKey] ?? sessionEntry ?? { sessionId, updatedAt: Date.now() };
        const next: SessionEntry = { ...baseEntry, sessionId, updatedAt: Date.now() };
        if (thinkOverride) {
          next.thinkingLevel = thinkOverride;
        }
        applyVerboseOverride(next, verboseOverride);
        if (resolvedModelDirective && !modelDirectiveRefused) {
          applyModelOverrideToSessionEntry({
            entry: next,
            selection: {
              provider: resolvedModelDirective.ref.provider,
              model: resolvedModelDirective.ref.model,
            },
            profileOverride: modelDirective.rawProfile,
          });
        }
        await persistSessionEntry({
          sessionStore,
          sessionKey,
          storePath,
          entry: next,
          generationGuard: sessionGenerationWriteGuard,
        });
        sessionEntry = next;
      }

      emitAgentEvent({
        runId,
        stream: "lifecycle",
        data: { phase: "end", startedAt, endedAt: Date.now(), aborted: false },
      });

      const directiveResult = {
        payloads: [],
        meta: {
          durationMs: Date.now() - startedAt,
          aborted: false,
        },
      } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>;
      return await deliverAgentCommandResult({
        cfg,
        deps,
        runtime,
        opts,
        outboundSession,
        sessionEntry,
        result: directiveResult,
        payloads: [],
      });
    }

    if (acpResolution?.kind === "ready" && sessionKey) {
      assertEngramEmbeddedRuntime({ agentId: sessionAgentId, runtime: "acp" });
      // A typed system entry (a lock granted or timed out, a timer) is the
      // harness's prompt, tagged as Player One's notice and written as the
      // system row it is (`acp/harness-system-notice.ts`). Live voice is not:
      // a harness has no voice.
      const systemEntries = opts.inputSystemEntries ?? (opts.inputSystemEntry ? [opts.inputSystemEntry] : undefined);
      const systemEntryRefusal = systemEntries ? harnessSystemEntryRefusal(systemEntries) : undefined;
      if (systemEntryRefusal) {
        throw new Error(systemEntryRefusal);
      }
      // A harness its manager halted takes no notice until the manager's next
      // message lifts the halt: an embedded agent reads the stop in its own
      // history, a harness never sees it, so a lock or a timer would set it
      // working again. Asked when the turn takes the session, since a notice
      // may have waited behind the turn the halt cut.
      //
      // The heartbeat's resume (`gateway/harness-heartbeat.ts`) is asked again
      // here too: it was queued for a session that was cut off, and a turn
      // that ran since, its manager's message or boot's own resume, means it
      // no longer is. Run then, it would be a second resume on top of the first.
      //
      // A chat in the Trash takes no turn at all, a message or a notice: its
      // harness was ended with the move (`gateway/chat-work-end.ts`), and a turn
      // that reached the session after it, sent just before or delivered from
      // the input queue later, would start it again in a chat nobody sees. A
      // restored chat is out of the Trash, so its next message runs.
      let turnSkipped = false;
      const inTrash = () => {
        try {
          return isChatGenerationTrashed(sessionKey, sessionId);
        } catch {
          return false;
        }
      };
      const resumeStillDue = (resumeOf: HarnessResumeOf) => {
        // The row as it is now, not as this command first read it.
        const now = acpManager.resolveSession({ cfg, sessionKey });
        return harnessResumeStillDue(resumeOf, now.kind === "ready" ? now.meta : undefined);
      };
      const skipTurn = () => {
        const resumeOf = systemEntries?.map((entry) => harnessResumeOf(entry.data)).find(Boolean);
        let staleLockGrant = false;
        if (systemEntries) {
          const nowMs = Date.now();
          for (const entry of systemEntries) {
            const claimId = lockGrantClaimIdFromEntry(entry);
            if (!claimId) {
              continue;
            }
            if (!isLockClaimHeld(claimId, nowMs)) {
              staleLockGrant = true;
              break;
            }
          }
        }
        const reason = inTrash()
          ? "trashed"
          : !systemEntries
            ? undefined
            : isSessionHalted(sessionKey)
              ? "halted"
              : resumeOf && !resumeStillDue(resumeOf)
                ? "overtaken"
                : staleLockGrant
                  ? "stale-lock-grant"
                  : undefined;
        turnSkipped = reason !== undefined;
        if (reason) {
          const evt = systemEntries ? "harness-notice-skipped" : "harness-turn-skipped";
          log.info(`evt=${evt} reason=${reason} session=${sessionKey}`);
        }
        return turnSkipped;
      };
      const startedAt = Date.now();
      let acpTurnStarted = false;
      let lifecycleStartEmitted = false;
      const markAcpTurnStarted = () => {
        if (acpTurnStarted) {
          return;
        }
        acpTurnStarted = true;
        opts.onTurnStarted?.();
      };
      const emitStartOnce = () => {
        if (lifecycleStartEmitted) {
          return;
        }
        lifecycleStartEmitted = true;
        emitAgentEvent({
          runId,
          stream: "lifecycle",
          data: {
            phase: "start",
            startedAt,
          },
        });
      };
      if (!acpTurnStarted && opts.withdrawSignal?.aborted && !opts.abortSignal?.aborted) {
        const withdrawal = new CommandLaneWithdrawnError(`session:${sessionKey}`);
        if (
          !opts.engramAdmission &&
          isTurnGivenBack({
            failure: withdrawal,
            started: false,
            stopped: false,
            withdrawnForOperator: true,
            sessionKey,
            clientMessageId: opts.clientMessageId,
          })
        ) {
          throw new TurnGivenBackError(withdrawal);
        }
      }
      registerAgentRunContext(runId, {
        sessionKey,
        beforeTranscriptWrite: passthroughGeneration ? assertCurrentPassthroughGeneration : undefined,
      });

      // The turn is written as it runs (acp-turn-transcript.ts): its user
      // message now, its thinking, tool calls and results as the harness
      // reports them, its last text at the end.
      const turnTranscript = createAcpTurnTranscriptWriter({
        runId,
        sessionId,
        sessionKey,
        sessionEntry,
        sessionStore,
        storePath,
        sessionAgentId,
        threadId: opts.threadId,
        sessionCwd: resolveAcpSessionCwd(acpResolution.meta) ?? workspaceDir,
        clientMessageId: opts.clientMessageId,
        uiResponse: opts.uiResponse,
        inputProvenance: opts.inputProvenance,
        teamChat: opts.teamChat,
        expectedSessionId,
        userText: opts.message ?? body,
        ...(systemEntries ? { systemEntries } : {}),
        turnModel: async () => {
          const now = acpManager.resolveSession({ cfg, sessionKey });
          return await harnessTurnModel({
            cfg,
            sessionKey,
            meta: now.kind === "ready" ? now.meta : undefined,
          });
        },
      });
      let stopReason: string | undefined;
      let turnCancelled = false;
      // The sender of a newer prompt that cut this turn short (cancel and send).
      let supersededBy: string | undefined;
      // A teammate's message to this harness is answered only if the harness
      // sends an answer itself, with `teammate` on its session MCP, as any agent
      // does (Frank, 21 Nov: "there should be no auto reply ofc, agents decide
      // who they reply to"). While its turn runs, the message's chain is held
      // for the session, so that send counts as the exchange's next hop
      // (`sessions/team-chat-turn-chain.ts`).
      let releaseTurnChain: (() => void) | undefined;
      // A restart's resume tells the harness's manager how it ended, as the
      // turn it replaces would have (acp-restart-relay.ts).
      let restartRelay: { dispose: () => void } | undefined;
      // A queued message's user row is written when the turn takes the session, so the chat shows it at once, but
      // the harness reads it only once the turn has a seat and its prompt goes. Until then its queue row carries a
      // not-yet-sent mark, and the queue does not take the transcript row as delivery (`markHarnessPromptPending`):
      // a restart in the seat wait runs the message again, once, instead of settling it unread.
      const harnessPrompt = createHarnessPromptMark({
        sessionKey,
        clientMessageId: systemEntries ? undefined : opts.clientMessageId,
      });
      let promptSent = false;
      harnessPrompt.set();
      try {
        const dispatchPolicyError = resolveAcpDispatchPolicyError(cfg);
        if (dispatchPolicyError) {
          throw dispatchPolicyError;
        }
        const acpAgent = normalizeAgentId(acpResolution.meta.agent || resolveAgentIdFromSessionKey(sessionKey));
        const agentPolicyError = resolveAcpAgentPolicyError(cfg, acpAgent);
        if (agentPolicyError) {
          throw agentPolicyError;
        }
        // Where this turn came from, read as an embedded run reads its own,
        // refused when it is from outside, and held while the turn runs for
        // the tools its session MCP serves (`acp/control-plane/harness-turn-origin.ts`).
        const turnOrigin = readTurnOrigin({
          sessionKey,
          inputProvenance: opts.inputProvenance,
          ...(systemEntries ? { inputSystemEntries: systemEntries } : {}),
          trigger: "user",
          senderIsOwner: opts.senderIsOwner,
          ownerAuthoritySource: opts.ownerAuthoritySource,
          messageChannel: opts.replyChannel ?? opts.channel,
        });
        const outsideRefusal = harnessTurnOutsideRefusal(sessionKey, turnOrigin, opts.inputProvenance);
        if (outsideRefusal) {
          throw new Error(outsideRefusal);
        }
        // A scheduled job's turn (a timer's callback, its run's message) drives it only on a maker who could start it.
        const scheduledRefusal = await scheduledHarnessTurnRefusal({
          sessionKey,
          origin: turnOrigin,
          inputProvenance: opts.inputProvenance,
          systemEntries,
          cfg,
        });
        if (scheduledRefusal) {
          throw new Error(scheduledRefusal);
        }
        // An account whose "Let my agents use it" switch is off takes only a person's own chat (A-1127-11).
        // A restart's resume of a turn that was a person's own chat keeps that verdict: the row recorded it as the
        // turn started (`SessionAcpMeta.ownChatTurn`).
        const resumesOwnChatTurn =
          acpResolution.meta.ownChatTurn === true &&
          (systemEntries?.length ?? 0) > 0 &&
          (systemEntries ?? []).every((entry) => entry.type === GATEWAY_RESTART_ENTRY);
        const turnEntry = {
          ...(opts.inputProvenance ? { inputProvenance: opts.inputProvenance } : {}),
          ...(systemEntries ? { systemEntries } : {}),
          ...(resumesOwnChatTurn ? { resumesOwnChatTurn } : {}),
        };
        const personsOwnChat = isPersonsOwnChatTurn(turnOrigin, turnEntry);
        // What the turn is for the accounts its harness's pool may use (unattended, from outside; T-1206).
        const useContext = withTurnPool(
          turnUseContext(withSessionPassOnMark(turnOrigin, sessionKey), {
            ...turnEntry,
            trigger: "user",
          }),
          sessionKey,
        );
        opts.onTurnUseContext?.(useContext);
        const agentUseRefusal = await harnessAgentUseRefusal({
          sessionKey,
          origin: turnOrigin,
          ...turnEntry,
        });
        if (agentUseRefusal) {
          throw new Error(agentUseRefusal);
        }
        if (!acpTurnStarted && opts.withdrawSignal?.aborted && !opts.abortSignal?.aborted) {
          throw new CommandLaneWithdrawnError(`session:${sessionKey}`);
        }

        // A teammate's message with its reply route, the manager's tagged as
        // its manager's, anyone else's as sent: the one builder a steered
        // message uses too (`acp/harness-input-text.ts`).
        const acpPrompt = systemEntries
          ? buildHarnessSystemNoticeText(systemEntries)
          : buildHarnessInputText({
              body,
              sessionEntry,
              sessionAgentId,
              sessionKey,
              ...(opts.teamChat ? { teamChat: opts.teamChat } : {}),
              ...(opts.inputProvenance ? { inputProvenance: opts.inputProvenance } : {}),
              startsTurn: { sessionKey },
            });
        // A lock passed on while it could not be reached is said here: it reads no entry of its own chat.
        const lockNote = readHarnessLockNote(sessionKey, systemEntries ? false : (opts.clientMessageId ?? true));
        const timedPrompt = buildAgentTurnPromptWithTimeContext({
          requestSystemContext,
          prompt: lockNote.withNote(acpPrompt),
          requestTimestampMs,
          replyTimestampMs: Date.now(),
          forceReplyTimestamp: isNewSession,
          timeZone: operatorTimeZoneForTurn({
            agentId: sessionAgentId,
            sessionKey,
            telephonyTurn: isTelephonyRoutingScope(opts.runContext?.routing?.scope),
            senderIsOwner: opts.senderIsOwner,
          }),
        });
        const shareTakeIn = personsOwnChat && !systemEntries ? shareFilesHooks().readHarnessTakeIn(sessionKey) : null;
        if (systemEntries?.some((entry) => entry.type === "gateway-restart")) {
          try {
            const { startHarnessRestartRelay } = await import("../agents/acp-restart-relay.js");
            restartRelay = startHarnessRestartRelay({
              runId,
              sessionKey,
              entry: sessionEntry,
              agentId: acpAgent,
              systemEntries,
            });
          } catch (relayError) {
            // The manager loses the word, never the turn.
            log.warn(`ACP restart relay unavailable for ${sessionKey}: ${String(relayError)}`);
          }
          if (
            !inTrash() &&
            !isSessionHalted(sessionKey) &&
            systemEntries.some((entry) => entry.type === "gateway-restart" && entry.data?.resumedBy !== "reset") &&
            acpResolution.meta.mode === "persistent" &&
            resolveRuntimeResumeSessionId(resolveSessionIdentityFromMeta(acpResolution.meta)) === undefined
          ) {
            if (acpResolution.meta.state === "running") {
              const of = { kind: "orphan" as const, since: acpResolution.meta.lastActivityAt };
              await acpManager.giveUpCutOff?.({ cfg, sessionKey, of });
            }
            throw new AcpRuntimeError(
              "ACP_SESSION_INIT_FAILED",
              `${RESTART_BEFORE_SESSION_LEAD}, so it may never have got the message above, and nothing was resumed. If there is no work on it, send it again.`,
            );
          }
        }
        // Who this prompt is from, for a turn of the harness it cuts short:
        // the operator typing in the chat, or the session whose message it is.
        const sentBy = harnessPromptSender(opts);
        const turnRequestedAt = Date.now();
        const harnessNoteTag = opts.inputProvenance?.sourceChannel === "in-app" ? "inbox-reply" : "attachment-status";
        const inboxReplyNote = opts.harnessReplyNote?.trim()
          ? `${buildHarnessSystemNoticeMarker(harnessNoteTag)}\n\n${opts.harnessReplyNote.trim()}`
          : undefined;
        await acpManager.runTurn(
          withHarnessTurnOrigin(
            {
              cfg,
              sessionKey,
              text: [inboxReplyNote, timedPrompt, shareTakeIn?.note].filter(Boolean).join("\n\n"),
              // A notice waits for a running turn rather than cutting it, as a
              // `wake` takes an agent's next turn: what the harness was given to
              // do, by its manager or the operator, outranks the news.
              mode: systemEntries ? "steer" : "prompt",
              requestId: runId,
              signal: opts.abortSignal,
              ...(opts.withdrawSignal ? { withdrawSignal: opts.withdrawSignal } : {}),
              ...(sentBy ? { sentBy } : {}),
              // A queued message cuts only a turn older than itself (`AcpRunTurnInput.queuedAt`).
              ...(opts.queuedAt !== undefined ? { queuedAt: opts.queuedAt } : {}),
              // A message steered into this turn is written by this turn's writer, in place.
              onSteered: (row) => turnTranscript.writeSteered(row),
              skipTurn,
              onEvent: (event) => {
                markAcpTurnStarted();
                emitStartOnce();
                if (event.type === "done") {
                  stopReason = event.stopReason;
                }
                turnTranscript.onEvent(event);
              },
              onTurnStart: () => {
                markAcpTurnStarted();
                emitStartOnce();
                const incoming = opts.teamChat?.record.direction === "incoming" ? opts.teamChat.record : undefined;
                // Its waking message's chain: a teammate's, else a harness's report to this harness (one a harness
                // started, `InputProvenance.chain`), or the one its start queued for its first task
                // (`startHarnessTeammate`), whichever is further.
                releaseTurnChain = holdTeamChatTurnChain(
                  sessionKey,
                  furtherTeamChatChain(
                    incoming?.chain ?? opts.inputProvenance?.chain,
                    takeQueuedTeamChatChain(sessionKey),
                  ),
                );
                return turnTranscript.start();
              },
              // Taken off just before the prompt goes, not after: a crash in between then loses the message (a few
              // milliseconds, as before this mark), where taking it off after could deliver it twice.
              onPromptSending: async () => {
                // Once `session/prompt` leaves Arc for an out-of-process coding
                // harness, Arc cannot guarantee zero side effects if the pipe
                // or process fails mid-prompt, so the queue must not rerun it.
                promptSent = true;
                noteAgentRunWorkStarted(runId, "unobservable");
                harnessPrompt.sent();
                await lockNote.sent();
                await shareTakeIn?.sent();
              },
              onTurnSettled: ({ failed, cancelled, supersededBy: cutBy }) => {
                // A turn cut short on purpose (a newer message, Stop) is not an
                // answer, and the harness may report its end or a failure as it
                // stops: the sender hears from the turn that replaced it.
                if (cancelled) {
                  turnCancelled = true;
                  supersededBy = cutBy;
                  restartRelay?.dispose();
                }
                releaseTurnChain?.();
                return turnTranscript.settle({
                  interrupted: failed || cancelled || stopReason === "cancelled",
                  failed: failed || turnSkipped,
                });
              },
            },
            turnOrigin,
            { personsOwnChat, useContext },
          ),
        );
        sessionEntry = turnTranscript.sessionEntry;
        // The harness itself reported a cancelled turn. A skipped notice took
        // no turn: its manager halted the harness and needs no word of the
        // resume, or another turn got there first and has its own relay.
        if (stopReason === "cancelled" || turnSkipped) {
          restartRelay?.dispose();
        }
        // A turn that ends with nothing to read, and was not stopped on purpose,
        // is a failure the chat says so: a blank turn left the operator's next
        // messages looking dead (Codex chat on mai, 2026-11-13).
        // Input from another session (team-chat info messages, session sends,
        // harness reports) is exempt: Arc's team-chat guidance tells the harness
        // to stay silent when no reply is needed, so an empty turn is a normal
        // quiet end rather than a failed run (T-1203).
        const turnHasOutput = turnTranscript.hasOutput();
        const quietEnd =
          stopReason !== "cancelled" &&
          !turnCancelled &&
          !turnSkipped &&
          opts.abortSignal?.aborted !== true &&
          !isToolsLoadContinuationInputProvenance(opts.inputProvenance) &&
          !turnHasOutput;
        const fromAnotherSession =
          isReceivedSessionMessage(opts.inputProvenance) || opts.teamChat?.record.direction === "incoming";
        if (quietEnd && !fromAnotherSession) {
          throw new AcpRuntimeError(
            "ACP_TURN_FAILED",
            `${acpAgent} finished the turn without replying or running any step. Send your message again.`,
          );
        }
        if (turnHasOutput) {
          void import("../acp/harness-held-notice.js")
            .then(({ noteHarnessTurnOutput }) => noteHarnessTurnOutput(sessionKey))
            .catch(() => undefined);
        } else if (quietEnd && !systemEntries) {
          // Its own chat ends it quietly, as above, but a wedged harness ends every turn this way while each sender
          // holds an "accepted" receipt: the sender is told, and after a few in a row the harness's lead
          // (`acp/harness-held-notice.ts`).
          const empty = {
            sessionKey,
            runId,
            entry: turnTranscript.sessionEntry ?? sessionEntry,
            ...(opts.inputProvenance ? { inputProvenance: opts.inputProvenance } : {}),
            ...(opts.teamChat ? { teamChat: opts.teamChat } : {}),
            ...(stopReason ? { stopReason } : {}),
            durationMs: Date.now() - turnRequestedAt,
          };
          void import("../acp/harness-held-notice.js")
            .then(({ tellOfEmptyHarnessTurn }) => tellOfEmptyHarnessTurn(empty))
            .catch(() => undefined);
        }
      } catch (error) {
        if (
          !opts.engramAdmission &&
          isTurnGivenBack({
            failure: error,
            started: acpTurnStarted,
            stopped: opts.abortSignal?.aborted === true,
            withdrawnForOperator: opts.withdrawSignal?.aborted === true,
            sessionKey,
            clientMessageId: opts.clientMessageId,
          })
        ) {
          harnessPrompt.settle();
          restartRelay?.dispose();
          releaseTurnChain?.();
          throw new TurnGivenBackError(error);
        }
        const isStopped = opts.abortSignal?.aborted === true;
        // Keep the unsent mark when a queued message failed before the prompt went, so the queue retries it instead of
        // treating the user row written at `onTurnStart` as delivery. Once `onPromptSending` ran, the mark is already off.
        if (!(!promptSent && opts.sessionInputDispatch === true && !isStopped)) {
          harnessPrompt.settle();
        }
        // A turn that failed before it settled holds no chain past its end.
        releaseTurnChain?.();
        const rawAcpError = toAcpRuntimeError({
          error,
          fallbackCode: "ACP_TURN_FAILED",
          fallbackMessage: "ACP turn failed before completion.",
        });
        const acpError =
          !rawAcpError.failoverReason && isModelFallbackFailureError(error)
            ? new AcpRuntimeError(rawAcpError.code, rawAcpError.message, {
                cause: error,
                failoverReason: error.presentation.reason,
              })
            : rawAcpError;
        // What the harness did before it failed or was stopped is written by the
        // turn's settled hook; a turn that never took the session wrote nothing.
        sessionEntry = turnTranscript.sessionEntry;
        // A system turn has no user message to keep: the queue that delivered
        // it tries it again, as for an embedded run.
        if (!turnTranscript.wroteUserTurn && !systemEntries) {
          try {
            const resolved = await resolveSessionTranscriptFile({
              sessionId,
              sessionKey,
              sessionEntry,
              sessionStore,
              storePath,
              agentId: sessionAgentId,
              threadId: opts.threadId,
              expectedSessionId,
            });
            sessionEntry = resolved.sessionEntry;
            // Before `onPromptSending`, a queued input stays out of the transcript so the queue retries it; once the
            // prompt went, `workStarted` records it and prevents any replay.
            await persistFailedUserTurn({
              sessionFile: resolved.sessionFile,
              sessionId,
              sessionKey,
              sessionAgentId,
              playerOneSessionVersion: sessionEntry?.playerOneSessionVersion,
              message: opts.message ?? body,
              images: opts.images,
              clientMessageId: opts.clientMessageId,
              uiResponse: opts.uiResponse,
              inputProvenance: opts.inputProvenance,
              teamChat: opts.teamChat,
              idempotencyKey: runId,
              ...(promptSent ? { workStarted: true } : { failure: error }),
              ...(opts.sessionInputDispatch ? { sessionInputDispatch: true } : {}),
              ...(isStopped ? { stopped: true } : {}),
            });
          } catch (persistError) {
            log.warn(`failed to persist ACP user turn before terminal event: ${String(persistError)}`);
          }
        }
        // A turn that failed held (its own session could not be resumed) or stopped because Player One's MCP never
        // attached is told to the message's sender and the harness's lead, who would otherwise hear nothing
        // (`acp/harness-held-notice.ts`).
        if (acpError.message.startsWith(RESUME_HELD_LEAD) || isArcMcpMissingMessage(acpError.message)) {
          void import("../acp/harness-held-notice.js")
            .then(({ tellOfHeldHarnessTurn }) =>
              tellOfHeldHarnessTurn({
                sessionKey,
                runId,
                entry: sessionEntry,
                ...(opts.inputProvenance ? { inputProvenance: opts.inputProvenance } : {}),
                ...(opts.teamChat ? { teamChat: opts.teamChat } : {}),
                ...(systemEntries ? { systemEntryTypes: systemEntries.map((entry) => entry.type) } : {}),
                message: acpError.message,
              }),
            )
            .catch(() => undefined);
        }
        const errorCode = runErrorCode(acpError);
        emitStartOnce();
        emitAgentEvent({
          runId,
          stream: "lifecycle",
          data: {
            phase: "error",
            error: acpError.message,
            ...(hasGatewayDrainingCause(error) ? { aborted: true } : {}),
            // The harness client's own words for a mid-turn end, which the lead's notice carries.
            ...(acpError.endReason ? { harnessEndReason: acpError.endReason } : {}),
            ...(acpError.failoverReason ? { failoverReason: acpError.failoverReason } : {}),
            ...(errorCode ? { errorCode } : {}),
            endedAt: Date.now(),
          },
        });
        throw acpError;
      }

      // A turn that ended without its prompt going (skipped, or cut as it waited) leaves no mark past its end.
      harnessPrompt.settle();
      const finalText = turnTranscript.finalText();

      // A turn cut short on purpose (a stop, a newer message, its chat moved
      // to the Trash), or one that never ran, is no answer: its end says so,
      // and the spawn's relay, which watches it from another module, does not
      // tell its manager it completed.
      const cutShort = turnCancelled || turnSkipped || stopReason === "cancelled";
      // And who cut it, when the end can name them: the operator's Stop, or a
      // newer message from the operator or another session. The manager that
      // gave the turn its task is woken with a short notice of it, unless it
      // cut the turn itself (`gateway/session-end-notices.ts`). A halt, the
      // Trash and the gateway name nobody here: they tell their own story.
      const cutBy = cutShort && !turnSkipped ? harnessTurnCut({ supersededBy, signal: opts.abortSignal }) : undefined;
      emitStartOnce();
      emitAgentEvent({
        runId,
        stream: "lifecycle",
        data: {
          phase: "end",
          endedAt: Date.now(),
          ...(cutShort ? { [CUT_SHORT_LIFECYCLE_FIELD]: true } : {}),
          ...(cutBy ? { [TURN_CUT_LIFECYCLE_FIELD]: cutBy } : {}),
        },
      });

      const normalizedFinalPayload = normalizeReplyPayload({
        text: finalText,
      });
      const payloads = normalizedFinalPayload ? [normalizedFinalPayload] : [];
      const result = {
        payloads,
        meta: {
          durationMs: Date.now() - startedAt,
          aborted: opts.abortSignal?.aborted === true,
          stopReason,
        },
      };

      return await deliverAgentCommandResult({
        cfg,
        deps,
        runtime,
        opts,
        outboundSession,
        sessionEntry,
        result,
        payloads,
      });
    }

    // The session-level inputs of the thinking ladder (canon/thinking-precedence.ts).
    // A telephone turn carries nothing of its own here: it thinks as routing
    // and the chat's settings say, like every other turn (operator ruling,
    // 2026-09-05). The level itself is resolved per attempt, once the model
    // being tried is known (thinkingFor, below).
    const sessionLevelThinking = thinkOnce ?? thinkOverride ?? persistedThinking;
    const resolvedVerboseLevel =
      verboseOverride ?? persistedVerbose ?? (agentCfg?.verboseDefault as VerboseLevel | undefined);

    if (sessionKey) {
      const recoveryDeliveryChannel = resolveGatewayMessageChannel(opts.replyChannel ?? opts.channel);
      const recoveryDeliveryTo = opts.replyTo ?? opts.to;
      const recoveryDeliveryAccountId = opts.replyAccountId ?? opts.accountId;
      registerAgentRunContext(runId, {
        sessionKey,
        beforeTranscriptWrite: passthroughGeneration ? assertCurrentPassthroughGeneration : undefined,
        verboseLevel: resolvedVerboseLevel,
        ...(opts.inputSystemEntry ? { inputSystemEntry: opts.inputSystemEntry } : {}),
        delivery: {
          deliver: opts.deliver === true,
          ...(recoveryDeliveryChannel ? { channel: recoveryDeliveryChannel } : {}),
          ...(recoveryDeliveryAccountId ? { accountId: recoveryDeliveryAccountId } : {}),
          ...(recoveryDeliveryTo ? { to: recoveryDeliveryTo } : {}),
          ...(opts.threadId !== undefined ? { threadId: opts.threadId } : {}),
          ...(opts.groupId ? { groupId: opts.groupId } : {}),
          ...(opts.groupChannel ? { groupChannel: opts.groupChannel } : {}),
          ...(opts.groupSpace ? { groupSpace: opts.groupSpace } : {}),
        },
      });
    }

    const { skillsSnapshot, needsPersistence: needsSkillsSnapshot } = resolveAgentSkillsSnapshotForRun({
      agentId: sessionAgentId,
      resolveOrdinarySnapshot: () => {
        // A snapshot older than the skills version is stale: skill changes
        // (catalog sweeps, write paths, watchers) bump the version, and this
        // comparison is what lets stale snapshots self-invalidate instead of
        // relying on the plugin's former boot-time clear-every-session sweep.
        // The project is the other half of the key (#657): a project change
        // moves which library the snapshot must be built from while every
        // workspace version stays put. Same predicate as session-updates.ts.
        const projectSkills = resolveSessionProjectSkillsContext({
          cfg,
          sessionKey,
          agentId: sessionAgentId,
        });
        // And a change inside a project's library moves that project's own
        // version, which only sessions with it in scope read (#854).
        const skillsSnapshotVersion = getSkillsSnapshotVersion(workspaceDir, projectSkills?.scope.ids);
        const staleSnapshot = isSkillsSnapshotStale({
          snapshot: sessionEntry?.skillsSnapshot,
          snapshotVersion: skillsSnapshotVersion,
          projectId: projectSkills?.scope.key,
        });
        const needsPersistence = isNewSession || !sessionEntry?.skillsSnapshot || staleSnapshot;
        const skillFilter = resolveAgentSkillsFilter(cfg, sessionAgentId);
        return {
          skillsSnapshot: needsPersistence
            ? buildWorkspaceSkillSnapshot(workspaceDir, {
                config: cfg,
                eligibility: { remote: getRemoteSkillEligibility() },
                snapshotVersion: skillsSnapshotVersion,
                skillFilter,
                projectSkillsDirs: projectSkills?.skillsDirs,
                projectId: projectSkills?.scope.key,
              })
            : sessionEntry?.skillsSnapshot,
          needsPersistence,
        };
      },
    });

    if (skillsSnapshot && sessionStore && sessionKey && needsSkillsSnapshot) {
      const current = sessionEntry ?? {
        sessionId,
        updatedAt: Date.now(),
      };
      const next: SessionEntry = {
        ...current,
        sessionId,
        updatedAt: Date.now(),
        skillsSnapshot,
      };
      await persistSessionEntry({
        sessionStore,
        sessionKey,
        storePath,
        entry: next,
        generationGuard: sessionGenerationWriteGuard,
      });
      sessionEntry = next;
    }

    // Persist explicit /command overrides to the session store when we have a key.
    if (sessionStore && sessionKey) {
      const entry = sessionStore[sessionKey] ?? sessionEntry ?? { sessionId, updatedAt: Date.now() };
      const next: SessionEntry = { ...entry, sessionId, updatedAt: Date.now() };
      if (thinkOverride) {
        next.thinkingLevel = thinkOverride;
      }
      applyVerboseOverride(next, verboseOverride);

      // Apply /model directive extracted from message text.
      if (resolvedModelDirective && !modelDirectiveRefused) {
        applyModelOverrideToSessionEntry({
          entry: next,
          selection: {
            provider: resolvedModelDirective.ref.provider,
            model: resolvedModelDirective.ref.model,
          },
          profileOverride: modelDirective.rawProfile,
        });
      }

      await persistSessionEntry({
        sessionStore,
        sessionKey,
        storePath,
        entry: next,
        generationGuard: sessionGenerationWriteGuard,
      });
      sessionEntry = next;
    }

    // Model choice comes from the Model Router: one resolveRoute call covers
    // activations (voice), per-chat routes, rules (agent/surface/task/...),
    // and the default chain. Session /model overrides are normally applied on
    // top below. A route that explicitly targets live voice temporarily wins
    // instead, while the stored chat selection remains intact for the next
    // non-voice turn. The route's fallbacks feed runWithModelFallback unchanged.
    // Job/flow context not passed explicitly can derive from the structured
    // session key. Live voice is runtime state and must be declared explicitly;
    // the permanent :voice: key alone does not mean a call is still active.
    const runContext = resolveAgentRunContext(opts);
    const messageChannel = resolveMessageChannel(runContext.messageChannel, opts.replyChannel ?? opts.channel);
    const derivedRouting = deriveRoutingContextFromSessionKey(sessionKey ?? sessionId);
    const sessionProjectId =
      runContext.routing?.projectId?.trim() ||
      (sessionKey ? routingProjectIdForSession(sessionKey, (key) => getSessionProjectId(key)) : undefined);
    const isOnboardingKickoffTurn = isOnboardingKickoffSystemEntry(opts.inputSystemEntry);
    const reportPoolRow = reportTurnPoolRow({ sessionKey, row: sessionEntry, inputProvenance: opts.inputProvenance });
    // Such a turn chooses in a pool that is not the chat's: it works on a copy of the chat's choices and saves none.
    const reportChoice = reportPoolRow && sessionEntry ? structuredClone(sessionEntry) : undefined;
    const routingContext = applyOnboardingKickoffRouting(
      {
        agentId: sessionAgentId,
        sessionId: sessionKey ?? sessionId,
        messageChannel,
        surface: runContext.routing?.surface ?? derivedRouting.surface,
        voiceMode: runContext.routing?.voiceMode ?? derivedRouting.voiceMode,
        taskKind: runContext.routing?.taskKind ?? derivedRouting.taskKind,
        jobId: runContext.routing?.jobId ?? derivedRouting.jobId,
        flowId: runContext.routing?.flowId ?? derivedRouting.flowId,
        scope: runContext.routing?.scope ?? derivedRouting.scope,
        // The turn about to pay: an unproven inherited pool on an older child chat is reported from here.
        ...(reportPoolRow
          ? sessionRowRoutingPoolInput(reportPoolRow)
          : sessionRowRoutingPoolInput(sessionEntry, sessionKey ? { sessionKey } : undefined)),
        ...sessionRowAccountInput(sessionEntry),
        ...(sessionProjectId ? { projectId: sessionProjectId } : {}),
        ...(runContext.routing?.account ? { account: runContext.routing.account } : {}),
      },
      opts.inputSystemEntry,
    );
    const route = resolveRoute({ cfg, context: routingContext });
    const effectiveTurnPoolId = route.poolId;
    const effectiveResolvedPool = resolvedPoolOfRoute(route);
    // A job no person watches (Fold), on an account whose terms rule out
    // background use, has no model: it fails with the reason, and never moves
    // to another account. A caller's own model still runs.
    if (
      route.refused &&
      typeof opts.model !== "string" &&
      typeof opts.provider !== "string" &&
      !sessionEntry?.modelOverride
    ) {
      throw new BackgroundUseRefusedError(route.refused.message);
    }
    // A telephone turn (scope "telephony", carried on its routing) takes the
    // model routing resolves, the voice route when the operator set one and
    // otherwise the chat's own, with no pick of its own (operator ruling,
    // 2026-09-05). A rule on the telephony scope is how calls get a faster or
    // cheaper model.
    const voiceRouteOverridesSessionModel = route.voiceSpecific === true;
    // The route's model. With none (no provider connected) the chat's pin or
    // an explicit override may still name one; when nothing does, the turn
    // refuses below, before anything is dispatched. A bare id is read against
    // the route's provider; with no route (empty here) it resolves through the
    // catalogue.
    const routePrimary = route.primary ? normalizeModelRef(route.primary.provider, route.primary.model) : undefined;
    const defaultProvider = routePrimary?.provider ?? "";
    const defaultModel = routePrimary?.model;
    let provider = defaultProvider;
    let model: string | undefined = defaultModel;
    let preDispatchFallbackTransition: ModelFallbackTransition | undefined;
    let wayRoundAlreadyTold = false;
    const hasAllowlist = agentCfg?.models && Object.keys(agentCfg.models).length > 0;
    // A chat started on Auto, or one whose route is an Auto pick, chooses its
    // model and effort before its turn, pinned as Auto's and read below like
    // any other pin (agents/auto-model/ask.ts, which a channel chat's turn
    // calls too). Auto never holds a turn up.
    // Auto asks before the run, outside its turn scope: the turn, read as the run reads it, judges the decision
    // accounts it uses (T-1207).
    const autoTurnFacts = {
      sessionKey,
      poolId: payingPoolIdOf(effectiveResolvedPool),
      inputProvenance: opts.inputProvenance,
      inputSystemEntry: opts.inputSystemEntry,
      inputSystemEntries: opts.inputSystemEntries,
      trigger: "user",
      senderIsOwner: opts.senderIsOwner,
      ownerAuthoritySource: opts.ownerAuthoritySource,
      messageChannel,
      ...(isTelephonyRoutingScope(runContext.routing?.scope) ? { telephonyTurn: true } : {}),
    };
    const autoTurnContext = readTurnUseContextOfRun(autoTurnFacts);
    // Asked only by a refusal below: whether its card may ask for the message again.
    const refusedOwnMessage = () => runAnswersOwnersMessage({ ...autoTurnFacts, teamChat: opts.teamChat });
    const { thinking: autoThinking } =
      !isOnboardingKickoffTurn && autoMayAsk(reportChoice ?? sessionEntry, route)
        ? await runInTurnUseScope(autoTurnContext, () =>
            askAutoBeforeTurn({
              cfg,
              agentDir,
              agentId: sessionAgentId,
              entry: reportChoice ?? sessionEntry,
              sessionKey,
              canPersist: Boolean(sessionStore && sessionKey),
              route,
              routingContext,
              prompt: body,
              callerNamedModel: typeof opts.model === "string" || typeof opts.provider === "string",
              ...(opts.abortSignal ? { signal: opts.abortSignal } : {}),
              persist: async (entry) => {
                if (sessionStore && sessionKey && !reportChoice) {
                  await persistSessionEntry({
                    sessionStore,
                    sessionKey,
                    storePath,
                    entry,
                    generationGuard: sessionGenerationWriteGuard,
                  });
                }
              },
              log,
              autoLog,
            }),
          )
        : {};
    const explicitProviderOverride =
      typeof opts.provider === "string" ? normalizeExplicitOverrideInput(opts.provider, "provider") : undefined;
    const explicitModelOverride =
      typeof opts.model === "string" ? normalizeExplicitOverrideInput(opts.model, "model") : undefined;
    const hasExplicitRunOverride = Boolean(explicitProviderOverride || explicitModelOverride);
    const onlyAccount = opts.storedTurn?.onlyAccount;
    if (onlyAccount && !explicitModelOverride) {
      throw new Error("A turn held to one account has to name its model.");
    }
    if (hasExplicitRunOverride && opts.allowModelOverride !== true) {
      throw new Error("Model override is not authorized for this caller.");
    }
    // A legacy chat starting a turn is upgraded to the current Player One session
    // version, so this turn and its history carry the usage ledger.
    upgradeLegacySessionVersion({ entry: sessionEntry, storePath, sessionKey });
    // The chat's model and account as this run reads them. A run that names its own model reads them from a copy, so
    // what it moves or drops for itself never reaches the chat's row (`agent/run-choice.ts`).
    const savesNoChoice = hasExplicitRunOverride || reportChoice !== undefined;
    const choiceEntry = reportChoice ?? (hasExplicitRunOverride && sessionEntry ? { ...sessionEntry } : sessionEntry);
    // A chat pinned to a superseded model moves to its successor before the pin
    // is read (this entry in memory now, the stored entry off the turn's path).
    // A pin on a per-token key then moves to a subscription serving the same
    // model when the operator's provider order puts that subscription first.
    // While its router's deletion of the picked account isn't confirmed, the turn moves and the saved pick stays: the
    // turn reads its model from a copy of the row.
    const pickMaybeDeleted =
      pendingRouterDropSessionPin(choiceEntry, (id) =>
        Boolean(ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).profiles[id]),
      ) !== undefined;
    const pinEntry = pickMaybeDeleted && choiceEntry ? structuredClone(choiceEntry) : choiceEntry;
    const pinReconcile = reconcileSessionModelPinDetailed({
      entry: pinEntry,
      cfg,
      ...(pickMaybeDeleted ? { persistRepin: false, passOverWaitingPick: true } : {}),
      // Without a store path nothing is written.
      storePath: savesNoChoice || pickMaybeDeleted ? undefined : storePath,
      sessionKey,
      ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
      resolvedPool: effectiveResolvedPool,
    });
    const hasStoredOverride = Boolean(pinEntry?.modelOverride || pinEntry?.providerOverride);
    const shouldApplyStoredOverride = hasStoredOverride && !voiceRouteOverridesSessionModel;
    const needsModelCatalog = hasAllowlist || shouldApplyStoredOverride || hasExplicitRunOverride;
    let allowedModelKeys = new Set<string>();
    let allowedModelCatalog: Awaited<ReturnType<typeof loadModelCatalog>> = [];
    let modelCatalog: Awaited<ReturnType<typeof loadModelCatalog>> | null = null;
    let allowAnyModel = false;
    // The provider arm of run-primary admission (#488): one store read, one
    // canon derivation, consulted by every gate below through one helper.
    const operatorDisabledProviders = readOperatorDisabledProviderIds();
    // The model arm (ruling 25): an ignored model never serves, pinned or not.
    const operatorIgnoredModelKeys = readOperatorIgnoredModelKeys();

    if (needsModelCatalog) {
      modelCatalog = await loadModelCatalog({ config: cfg });
      const allowed = buildAllowedModelSet({
        cfg,
        catalog: modelCatalog,
        defaultProvider,
        defaultModel,
        agentId: sessionAgentId,
      });
      allowedModelKeys = allowed.allowedKeys;
      allowedModelCatalog = allowed.allowedCatalog;
      allowAnyModel = allowed.allowAny ?? false;
    }

    const poolRefused = route.source === "none" && route.poolRefused === true;
    const poolStoreUnreadable = Boolean(
      route.poolStoreUnavailableFenced || (isPoolListFenced(effectiveTurnPoolId) && !isRoutingStoreAvailable()),
    );
    const sessionPinCheckStore = choiceEntry
      ? ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false })
      : undefined;
    // Keep two facts apart: whether the row holds a removed account pin or a missing-extension pin (always
    // computed, blocks automatic erases like allowlist cleanup even on explicit
    // runs), vs whether this turn uses the chat's own pin.
    const rowRemovedPin =
      choiceEntry && sessionPinCheckStore
        ? removedDirectSessionPin(choiceEntry, (id) => Boolean(sessionPinCheckStore.profiles[id]))
        : undefined;
    const rawRowMissingExtPin =
      choiceEntry && sessionPinCheckStore
        ? pinnedAccountMissingExtension(choiceEntry, sessionPinCheckStore)
        : undefined;
    const rowMissingExtPin =
      rawRowMissingExtPin && isOverrideInActivePool(rawRowMissingExtPin.profileId, effectiveTurnPoolId)
        ? rawRowMissingExtPin
        : undefined;
    const rawRowProtectedExtPin =
      choiceEntry && sessionPinCheckStore
        ? pinnedAccountExtensionNotConfirmedInstalled(choiceEntry, sessionPinCheckStore)
        : undefined;
    const rowProtectedExtPin =
      rawRowProtectedExtPin && isOverrideInActivePool(rawRowProtectedExtPin.profileId, effectiveTurnPoolId)
        ? rawRowProtectedExtPin
        : undefined;
    const rowPendingRouterDrop =
      choiceEntry && sessionPinCheckStore
        ? pendingRouterDropSessionPin(choiceEntry, (id) => Boolean(sessionPinCheckStore.profiles[id]))
        : undefined;
    const sessionRemovedPin = !hasExplicitRunOverride && !voiceRouteOverridesSessionModel ? rowRemovedPin : undefined;
    const sessionMissingExtPin =
      !hasExplicitRunOverride && !voiceRouteOverridesSessionModel ? rowMissingExtPin : undefined;
    if (choiceEntry && sessionStore && sessionKey && shouldApplyStoredOverride) {
      const entry = choiceEntry;
      const overrideProvider = choiceEntry.providerOverride?.trim() || defaultProvider;
      const rawOverrideModel = choiceEntry.modelOverride?.trim();
      const overrideModel = rawOverrideModel ? parsePinnedModelOverride(rawOverrideModel).model : undefined;
      const normalizedOverride = overrideModel ? modelRefFor(overrideProvider, overrideModel, cfg) : null;
      if (normalizedOverride) {
        const key = modelKey(normalizedOverride.provider, normalizedOverride.model);
        const stickyRefusal = resolveRunPrimaryRefusal({
          cfg,
          provider: normalizedOverride.provider,
          model: normalizedOverride.model,
          disabledProviders: operatorDisabledProviders,
          ignoredModelKeys: operatorIgnoredModelKeys,
          allowAny: allowAnyModel,
          allowedKeys: allowedModelKeys,
          inCatalog: modelCatalog?.some((entry) => modelKey(entry.provider, entry.id) === key) ?? false,
        });
        if (
          stickyRefusal &&
          !rowRemovedPin &&
          !rowPendingRouterDrop &&
          !rowProtectedExtPin &&
          !poolRefused &&
          !poolStoreUnreadable
        ) {
          // The operator's own pick is being bypassed for this run: they want
          // to SEE that every time it happens (operator ruling, 2026-08-20 --
          // "if i select opus 5 and it's been switched off in the meantime, i
          // expect to see the message"). The run takes the chain's next
          // available candidate (`defaultProvider/defaultModel` is the route's
          // resolved primary after compile drops) or stops there if the chain
          // has none.
          const stickyIntent = stickyRefusal === "provider_switched_off" || stickyRefusal === "model_ignored";
          // Player One AI gone with its plan: not the operator's doing and not a fault. The chat moves to the
          // default with one plain sentence, and the pin is kept so it serves again if the plan comes back.
          const stickyKept =
            stickyIntent || stickyRefusal === "plan_model_gone" || stickyRefusal === "plan_hides_model";
          // Auto chose this model, nobody pinned it: said once, and never as the reader's pin.
          const autoWayRound =
            stickyRefusal === "provider_switched_off" && defaultModel && autoPinOrigin(entry) !== undefined
              ? { from: key, to: modelKey(defaultProvider, defaultModel) }
              : undefined;
          if (autoWayRound && !hasExplicitRunOverride) {
            wayRoundAlreadyTold = wasToldWayRound(entry, autoWayRound.from, autoWayRound.to);
            if (!wayRoundAlreadyTold && !savesNoChoice) {
              Object.assign(entry, wayRoundTold(autoWayRound.from, autoWayRound.to));
              await persistSessionEntry({
                sessionStore,
                sessionKey,
                storePath,
                entry,
                generationGuard: sessionGenerationWriteGuard,
              });
            }
          }
          const stickyDetail = formatDisplacementDetail({
            reason: stickyRefusal,
            from: key,
            ...(defaultModel ? { to: modelKey(defaultProvider, defaultModel) } : {}),
          });
          // With no route default (no provider connected) there is nothing to
          // substitute: the pin is passed over, and with nothing else naming a
          // model the turn refuses below.
          // A run with its own model doesn't clear the pin, so it doesn't announce that either.
          if (defaultModel && (stickyKept || !hasExplicitRunOverride)) {
            // The explainer: the real walk -- the pin passed over, then whatever
            // the default chain itself dropped at compile, then the one serving.
            const stickyTrace: TraceStep[] = [
              { ref: key, outcome: "skipped", reason: stickyRefusal },
              ...routeDroppedTraceSteps(route.dropped),
              { ref: modelKey(defaultProvider, defaultModel), outcome: "served" },
            ];
            preDispatchFallbackTransition = {
              fromProvider: normalizedOverride.provider,
              fromModel: normalizedOverride.model,
              toProvider: defaultProvider,
              toModel: defaultModel,
              reason:
                stickyRefusal === "provider_switched_off"
                  ? "Its provider is switched off"
                  : stickyRefusal === "model_ignored"
                    ? "Ignored by you"
                    : stickyRefusal === "not_allowed"
                      ? "Not allowed for this agent"
                      : stickyRefusal === "plan_model_gone"
                        ? "Player One AI is no longer on this install"
                        : stickyRefusal === "plan_hides_model"
                          ? "Not offered while Player One AI is on this install"
                          : "Not in the model catalogue",
              // Operator intent reads as a calm substitution (#496) with the
              // complete second line canon owns (ruling 25); faults keep the
              // recovery framing.
              ...(stickyIntent ? { cause: "operator_intent" as const } : {}),
              ...(stickyDetail ? { detail: stickyDetail } : {}),
              trace: stickyTrace,
              ...(() => {
                const explained = explainDisplacement({
                  selection: autoWayRound ? "runtime" : "pinned",
                  chosenRef: key,
                  pinKept: stickyKept,
                  steps: stickyTrace,
                  now: Date.now(),
                });
                return { why: explained.why, errors: explained.errors, remedy: explained.remedy };
              })(),
              attempt: 1,
            };
          }
          if (!stickyKept) {
            // Not allowed / not in the catalogue: the pin cannot ever serve
            // here, so it is cleared (today's behaviour).
            const { updated } = applyModelOverrideToSessionEntry({
              entry,
              selection: defaultModel
                ? { provider: defaultProvider, model: defaultModel, isDefault: true }
                : { isDefault: true },
            });
            if (updated && !savesNoChoice) {
              await persistSessionEntry({
                sessionStore,
                sessionKey,
                storePath,
                entry,
                generationGuard: sessionGenerationWriteGuard,
              });
            }
          }
          // A switched-off provider or an ignored model (ruling 25) is a
          // standing operator state that can be flipped back: the pin is
          // operator intent and SURVIVES the outage (disabled is still
          // maintained) -- bypassed for this run, kept in the store, so
          // re-enabling the provider or unignoring the model restores the
          // choice instead of leaving the session on the default with nothing
          // to go back to.
        }
      }
    }

    const storedProviderOverride = pinEntry?.providerOverride?.trim();
    const rawStoredModelOverride = pinEntry?.modelOverride?.trim();
    const parsedStoredModelOverride = rawStoredModelOverride
      ? parsePinnedModelOverride(rawStoredModelOverride)
      : undefined;
    const storedModelOverride = parsedStoredModelOverride?.model;
    const storedPinProfileId = resolveStoredSessionPinProfileId({
      modelOverride: rawStoredModelOverride,
      authProfileOverride: pinEntry?.authProfileOverride,
      authProfileOverrideSource: pinEntry?.authProfileOverrideSource,
      ...(pinEntry?.authProfileOverride
        ? { store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }) }
        : {}),
    });
    // A pin with no provider and no route to read it against resolves through
    // the catalogue; one that names no single model is not applied.
    const normalizedStored =
      storedModelOverride && shouldApplyStoredOverride
        ? modelRefFor(storedProviderOverride || defaultProvider, storedModelOverride, cfg)
        : null;
    let poolStoreUnavailableRefusal: string | undefined;
    if (normalizedStored) {
      const key = modelKey(normalizedStored.provider, normalizedStored.model);
      const storedRefusal = resolveRunPrimaryRefusal({
        cfg,
        provider: normalizedStored.provider,
        model: normalizedStored.model,
        disabledProviders: operatorDisabledProviders,
        ignoredModelKeys: operatorIgnoredModelKeys,
        allowAny: allowAnyModel,
        allowedKeys: allowedModelKeys,
        inCatalog: modelCatalog?.some((entry) => modelKey(entry.provider, entry.id) === key) ?? false,
      });
      const pinStore = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      const storedPinNeedsSignIn = pinnedChoiceNeedsSignIn({
        provider: normalizedStored.provider,
        ...(storedPinProfileId ? { profileId: storedPinProfileId } : {}),
        store: pinStore,
        cfg,
      });
      const pinUse = storedPinOrderUse(pinStore, normalizedStored.provider, isOperatorModelPin(choiceEntry));
      const storedUserPinRemoved = Boolean(sessionRemovedPin);
      const storedUserPinMissingExt = Boolean(sessionMissingExtPin);
      const storedPinOutsideHardPool =
        !storedUserPinRemoved &&
        !storedUserPinMissingExt &&
        !(poolStoreUnreadable && !storedPinNeedsSignIn) &&
        // Its picked account is in the pool and switched off, with no other to ask: the model is refused for that.
        !pickedAccountOffAlone(choiceEntry, pinStore, {
          cfg,
          provider: normalizedStored.provider,
          modelId: normalizedStored.model,
          ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
        }) &&
        isPoolListFenced(effectiveTurnPoolId) &&
        !fixtureProviderPassesPoolFence(normalizedStored.provider, cfg) &&
        !keylessPickRunsInDefaultPool({
          cfg,
          store: pinStore,
          provider: normalizedStored.provider,
          model: normalizedStored.model,
          poolId: effectiveTurnPoolId,
          pick: pinEntry ?? {},
        }) &&
        resolveAuthProfileOrder({
          keepSwitchedOffRouters: true,
          cfg,
          store: pinStore,
          provider: normalizedStored.provider,
          modelId: normalizedStored.model,
          poolId: effectiveTurnPoolId,
          routableFor: "chat",
          ...(pinUse ? { use: pinUse } : {}),
          ...(choiceEntry?.authProfileOverride && choiceEntry.authProfileOverrideSource === "user"
            ? { named: [choiceEntry.authProfileOverride] }
            : {}),
        }).length === 0;
      if (poolStoreUnreadable && !hasExplicitRunOverride && !voiceRouteOverridesSessionModel && storedPinNeedsSignIn) {
        poolStoreUnavailableRefusal = ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL;
      } else if (
        (!storedRefusal ||
          // Nothing to go round to: the pick stays the turn's, which ends with the switch and how to put it back on.
          (storedRefusal === "provider_switched_off" && !model && !hasExplicitRunOverride && !poolRefused) ||
          storedUserPinRemoved ||
          storedUserPinMissingExt) &&
        !storedPinOutsideHardPool
      ) {
        provider = normalizedStored.provider;
        model = normalizedStored.model;
        if (!poolStoreUnreadable && !pickMaybeDeleted && !savesNoChoice) {
          await clearPoolFenceFallback({ entry: sessionEntry, storePath, sessionKey });
        }
      } else if (
        !storedRefusal &&
        !hasExplicitRunOverride &&
        !poolRefused &&
        !poolStoreUnreadable &&
        provider === normalizedStored.provider &&
        model === normalizedStored.model
      ) {
        // The route runs the picked model itself (a local one has no stored account to find): nothing was switched.
        if (!pickMaybeDeleted && !savesNoChoice) {
          await clearPoolFenceFallback({ entry: sessionEntry, storePath, sessionKey });
        }
      } else if (!storedRefusal && model && !hasExplicitRunOverride && !poolRefused && !poolStoreUnreadable) {
        // The pool's account list passes over the pin: the pin stays stored and the turn runs on the route.
        // It is never silent: the transition card on every turn (ruling 24), and the record a channel or
        // API reply carries once (sessions/pin-drop-notice.ts).
        const fenceFallback = buildPoolFenceFallback({
          pinned: normalizedStored,
          route: { provider, model },
          poolName: route.poolName?.trim() || DEFAULT_ACCOUNT_POOL_NAME,
        });
        if (!savesNoChoice) {
          await recordPoolFenceFallback({ entry: sessionEntry, storePath, sessionKey, fallback: fenceFallback });
        }
        const fenceDetail = fenceFallback.reason.trim().replace(/[.\s]+$/u, "");
        preDispatchFallbackTransition ??= {
          fromProvider: normalizedStored.provider,
          fromModel: normalizedStored.model,
          toProvider: provider,
          toModel: model,
          reason: fenceDetail,
          cause: "operator_intent",
          detail: fenceDetail,
          attempt: 1,
        };
      }
    }
    const usesOwnPick = !hasExplicitRunOverride && !voiceRouteOverridesSessionModel;
    const pickPassedOver =
      normalizedStored !== null &&
      usesOwnPick &&
      switchedOffProviderOf({ provider: normalizedStored.provider }) !== undefined &&
      modelKey(provider, model ?? "") !== modelKey(normalizedStored.provider, normalizedStored.model);
    let waitingPickModel: ReturnType<typeof modelRefFor> = null;
    if (pickMaybeDeleted && model && usesOwnPick && !poolRefused) {
      const pickedModel = sessionEntry?.modelOverride?.trim();
      const pinned = pickedModel
        ? modelRefFor(
            sessionEntry?.providerOverride?.trim() || defaultProvider,
            parsePinnedModelOverride(pickedModel).model,
            cfg,
          )
        : null;
      waitingPickModel = pinned;
      const unlisted = buildUnlistedAccountFallback({ ...(pinned ? { pinned } : {}), route: { provider, model } });
      const isNews = await recordPoolFenceFallback({ entry: sessionEntry, storePath, sessionKey, fallback: unlisted });
      if (isNews && pinned && unlisted.pinnedModel !== unlisted.fallbackModel) {
        // Another model answers: the card in the chat says why, once.
        preDispatchFallbackTransition ??= {
          fromProvider: pinned.provider,
          fromModel: pinned.model,
          toProvider: provider,
          toModel: model,
          reason: unlisted.reason,
          detail: `${unlisted.reason.charAt(0).toUpperCase()}${unlisted.reason.slice(1)}`,
          attempt: 1,
        };
      }
    } else if (!pickMaybeDeleted && usesOwnPick && !poolStoreUnreadable && namedUserAccountPinOf(sessionEntry)) {
      // Only with a pick of its own: a thread's record may be about its parent's pick, which this path doesn't read.
      await clearUnlistedAccountFallback({ entry: sessionEntry, storePath, sessionKey });
    }
    // A trusted explicit override is one-run state layered above the resolved
    // route/session selection. Keep the route fallback chain unchanged and do
    // not persist this temporary primary selection into the session.
    const authProfileProvider = provider;
    let explicitPinProfileId: string | undefined;
    if (hasExplicitRunOverride) {
      const parsedExplicitOverride = explicitModelOverride
        ? parsePinnedModelOverride(explicitModelOverride)
        : undefined;
      explicitPinProfileId = parsedExplicitOverride?.profileId;
      const cleanExplicitModel = parsedExplicitOverride?.model;
      // A provider-only override keeps the selected model; with none selected
      // (no route, no pin) there is no model to move to that provider.
      const parsedExplicitRef = cleanExplicitModel
        ? explicitProviderOverride
          ? normalizeModelRef(explicitProviderOverride, cleanExplicitModel)
          : parseModelRef(cleanExplicitModel, provider, cfg)
        : explicitProviderOverride && model
          ? normalizeModelRef(explicitProviderOverride, model)
          : null;
      if (!parsedExplicitRef) {
        throw new Error("Invalid model override.");
      }
      if (onlyAccount && explicitPinProfileId !== onlyAccount.profileId) {
        throw new Error("A turn held to one account has to name that account with its model.");
      }
      // The override arrives raw (the RPC agent/chat.send model, the
      // OpenAI-compat HTTP `model`), so no pass that moves pins, chains and
      // config off a superseded model has seen it. Take the same step here:
      // a superseded model runs on its successor, admitted as the successor.
      // A stored turn held to one account (`onlyAccount`) keeps the exact model its card verified.
      const explicitSuccessor = onlyAccount
        ? undefined
        : curatedSuccessor(parsedExplicitRef.provider, parsedExplicitRef.model);
      const explicitRef = explicitSuccessor
        ? { provider: parsedExplicitRef.provider, model: explicitSuccessor }
        : parsedExplicitRef;
      const explicitKey = modelKey(explicitRef.provider, explicitRef.model);
      const isCatalogModel = modelCatalog?.some((entry) => modelKey(entry.provider, entry.id) === explicitKey);
      const explicitRefusal = resolveRunPrimaryRefusal({
        cfg,
        provider: explicitRef.provider,
        model: explicitRef.model,
        disabledProviders: operatorDisabledProviders,
        ignoredModelKeys: operatorIgnoredModelKeys,
        allowAny: allowAnyModel,
        allowedKeys: allowedModelKeys,
        inCatalog: isCatalogModel ?? false,
        allowCatalogModelOverride: opts.allowCatalogModelOverride === true,
      });
      // A refusal carries its reason out of the selection layer rather than
      // becoming a bare Error: consumers that have to answer "whose fault is
      // this" were guessing, and the HTTP surfaces guessed 500 -- our fault,
      // retry -- for what is a client error nobody should retry (#533).
      if (explicitRefusal) {
        const requestedModel = `${sanitizeForLog(explicitRef.provider)}/${sanitizeForLog(explicitRef.model)}`;
        const message =
          explicitRefusal === "provider_switched_off"
            ? // Operator intent, calm tone, and the remedy by name.
              formatProviderSwitchedOffRefusal(sanitizeForLog(explicitRef.provider), sanitizeForLog(explicitRef.model))
            : explicitRefusal === "model_ignored"
              ? formatModelIgnoredRefusal(sanitizeForLog(explicitRef.provider), sanitizeForLog(explicitRef.model))
              : `Model override "${requestedModel}" is not allowed for agent "${sessionAgentId}".`;
        throw new ModelRefusedError({
          message,
          refusal: explicitRefusal,
          requestedModel,
          agentId: sessionAgentId,
        });
      }
      provider = explicitRef.provider;
      model = explicitRef.model;
    }
    if (
      !poolStoreUnavailableRefusal &&
      poolStoreUnreadable &&
      !hasExplicitRunOverride &&
      !voiceRouteOverridesSessionModel &&
      sessionEntry?.authProfileOverride?.trim() &&
      isNamedAccountPinSource(sessionAccountSource(sessionEntry)) &&
      pinnedChoiceNeedsSignIn({
        profileId: sessionEntry.authProfileOverride.trim(),
        store: sessionPinCheckStore,
        cfg,
      })
    ) {
      poolStoreUnavailableRefusal = ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL;
    }
    if (
      !poolStoreUnavailableRefusal &&
      poolStoreUnreadable &&
      hasExplicitRunOverride &&
      !voiceRouteOverridesSessionModel &&
      pinnedChoiceNeedsSignIn({
        provider,
        ...(explicitPinProfileId ? { profileId: explicitPinProfileId } : {}),
        store: sessionPinCheckStore,
        cfg,
      })
    ) {
      poolStoreUnavailableRefusal = ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL;
    }
    const directPoolRefusal = route.source === "none" && route.poolRefused ? route.reason : poolStoreUnavailableRefusal;
    if (directPoolRefusal) {
      // Whoever ran the command at its own terminal, and the operator on their own voice call, is told why, though the
      // turn's recorded origin isn't the operator's.
      const outside =
        autoTurnContext.outside === true && opts.printReply !== true && opts.callerReadsPoolRefusal !== true;
      if (outside) {
        runtime.error?.(`Agent stopped by pool: ${directPoolRefusal}`);
      }
      throw withRefusalCard(
        new Error(poolRefusalMessageForAudience(directPoolRefusal, outside)),
        outside ? undefined : poolRefusalCard(route, directPoolRefusal, refusedOwnMessage()),
      );
    }
    // Nothing names a model: no route (no provider connected), no usable pin
    // and no explicit override. Refuse here, before anything is dispatched,
    // with the terminal failure's auth arm, naming no provider: the refusal an
    // unconnected turn already reached, without trying a model first.
    if (!model) {
      if (sessionRemovedPin) {
        const removed = formatRemovedPinnedAccountRefusal(sessionRemovedPin.record);
        throw withRefusalCard(
          new FailoverError(removed, {
            reason: "no_usable_account",
            code: REMOVED_ACCOUNT_ERROR_CODE,
            provider: provider || "unknown",
            model: "",
            profileId: sessionRemovedPin.profileId,
          }),
          autoTurnContext.outside === true
            ? undefined
            : refusalCard(
                "Pinned account was removed",
                removed,
                { reason: "picked_account_removed", removedAt: sessionRemovedPin.record.removedAt },
                refusedOwnMessage(),
              ),
        );
      }
      if (sessionMissingExtPin) {
        throw pickedAccountExtensionFailure(sessionMissingExtPin.credential, {
          provider: provider || sessionMissingExtPin.credential.provider || "unknown",
          model: "",
          profileId: sessionMissingExtPin.profileId,
        });
      }
      if (route.source === "none" && (route.poolRefused || route.removedAccountRefused)) {
        throw withRefusalCard(
          new Error(route.reason),
          route.removedAccountRefused && autoTurnContext.outside !== true
            ? refusalCard(
                "The account in your routing was removed",
                route.reason,
                { reason: "route_account_removed" },
                refusedOwnMessage(),
              )
            : undefined,
        );
      }
      if (rowPendingRouterDrop && usesOwnPick) {
        // Whoever ran the command at its own terminal reads the owner's words, as for a pool's refusal above.
        const outside = autoTurnContext.outside && opts.printReply !== true;
        throw unlistedPickFailure({
          store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
          profileId: rowPendingRouterDrop,
          turn: { ...autoTurnContext, outside },
        });
      }
      const emptyPoolReason = poolWithoutChatAccountReason(route);
      if (emptyPoolReason && autoTurnContext.outside === true && opts.printReply !== true) {
        // As for a pool's refusal above: the bare sentence, with no title or link.
        runtime.error?.(`Agent stopped by pool: ${emptyPoolReason}`);
        throw new Error(poolRefusalMessageForAudience(emptyPoolReason, true));
      }
      throw noModelToRunOnFailure(cfg, route, refusedOwnMessage());
    }
    if (
      !preDispatchFallbackTransition &&
      !hasExplicitRunOverride &&
      !shouldApplyStoredOverride &&
      provider === defaultProvider &&
      model === defaultModel
    ) {
      const droppedPrimary = route.dropped?.find((dropped) => dropped.wasPrimary === true);
      // Rendered EVERY turn the chain routes around its primary (operator
      // ruling, 2026-08-20: "it should keep warning at every turn like it does
      // now until you manually change it") -- EXCEPT when the primary was
      // ignored by the operator themselves: on a default selection their own
      // ignore is not news (ruling 25: "we dont need to see ignored models in
      // general (hence ignored)"). Canon decides; nothing here re-derives it.
      if (droppedPrimary && shouldAnnounceDisplacement({ reason: droppedPrimary.reason, selection: "default" })) {
        const requested = parseModelRef(droppedPrimary.ref, undefined, cfg) ?? {
          provider: "",
          model: droppedPrimary.ref,
        };
        const cause = routeDropCause(droppedPrimary.reason);
        const detail = formatDisplacementDetail({
          reason: droppedPrimary.reason,
          from: modelKey(requested.provider, requested.model),
          ...(droppedPrimary.needsOk ? { needsOk: true } : {}),
        });
        // The explainer: every compile drop in chain order, then the serving one.
        const defaultTrace: TraceStep[] = [
          ...routeDroppedTraceSteps(route.dropped),
          { ref: modelKey(provider, model), outcome: "served" },
        ];
        preDispatchFallbackTransition = {
          fromProvider: requested.provider,
          fromModel: requested.model,
          toProvider: provider,
          toModel: model,
          reason: formatRouteDropReason(droppedPrimary.reason, {
            needsOk: droppedPrimary.needsOk === true,
          }),
          ...(cause ? { cause } : {}),
          ...(detail ? { detail } : {}),
          trace: defaultTrace,
          ...(() => {
            const explained = explainDisplacement({
              selection: "default",
              chosenRef: modelKey(requested.provider, requested.model),
              steps: defaultTrace,
              now: Date.now(),
            });
            return { why: explained.why, errors: explained.errors, remedy: explained.remedy };
          })(),
          attempt: 1,
        };
      }
    }
    const explicitRunHitsRemovedPinProvider =
      hasExplicitRunOverride &&
      !explicitPinProfileId &&
      !voiceRouteOverridesSessionModel &&
      Boolean(rowRemovedPin && isProfileIdForProvider(rowRemovedPin.profileId, provider));
    const effectiveRemovedPin = sessionRemovedPin ?? (explicitRunHitsRemovedPinProvider ? rowRemovedPin : undefined);
    const explicitRunHitsMissingExtPinProvider =
      hasExplicitRunOverride &&
      !explicitPinProfileId &&
      !voiceRouteOverridesSessionModel &&
      Boolean(rowMissingExtPin && isProfileIdForProvider(rowMissingExtPin.profileId, provider));
    const effectiveMissingExtPin =
      sessionMissingExtPin ?? (explicitRunHitsMissingExtPinProvider ? rowMissingExtPin : undefined);
    let sessionEntryForRun = choiceEntry;
    let hasRemovedUserPin = Boolean(effectiveRemovedPin);
    let hasMissingExtUserPin = Boolean(effectiveMissingExtPin);
    let hasOffUserPin = false;
    let preserveRemovedPinFromPlacement = Boolean(
      rowRemovedPin || rowPendingRouterDrop || rowProtectedExtPin || poolRefused || poolStoreUnreadable,
    );
    if (choiceEntry) {
      const authProfileId = choiceEntry.authProfileOverride;
      if (authProfileId) {
        const entry = choiceEntry;
        const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
        const profile = store.profiles[authProfileId];
        const isRemovedUserPin =
          !profile &&
          isNamedAccountPinSource(sessionAccountSource(choiceEntry)) &&
          Boolean(removedDirectAccountRecordIfSingleStore(authProfileId, (id) => Boolean(store.profiles[id])));
        const isProtectedExtUserPin =
          Boolean(profile) &&
          isNamedAccountPinSource(sessionAccountSource(choiceEntry)) &&
          isCredentialExtensionNotConfirmedInstalled(profile) &&
          isOverrideInActivePool(authProfileId, effectiveTurnPoolId);
        const isPendingDropUserPin =
          !profile &&
          !isRemovedUserPin &&
          isNamedAccountPinSource(sessionAccountSource(choiceEntry)) &&
          isPendingRouterDropIfSingleStore(authProfileId, (id) => Boolean(store.profiles[id]));
        const omitPinForRun =
          isPendingDropUserPin ||
          voiceRouteOverridesSessionModel ||
          (hasExplicitRunOverride &&
            (Boolean(explicitPinProfileId) || !isProfileIdForProvider(authProfileId, provider)));
        if (isRemovedUserPin || isPendingDropUserPin || isProtectedExtUserPin) {
          preserveRemovedPinFromPlacement = true;
          if (omitPinForRun) {
            // A run with its own model on another provider (or explicitly naming its own
            // account via model@account) omits the pin for this run only and never
            // clears or overwrites the chat's stored row.
            sessionEntryForRun = { ...choiceEntry };
            delete sessionEntryForRun.authProfileOverride;
            delete sessionEntryForRun.authProfileOverrideSource;
            delete sessionEntryForRun.authProfileOverrideCompactionCount;
          } else if (isRemovedUserPin) {
            // Keep the user pin intact when the account has a removal record; the runner
            // and model-fallback layer refuse with account_removed and never walk fallback.
            hasRemovedUserPin = true;
          } else {
            hasMissingExtUserPin = true;
          }
        } else {
          // A picked account that is switched off, with no other to ask, stays the run's, which is refused with its reason.
          // A run with an account or a route of its own leaves the pick out, and the chat keeps it.
          const pickOffAlone =
            pickedAccountOffAlone(choiceEntry, store, {
              cfg,
              provider: authProfileProvider,
              modelId: model,
              ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
            }) === authProfileId;
          hasOffUserPin = pickOffAlone && !omitPinForRun;
          const outsideHardPool =
            !hasOffUserPin &&
            Boolean(profile && profile.provider === authProfileProvider && isPoolListFenced(effectiveTurnPoolId)) &&
            !resolveAuthProfileOrder({
              keepSwitchedOffRouters: true,
              cfg,
              store,
              provider: authProfileProvider,
              modelId: model,
              poolId: effectiveTurnPoolId,
              routableFor: "chat",
              ...(choiceEntry.authProfileOverrideSource === "user" ? { named: [authProfileId] } : {}),
            }).includes(authProfileId);
          if (
            !profile ||
            profile.provider !== authProfileProvider ||
            outsideHardPool ||
            (pickOffAlone && omitPinForRun)
          ) {
            if (
              voiceRouteOverridesSessionModel ||
              savesNoChoice ||
              // The picked model's provider is off for now: its account stays saved with it.
              pickPassedOver ||
              outsideHardPool ||
              poolRefused ||
              poolStoreUnreadable
            ) {
              // The voice route, explicit per-run model, or active/unreadable pool does not permit
              // this sticky auth choice: omit it from this run without clearing the stored pin.
              sessionEntryForRun = { ...choiceEntry };
              delete sessionEntryForRun.authProfileOverride;
              delete sessionEntryForRun.authProfileOverrideSource;
              delete sessionEntryForRun.authProfileOverrideCompactionCount;
            } else if (sessionStore && sessionKey) {
              // In memory first, so the row is written behind the generation guard: a chat reset meanwhile stays reset.
              await clearSessionAuthProfileOverride({
                sessionEntry: entry,
                sessionStore,
                sessionKey,
                agentDir,
                store,
                model: { provider, modelId: model },
              });
              if (!entry.authProfileOverride) {
                await persistSessionEntry({
                  entry,
                  sessionStore,
                  sessionKey,
                  storePath,
                  generationGuard: sessionGenerationWriteGuard,
                });
              }
            }
          }
        }
      }
    }

    // A pick its router doesn't list right now is left out above, so an account that is on for Chat may answer. With only
    // accounts left that are only when picked, it stays the run's, which is refused with its reason. A run with an account
    // of its own, or on a route that names one, asks that one.
    if (
      choiceEntry &&
      rowPendingRouterDrop &&
      !voiceRouteOverridesSessionModel &&
      !(hasExplicitRunOverride ? explicitPinProfileId : route.primaryProfileId) &&
      pickedAccountOffAlone(choiceEntry, ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }), {
        cfg,
        provider,
        modelId: model,
        ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
      }) === rowPendingRouterDrop
    ) {
      sessionEntryForRun = {
        ...choiceEntry,
        authProfileOverride: rowPendingRouterDrop,
        authProfileOverrideSource: "user",
      };
      hasOffUserPin = true;
    }

    // The session's account, by the same rule as the chat path
    // (`settleSessionAccount`): placed at its first run, then kept until it
    // cannot serve (a limit or an error), when it is placed again. A compaction
    // moves nothing on either path, so a chat whose turns arrive by both paths
    // stays on one account and keeps its prompt cache. The placer's choice is
    // written on the row as `auto`; an account named on purpose is left alone;
    // a temporary voice route places nothing. A placed session whose cache has
    // gone cold, on an account past its stop point, may move now for free
    // (part 6), but never while a run is active for the session: its requests
    // keep the cache warm though the row's last turn is old.
    const pinRan = normalizedStored
      ? !hasExplicitRunOverride && provider === normalizedStored.provider && model === normalizedStored.model
      : false;
    const activePinnedProfileId = hasExplicitRunOverride
      ? explicitPinProfileId
      : pinRan
        ? storedPinProfileId
        : undefined;
    // Where the default names an account, nothing is placed below, so a chat on an account that bills per use goes back
    // to its plan here.
    if (
      route.primaryProfileId &&
      !savesNoChoice &&
      !pinRan &&
      !voiceRouteOverridesSessionModel &&
      sessionEntry &&
      sessionStore &&
      sessionKey &&
      !(sessionEntry.sessionId && isEmbeddedPiRunActive(sessionEntry.sessionId, { orWaiting: true })) &&
      returnToPlanAccount({
        entry: sessionEntry,
        cfg,
        store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
        provider: authProfileProvider,
        modelId: model,
        ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
        namedByRoute: route.primaryProfileId,
      })
    ) {
      if (sessionEntryForRun && sessionEntryForRun !== sessionEntry) {
        sessionEntryForRun = {
          ...sessionEntryForRun,
          authProfileOverride: sessionEntry.authProfileOverride,
          authProfileOverrideSource: sessionEntry.authProfileOverrideSource,
          authProfileOverrideCompactionCount: sessionEntry.authProfileOverrideCompactionCount,
        };
      }
      await persistSessionEntry({
        entry: sessionEntry,
        sessionStore,
        sessionKey,
        storePath,
        generationGuard: sessionGenerationWriteGuard,
      });
    }
    // The chat's own account, picked or placed, comes before the one the default names, as for a message in the chat.
    const ownAccount =
      !hasExplicitRunOverride && !pinRan && !voiceRouteOverridesSessionModel
        ? sessionEntryForRun?.authProfileOverride?.trim() || undefined
        : undefined;
    const namedAccounts =
      hasExplicitRunOverride || pinRan || !route.primaryProfileId
        ? undefined
        : routeAccounts({
            cfg,
            store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
            route,
            ...(ownAccount ? { own: ownAccount } : {}),
            ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
          });
    // A voice route's account answers the call alone: the chat's own model stays with the account the chat has.
    const onVoiceRouteAccount = voiceRouteOverridesSessionModel && namedAccounts !== undefined;
    if (namedAccounts && !ownAccount && sessionEntryForRun?.authProfileOverride) {
      // A voice route's own account goes first, whatever account is on the chat's row, which keeps it.
      sessionEntryForRun = { ...sessionEntryForRun };
      delete sessionEntryForRun.authProfileOverride;
      delete sessionEntryForRun.authProfileOverrideSource;
      delete sessionEntryForRun.authProfileOverrideCompactionCount;
    }
    const primaryAllowedProfileIds = (() => {
      if (onlyAccount) {
        return [onlyAccount.profileId];
      }
      if (hasExplicitRunOverride) {
        if (explicitPinProfileId) {
          return resolvePinnedTurnAllowedProfiles({
            store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
            profileId: explicitPinProfileId,
            provider,
            modelId: model,
            ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
          });
        }
        return undefined;
      }
      if (pinRan && storedPinProfileId) {
        return resolvePinnedTurnAllowedProfiles({
          store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
          profileId: storedPinProfileId,
          provider,
          modelId: model,
          ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
        });
      }
      return namedAccounts?.order;
    })();
    /** When the session's cache goes cold, for a turn that may move it: none while a run is active for the session. */
    const coldMoveOf = (entry: SessionEntry) =>
      entry.sessionId && isEmbeddedPiRunActive(entry.sessionId, { orWaiting: true })
        ? {}
        : { coldMove: { cacheColdAt: sessionCacheColdAt({ cfg, entry, agentId: sessionAgentId }) } };
    // The account picked with the model doesn't serve it: another of the pool's answers, placed as for a chat with no
    // pick, and the pick stays saved.
    const pickStandIn =
      pinRan &&
      storedPinProfileId &&
      sessionEntry &&
      sessionStore &&
      sessionKey &&
      !hasRemovedUserPin &&
      !hasMissingExtUserPin &&
      !hasOffUserPin &&
      !preserveRemovedPinFromPlacement &&
      !voiceRouteOverridesSessionModel &&
      !isOnboardingKickoffTurn
        ? placeForUnservingPick(sessionEntry, {
            cfg,
            store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
            provider,
            modelId: model,
            ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
            picked: storedPinProfileId,
            allowed: primaryAllowedProfileIds,
            ...coldMoveOf(sessionEntry),
          })
        : undefined;
    if (pickStandIn && sessionEntry && sessionStore && sessionKey) {
      if (!pickStandIn.onRow) {
        sessionEntryForRun = {
          ...(sessionEntryForRun ?? sessionEntry),
          authProfileOverride: pickStandIn.profileId,
          authProfileOverrideSource: "auto",
          authProfileOverrideCompactionCount: sessionEntry.compactionCount ?? 0,
        };
      } else if (pickStandIn.written) {
        await persistSessionEntry({
          entry: sessionEntry,
          sessionStore,
          sessionKey,
          storePath,
          generationGuard: sessionGenerationWriteGuard,
        });
      }
    }
    /** Whether the stand-in answers for this model of the turn. A fallback model the picked account serves is its own. */
    const standsInFor = (candidateModel: string): boolean =>
      pickStandIn !== undefined &&
      storedPinProfileId !== undefined &&
      pickOnlyLacksModel(storedPinProfileId, {
        cfg,
        store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
        provider,
        modelId: candidateModel,
        ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
      });
    if (
      sessionEntry &&
      !hasRemovedUserPin &&
      !preserveRemovedPinFromPlacement &&
      !voiceRouteOverridesSessionModel &&
      !isOnboardingKickoffTurn &&
      sessionStore &&
      sessionKey &&
      !primaryAllowedProfileIds &&
      !activePinnedProfileId
    ) {
      // A run with its own model is placed by the same rule, on its own copy of the row.
      const placementEntry: SessionEntry =
        savesNoChoice &&
        !(
          reportChoice === undefined &&
          mayKeepFirstAccount({
            saved: sessionEntry,
            run: choiceEntry,
            chatProvider: authProfileProvider,
            runProvider: provider,
          })
        )
          ? { ...choiceEntry, sessionId: sessionEntry.sessionId, updatedAt: sessionEntry.updatedAt }
          : sessionEntry;
      const placedBefore = placementEntry.authProfileOverride?.trim();
      const leftRouter = placedBefore
        ? switchedOffRouterOf(ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }), placedBefore)
        : undefined;
      const placed = settleSessionAccountForTurn({
        entry: placementEntry,
        cfg,
        store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
        provider: authProfileProvider,
        modelId: model,
        ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
        ...coldMoveOf(sessionEntry),
      });
      if (placed) {
        if (sessionEntryForRun && sessionEntryForRun !== sessionEntry) {
          sessionEntryForRun = {
            ...sessionEntryForRun,
            authProfileOverride: placementEntry.authProfileOverride,
            authProfileOverrideSource: placementEntry.authProfileOverrideSource,
            authProfileOverrideCompactionCount: placementEntry.authProfileOverrideCompactionCount,
          };
        }
        if (placementEntry === sessionEntry) {
          if (leftRouter && placed !== placedBefore) {
            noteRouterOffMove(sessionEntry, { router: leftRouter, provider: authProfileProvider, modelId: model });
          }
          await persistSessionEntry({
            entry: sessionEntry,
            sessionStore,
            sessionKey,
            storePath,
            generationGuard: sessionGenerationWriteGuard,
          });
        }
      }
    }

    // One line for the model this turn starts on and what decided it
    // (agents/routing/decision-log.ts): a model the caller named, the chat's
    // pin and who pinned it, a live voice route over the pin, or the route.
    logModelRouteDecision({
      path: "turn",
      ...(sessionKey ? { session: sessionKey } : {}),
      agent: sessionAgentId,
      run: runId,
      model: { provider, model },
      by: hasExplicitRunOverride
        ? "caller"
        : pinRan
          ? "pin"
          : hasStoredOverride && voiceRouteOverridesSessionModel
            ? "voice-route"
            : "route",
      ...(pinRan ? { pinBy: readModelInitiatedBy(sessionEntry?.modelInitiatedBy) ?? "you" } : {}),
      ...(pinRan && pinReconcile.supersededFrom ? { pinFrom: pinReconcile.supersededFrom } : {}),
      route,
      ...(sessionEntryForRun?.authProfileOverride ? { account: sessionEntryForRun.authProfileOverride } : {}),
    });

    // Every attempt asks the one ladder for the model it is about to try
    // (agents/thinking-resolution.ts): a chain entry's level rides with its
    // model, so the primary and the fallback that replaces it may legitimately
    // run at different levels, and a sticky-promoted fallback keeps its level
    // on the next turn because the lookup is by model key. The catalogue is
    // loaded only when no session-level input decides, as before.
    let catalogForThinking = modelCatalog ?? allowedModelCatalog;
    if (!(sessionLevelThinking ?? autoThinking) && (!catalogForThinking || catalogForThinking.length === 0)) {
      modelCatalog = await loadModelCatalog({ config: cfg });
      catalogForThinking = modelCatalog;
    }
    // The model this turn ASKED for, which is not always the one it is about
    // to run. A pin whose provider is not connected (or is switched off,
    // ignored, or outside the agent's allowlist) is passed over BEFORE
    // dispatch and the chain's next candidate takes its place; the chat's own
    // effort level was typed against the pin, so the substitute resolves its
    // own -- exactly what the mid-run walk does for a candidate replacing the
    // primary. Live on tenant-1a2b3c4e 0.3.238: a chat pinned to an unconnected
    // xai/grok-4.6 at `low` served anthropic/claude-opus-5 and ran it at low,
    // while the sibling chat pinned to Opus 5 with no level ran its own
    // default.
    const requestedModel = preDispatchFallbackTransition
      ? {
          provider: preDispatchFallbackTransition.fromProvider,
          model: preDispatchFallbackTransition.fromModel,
        }
      : // The picked model, while another answers because the router doesn't list its account.
        (waitingPickModel ?? { provider, model });
    const thinkingFor = (attemptProvider: string, attemptModel: string, standIn = false) =>
      resolveAttemptThinking({
        cfg,
        provider: attemptProvider,
        model: attemptModel,
        catalog: catalogForThinking,
        route,
        agentId: sessionAgentId,
        once: resolveOnboardingKickoffThinkingOnce({
          inputSystemEntry: opts.inputSystemEntry,
          route,
          provider: attemptProvider,
          model: attemptModel,
          once: thinkOnce,
          explicit: thinkOverride,
        }),
        explicit: thinkOverride,
        session: autoThinking ?? persistedThinking,
        // The chat's own level was pinned against the model the turn asked
        // for; a candidate serving in its place resolves from its own entry
        // and defaults instead (operator, 2026-09-15).
        requestedModel,
        standIn,
        // Nobody named this turn's model: it is what answers for the route's first entry.
        startsOnStandIn: !pinRan && !hasExplicitRunOverride && route.primaryStandsInFor !== undefined,
      });
    const primaryThinking = thinkingFor(provider, model);
    if (primaryThinking.requested !== undefined) {
      // A model that doesn't enumerate the requested level is a HARD error only
      // for an interactive, override-capable caller (the CLI --think flag;
      // operator decision 2026-07-05 to keep erroring there and converge the
      // policy later). Non-interactive ingress (voice, webchat) passes a
      // hardcoded default effort with allowModelOverride:false and must never
      // abort the turn on it — those callers have no user to react to the error,
      // so we clamp and proceed, exactly like the clamp+notice path everywhere
      // else. (Regression fix: the throw had widened from xhigh-only to every
      // out-of-spec level, so e.g. a voice agent pinned to gpt-5.5-pro — whose
      // spec omits "low" — hard-failed every turn.)
      const explicitThink = primaryThinking.source === "once" || primaryThinking.source === "explicit";
      const interactiveOverride = opts.allowModelOverride !== false && !isOnboardingKickoffTurn;
      if (explicitThink && interactiveOverride) {
        throw new Error(
          `Thinking level "${primaryThinking.requested}" is not supported for this model. Available: ${primaryThinking.allowed.join(", ")}.`,
        );
      }
      if (
        !savesNoChoice &&
        sessionEntry &&
        sessionStore &&
        sessionKey &&
        sessionEntry.thinkingLevel === primaryThinking.requested
      ) {
        const entry = sessionEntry;
        entry.thinkingLevel = primaryThinking.level;
        entry.updatedAt = Date.now();
        await persistSessionEntry({
          sessionStore,
          sessionKey,
          storePath,
          entry,
          generationGuard: sessionGenerationWriteGuard,
        });
      }
    }
    if (!sessionFile && sessionStore && sessionKey) {
      const resolvedSessionFile = await resolveSessionTranscriptFile({
        sessionId,
        sessionKey,
        sessionStore,
        storePath,
        sessionEntry,
        agentId: sessionAgentId,
        threadId: opts.threadId,
        expectedSessionId: sessionGenerationWriteGuard.expectedSessionId,
      });
      sessionFile = resolvedSessionFile.sessionFile;
      sessionEntry = resolvedSessionFile.sessionEntry;
    }
    if (!sessionFile) {
      const resolvedSessionFile = await resolveSessionTranscriptFile({
        sessionId,
        sessionKey: sessionKey ?? sessionId,
        sessionEntry,
        agentId: sessionAgentId,
        threadId: opts.threadId,
      });
      sessionFile = resolvedSessionFile.sessionFile;
      sessionEntry = resolvedSessionFile.sessionEntry;
    }
    if (!opts.inputSystemEntry) {
      const entryBeforeReminder = sessionEntry;
      sessionEntry = await runMemoryReminderIfNeeded({
        cfg,
        provider,
        sessionId,
        sessionFile,
        sessionEntry,
        sessionStore,
        sessionKey,
        storePath,
        isSentry: false,
      });
      if (sessionEntryForRun === entryBeforeReminder) {
        sessionEntryForRun = sessionEntry;
      } else if (savesNoChoice && sessionEntry && sessionEntryForRun) {
        sessionEntryForRun = withChoiceOf(sessionEntry, sessionEntryForRun);
      }
    }
    if (passthroughGeneration) {
      await ensurePassthroughGenerationForDispatch({
        sessionKey: passthroughGeneration.sessionKey,
        sessionId,
        sessionAgentId,
        storePath,
        sessionFile,
        sessionEntry: sessionEntry ?? passthroughGeneration.sessionEntry,
      });
    }

    // The session's queued system events (a setting changed by `/fast on`, a
    // model switch, a reaction), drained once, here, inside the session lane
    // and just before the run: the same typed `system-events` entry, from the
    // same drain, that a channel message or a `chat.send` turn gets in
    // `auto-reply/reply/get-reply-run.ts`. Drained, they are gone from the
    // queue, so whichever path runs first carries them and the other finds
    // none. Turns typed in the web chat come through here, and until now
    // they never drained the queue: the model did not hear of the change and
    // the chat drew no line for it.
    const turnOriginClass = resolveSystemEventOriginClass(opts.inputProvenance?.origin);
    // A stored turn takes no new entries: they stay queued for the chat's next one.
    const systemEventsEntry =
      sessionKey && !opts.storedTurn
        ? await drainSystemEventsEntry({
            cfg,
            sessionKey,
            isMainSession:
              sessionEntry?.chatType !== "group" &&
              sessionEntry?.chatType !== "channel" &&
              sessionKey === normalizeMainKey(cfg.session?.mainKey),
            isNewSession,
            originClass: turnOriginClass,
          })
        : undefined;
    // A user_prompt answer this turn cannot verify is noted beside it, warn-only (private-repo/1p/plans/ui-cards/, DECISIONS 37).
    const userPromptNote = checkAgentCommandUserPromptAnswer({
      body,
      opts,
      sessionFile,
      sessionKey,
    });
    const turnEntryList = [systemEventsEntry, userPromptNote].filter((entry): entry is InboundSystemEntry => !!entry);
    const turnSystemEntries: InboundSystemEntry[] | undefined = turnEntryList.length > 0 ? turnEntryList : undefined;

    const pendingStoppedCliTurn = readPendingStoppedCliTurn({
      sessionKey,
      sessionId,
      isBackgroundOrHeartbeat: Boolean(opts.storedTurn),
    });
    const effectiveRequestSystemContext = [requestSystemContext, pendingStoppedCliTurn?.contextText]
      .filter(Boolean)
      .join("\n\n");

    const fallbackPromotionExpectedSelection = captureSessionSelectionSnapshot(sessionEntry);
    let postRunExpectedSelection = fallbackPromotionExpectedSelection;
    const startedAt = Date.now();
    let runStarted = false;
    const markTurnStarted = () => {
      if (!runStarted) {
        runStarted = true;
        if (sessionKey && pendingStoppedCliTurn) {
          clearStoppedCliTurn(sessionKey, pendingStoppedCliTurn.stoppedTurn.stoppedAt);
        }
        opts.onTurnStarted?.();
      }
    };
    let lifecycleEnded = false;

    let result: Awaited<ReturnType<typeof runEmbeddedPiAgent>>;
    let fallbackProvider = provider;
    let fallbackModel = model;
    let turnPersisted = opts.storedTurn !== undefined;
    const terminalError = deferAgentTerminalError(runId);
    const turnWork = watchTurnWorkStarted(runId);
    const reclaimKey =
      opts.sessionInputDispatch && !opts.engramAdmission && !isEngramAgentId(sessionAgentId)
        ? opts.clientMessageId
        : undefined;
    const reclaimRefusedTurn = (reason?: string) =>
      reclaimKey && sessionKey && reason && turnPersisted && !opts.abortSignal?.aborted && !turnWork.started()
        ? reclaimRefused(sessionFile, sessionKey, sessionAgentId, reclaimKey, runId, reason)
        : Promise.resolve(false);
    // `failure` is what ended the turn, given only where the turn never
    // started: a refusal at admission by a draining gateway leaves a queue-held
    // input to the next process instead of writing it (`drain-hold.ts`).
    const ensureFailedTurnPersisted = async (failure?: unknown, persistOpts?: { stopped?: boolean }): Promise<void> => {
      if (turnPersisted || opts.inputSystemEntry) {
        return;
      }
      const isStopped = opts.abortSignal?.aborted === true || persistOpts?.stopped === true;
      await persistFailedUserTurn({
        sessionFile,
        sessionId,
        sessionKey: sessionKey ?? sessionId,
        sessionAgentId,
        playerOneSessionVersion: sessionEntry?.playerOneSessionVersion,
        message: body,
        images: opts.images,
        clientMessageId: opts.clientMessageId,
        uiResponse: opts.uiResponse,
        inputProvenance: opts.inputProvenance,
        teamChat: opts.teamChat,
        idempotencyKey: runId,
        beforeTranscriptWrite: passthroughGeneration ? assertCurrentPassthroughGeneration : undefined,
        failure,
        ...(opts.sessionInputDispatch ? { sessionInputDispatch: true } : {}),
        ...(isStopped ? { stopped: true } : {}),
        ...(turnWork.started() ? { workStarted: true } : {}),
      });
      turnPersisted = true;
    };
    try {
      const spawnedBy = normalizedSpawned.spawnedBy ?? sessionEntry?.spawnedBy;
      // Fallbacks come from the resolved route (runContext/messageChannel were
      // computed alongside it above) -- one centralized resolution path for
      // session overrides, rules, per-chat routes, and the default chain.
      // When a session pin or explicit run override replaced `route.primary`,
      // keep `route.primary` (including `@route.primaryProfileId`) at the head
      // of the fallback chain so its account is never dropped.
      // What follows a model Auto pinned from a rule is that rule's list.
      const pickedByAuto = pinRan ? autoPinOrigin(sessionEntry) : undefined;
      const autoPinFallbacks = namedAccounts
        ? undefined
        : fallbacksOfAutoPin({
            cfg,
            context: routingContext,
            origin: pickedByAuto,
            primaryProvider: provider,
            primaryModel: model,
            primaryAllowedProfileIds,
          });
      const routeFallbacks =
        autoPinFallbacks ??
        (namedAccounts
          ? namedAccounts.next
          : (resolveRouteFallbacksForTurn({
              route,
              primaryProvider: provider,
              primaryModel: model,
              primaryAllowedProfileIds,
            }) ?? route.fallbacks));
      // A chosen first model that runs as a program here, refused for this turn: the owner's list is tried from its
      // start (`withRoutePrimaryAhead`). Read only then; every other turn walks as before, Engram's, a trusted
      // contact's message or question, and a live voice call's first entry included, which no program model carries
      // (`runAgentAttempt`).
      // The pick's accounts are all behind a switched-off router: the owner's list is tried from its start.
      const modelOff =
        pinRan || hasExplicitRunOverride
          ? chatProviderOffFailure({
              cfg,
              store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
              provider,
              model,
              ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
              ...(primaryAllowedProfileIds ? { allowedProfileIds: primaryAllowedProfileIds } : {}),
              ...(sessionEntryForRun?.authProfileOverride && sessionEntryForRun.authProfileOverrideSource === "user"
                ? { named: sessionEntryForRun.authProfileOverride }
                : {}),
            })
          : undefined;
      if (modelOff && hasExplicitRunOverride) {
        throw modelOff;
      }
      const pinIsOff = pinRan && modelOff !== undefined;
      const effectiveFallbacksOverride = onlyAccount
        ? []
        : !autoPinFallbacks && pinIsOff
          ? withRoutePrimaryAhead(routeFallbacks, route, provider, model)
          : !autoPinFallbacks &&
              isCliProvider(provider, cfg) &&
              !isEngramAgentId(sessionAgentId) &&
              opts.inputProvenance?.origin !== "trusted" &&
              !opts.teamChat?.record.toContact &&
              !opts.inputSystemEntry &&
              !cliRunMayStartForTurn({
                turn: cliTurnOfAgentCommand(opts, messageChannel, runContext),
                sessionKey,
                runId,
                agentId: sessionAgentId,
                cfg,
              })
            ? withRoutePrimaryAhead(routeFallbacks, route, provider, model)
            : routeFallbacks;

      // Track whether the failed candidate reached session.prompt(). A
      // post-prompt fallback continues the stored turn; a pre-prompt fallback
      // still has to start the original task.
      let fallbackAttemptIndex = 0;
      const throwIfWithdrawnBeforeStart = () => {
        if (!runStarted && opts.withdrawSignal?.aborted) {
          throw new CommandLaneWithdrawnError(`session:${sessionKey?.trim() || sessionId}`);
        }
      };
      const effectiveRunPoolId = effectiveTurnPoolId;
      let liveRunPoolId = effectiveRunPoolId;
      // A fallback continues only after Pi confirms the actionable input is in
      // SessionManager. Error classes cannot reveal whether prompt submission
      // happened (OAuth refresh can fail before it with the same auth reason).
      const fallbackCompaction = createModelFallbackCompactionController({
        initialProjectedInputTokens: resolveModelFallbackInitialInputTokens(sessionEntryForRun ?? sessionEntry),
        pendingInputTokens: estimateModelFallbackPendingInputTokens(
          requestSystemContext,
          ...(turnSystemEntries?.map((entry) => entry.text) ?? []),
          ...(opts.inputSystemEntries?.map((entry) => entry.text) ??
            (opts.inputSystemEntry ? [opts.inputSystemEntry.text] : [body])),
        ),
        compact: async (candidate) => {
          throwIfWithdrawnBeforeStart();
          // It waits in the session's lane too: after an attempt, the turn has begun.
          if (fallbackAttemptIndex > 0) {
            markTurnStarted();
          }
          return await compactEmbeddedPiSession({
            sessionId,
            runId,
            sessionKey,
            messageChannel,
            agentAccountId: runContext.accountId,
            currentChannelId: runContext.currentChannelId,
            currentThreadTs: runContext.currentThreadTs,
            groupId: runContext.groupId,
            groupChannel: runContext.groupChannel,
            groupSpace: runContext.groupSpace,
            spawnedBy,
            senderIsOwner: opts.senderIsOwner,
            ownerAuthoritySource: opts.ownerAuthoritySource,
            sessionFile,
            currentTokenCount: candidate.persistedInputTokens,
            workspaceDir,
            agentDir,
            config: cfg,
            skillsSnapshot,
            provider: candidate.provider,
            model: candidate.model,
            ...(effectiveResolvedPool.storeUnavailableFenced
              ? { poolId: payingPoolIdOf(effectiveResolvedPool) }
              : liveRunPoolId
                ? { poolId: liveRunPoolId }
                : {}),
            ...(() => {
              const rawAuth = resolveProviderScopedAuthProfile({
                provider: candidate.provider,
                primaryProvider: authProfileProvider,
                authProfileId:
                  pickStandIn && !standsInFor(candidate.model)
                    ? storedPinProfileId
                    : sessionEntryForRun?.authProfileOverride,
                authProfileIdSource: sessionEntryForRun?.authProfileOverrideSource,
              }).authProfileId;
              const allowed = candidate.allowedProfileIds;
              if (allowed !== undefined) {
                return {
                  allowedProfileIds: allowed,
                  ...(candidate.routeAccount ? { routeAccount: candidate.routeAccount } : {}),
                  ...(rawAuth && allowed.includes(rawAuth) ? { authProfileId: rawAuth } : {}),
                };
              }
              return { authProfileId: rawAuth };
            })(),
            ...(candidate.operatorPickedModel ? { operatorPickedModel: true } : {}),
            ...(candidate.pickedAccountId ? { pickedAccountId: candidate.pickedAccountId } : {}),
            thinkLevel: thinkingFor(candidate.provider, candidate.model).level,
            tokenBudget: candidate.contextWindowTokens,
            force: true,
            trigger: "local_player_one",
            lane: opts.lane,
            extraSystemPrompt: opts.extraSystemPrompt,
            abortSignal: opts.abortSignal,
            ...(!runStarted && opts.withdrawSignal ? { withdrawSignal: opts.withdrawSignal } : {}),
            onStarted: markTurnStarted,
            beforeSessionAccess: checksInOrder(
              passthroughGeneration ? assertCurrentPassthroughGeneration : undefined,
              opts.storedTurn?.beforeSummary,
            ),
            allowGatewaySubagentBinding: opts.allowGatewaySubagentBinding,
            ...(savesNoChoice || onVoiceRouteAccount ? { keepSessionAccount: true as const } : {}),
          });
        },
      });
      // What the turn is for the accounts it may use (T-1206), read as the run reads it, so the walk passes over a
      // model whose accounts are all switched off for it; handed to the caller for its own side calls (T-1207).
      const runTurnFacts = {
        sessionKey,
        poolId: payingPoolIdOf(effectiveResolvedPool),
        inputProvenance: opts.inputProvenance,
        inputSystemEntry: opts.inputSystemEntry,
        inputSystemEntries: opts.inputSystemEntries,
        trigger: "user",
        senderIsOwner: opts.senderIsOwner,
        ownerAuthoritySource: opts.ownerAuthoritySource,
        messageChannel,
        ...(isTelephonyRoutingScope(runContext.routing?.scope) ? { telephonyTurn: true } : {}),
      };
      const runTurnContext = readTurnUseContextOfRun(runTurnFacts);
      opts.onTurnUseContext?.(runTurnContext);
      // Only a turn on the recommendation moves to the provider's next model: a pin or a model named for this run stays.
      const followsRecommendation = !pinRan && typeof opts.model !== "string" && typeof opts.provider !== "string";
      // Auto's pin may move too: nobody picked that model.
      const nextRecommendedModel = pickedByAuto
        ? autoModelAfterRefusal({
            cfg,
            context: routingContext,
            poolId: effectiveRunPoolId,
            ref: { provider, model },
            origin: pickedByAuto,
          })
        : followsRecommendation
          ? recommendedModelAfterRefusal({ cfg, context: routingContext, ref: { provider, model } })
          : undefined;
      const chatFastMode = chatFastModeOfTurn({
        entry: sessionEntry,
        pinRan,
        onOtherModel:
          hasExplicitRunOverride ||
          voiceRouteOverridesSessionModel ||
          preDispatchFallbackTransition !== undefined ||
          (!pinRan && route.primaryStandsInFor !== undefined),
      });
      // A run with an account of its own is on that one; a live voice route leaves the chat's pick out.
      const pickedProfileId =
        explicitPinProfileId ??
        (voiceRouteOverridesSessionModel || !choiceEntry
          ? undefined
          : namedUserAccountPinOf(
              withoutAgentNamedAccount(
                choiceEntry,
                () => ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
                { cfg, modelId: model, poolId: effectiveTurnPoolId },
              ),
            ));
      throwIfWithdrawnBeforeStart();
      const fallbackResult = await runWithModelFallback({
        cfg,
        provider,
        model,
        // A sandboxed session's walk names resting accounts by their stand-ins; a check that cannot tell reads as sandboxed.
        ...(sessionSandboxedOrUnknown({ cfg, sessionKey, sessionId }) ? { sandboxed: true } : {}),
        // The chat's own pin rotates through every account that serves it before another model (T-15b94974f8f3).
        ...(pinRan ? { pickedModel: true } : {}),
        ...(pickedByAuto ? { autoPick: { told: toldWayRound(sessionEntry) } } : {}),
        // Only the operator's own pick may use a router connection: never Auto's or an agent's pin.
        ...(pinRan && isOperatorModelPin(sessionEntry)
          ? {
              operatorPickedModel: true,
              chatAccountOf: readChatAccountAt({ config: cfg, sessionKey, agentId: sessionAgentId }),
            }
          : {}),
        ...(primaryAllowedProfileIds ? { primaryAllowedProfileIds } : {}),
        ...(onlyAccount ? { onlyAccount } : {}),
        ...(namedAccounts?.inOrder ? { primaryAllowedInOrder: true } : {}),
        ...(namedAccounts && route.primaryProfileId ? { primaryRouteProfileId: route.primaryProfileId } : {}),
        ...(effectiveRunPoolId ? { poolId: effectiveRunPoolId } : {}),
        resolvePoolId: () => {
          if (reportPoolRow) {
            return liveRunPoolId;
          }
          const refreshed = resolveLiveSessionPoolId({
            storePath,
            sessionKey,
            agentId: sessionAgentId,
            projectId: sessionProjectId,
            fallbackPoolId: liveRunPoolId,
            fallbackEntry: sessionEntryForRun,
          });
          if (!sameActivePoolId(refreshed, liveRunPoolId)) {
            liveRunPoolId = refreshed;
          }
          return refreshed;
        },
        runId,
        agentId: sessionAgentId,
        agentDir,
        includeFallbackTransition: true,
        ...(effectiveRemovedPin
          ? { namedProfileId: effectiveRemovedPin.profileId }
          : effectiveMissingExtPin
            ? { namedProfileId: effectiveMissingExtPin.profileId }
            : sessionEntryForRun?.authProfileOverride &&
                (sessionEntryForRun.authProfileOverrideSource === "user" ||
                  hasRemovedUserPin ||
                  hasMissingExtUserPin ||
                  hasOffUserPin)
              ? { namedProfileId: sessionEntryForRun.authProfileOverride }
              : activePinnedProfileId
                ? { namedProfileId: activePinnedProfileId }
                : {}),
        ...(pickedProfileId ? { pickedProfileId } : {}),
        fallbacksOverride: effectiveFallbacksOverride,
        ...(nextRecommendedModel ? { nextRecommendedModel } : {}),
        // The explainer's trace is the whole turn: what compile already
        // skipped (ignored by you, switched off by you, flagged) leads the
        // runtime walk's own skips and failures.
        priorTrace: routeDroppedTraceSteps(route.dropped),
        turnContext: runTurnContext,
        ownMessage: runAnswersOwnersMessage({ ...runTurnFacts, teamChat: opts.teamChat }),
        // Same decision runAgentAttempt makes per attempt, asked once up front
        // so the chain can drop a candidate that cannot carry this run's tools.
        // Pure function of opts, so the two can never disagree.
        requiresTools: !resolveSystemEntryToolDisable({
          agentId: sessionAgentId,
          lane: opts.lane,
          inputType: opts.inputSystemEntry?.type,
          inputDataKind: opts.inputSystemEntry?.data?.kind,
          admission: opts.engramAdmission,
        }),
        // The image is already on the persisted user turn, so every candidate
        // of this run is offered it -- a continuation resends it from history.
        // Asked once up front, not per attempt, for that reason.
        requiresImageInput: turnCarriesImageInput({ prompt: body, images: opts.images }),
        // Skip fallback candidates whose window can't hold this thread (same
        // guard as the manual /model switch). inputTokens is the thread's
        // accumulated usage; undefined on a fresh session leaves behaviour
        // unchanged.
        sessionInputTokens: fallbackCompaction.getProjectedInputTokens(),
        getProjectedInputTokens: fallbackCompaction.getProjectedInputTokens,
        // oxlint-disable-next-line typescript/unbound-method -- the compaction controller is a closure-backed object literal with no `this`.
        getProjectedInputMeasurement: fallbackCompaction.getProjectedInputMeasurement,
        activeCandidate: resolveSessionActiveModelCandidate(sessionEntryForRun ?? sessionEntry),
        // oxlint-disable-next-line typescript/unbound-method -- the compaction controller is a closure-backed object literal with no `this`.
        beforeUndersizedCandidate: fallbackCompaction.beforeUndersizedCandidate,
        beforeCandidateDispatch: passthroughGeneration ? assertCurrentPassthroughGeneration : undefined,
        // A stored turn's message is in the transcript from the start, which says nothing of this run.
        // Also stop fallback once any embedded tool/output or CLI subprocess has acted (`turnMayHaveActed`).
        turnAlreadyRan: () =>
          opts.storedTurn ? turnMayHaveActed(runId, false) : turnPersisted || turnMayHaveActed(runId, false),
        // An entry of Arc's own is nobody's message to send.
        isMessageHeld: () =>
          opts.inputSystemEntry
            ? undefined
            : opts.storedTurn
              ? false
              : isMessageHeldForNextProcess({ sessionKey, clientMessageId: opts.clientMessageId }),
        run: (providerOverride, modelOverride, runOptions) => {
          // Dev-only: force a rate-limit failover for listed models so the
          // fallback chain can be tested without a live rate limit.
          maybeForceDevRateLimit(providerOverride, modelOverride);
          throwIfWithdrawnBeforeStart();
          const isFirstDispatchedCandidate = fallbackAttemptIndex === 0;
          const isFallbackRetry = runOptions?.fallbackTransition !== undefined || fallbackAttemptIndex > 0;
          // What an earlier attempt did is not known here, so only a turn's first one counts as not begun.
          if (!isFirstDispatchedCandidate) {
            markTurnStarted();
          }
          fallbackAttemptIndex += 1;
          const attemptPoolId = runOptions && "poolId" in runOptions ? runOptions.poolId : liveRunPoolId;
          const poolChangedOnSwitch = !sameActivePoolId(attemptPoolId, effectiveRunPoolId);
          const attemptSessionEntry =
            poolChangedOnSwitch && sessionEntryForRun
              ? {
                  ...sessionEntryForRun,
                  poolId: attemptPoolId,
                  authProfileOverride: undefined,
                  authProfileOverrideSource: undefined,
                }
              : sessionEntryForRun;
          return runAgentAttempt({
            providerOverride,
            modelOverride,
            candidateAbortSignal: runOptions?.signal,
            cfg,
            sessionEntry: attemptSessionEntry,
            sessionId,
            sessionKey,
            sessionAgentId,
            sessionFile,
            workspaceDir,
            body,
            requestSystemContext: effectiveRequestSystemContext,
            ...(turnSystemEntries ? { inboundSystemEntries: turnSystemEntries } : {}),
            requestTimestampMs,
            isOpeningTurn: isNewSession,
            isFallbackRetry,
            resumeFailedTurn: (isFallbackRetry || opts.storedTurn !== undefined) && turnPersisted,
            ...(onlyAccount ? { onlyAccountId: onlyAccount.profileId } : {}),
            onTurnPersisted: () => {
              turnPersisted = true;
            },
            beforeSessionAccess: checksInOrder(
              passthroughGeneration ? assertCurrentPassthroughGeneration : undefined,
              opts.storedTurn?.stillWaits,
            ),
            // oxlint-disable-next-line typescript/unbound-method -- the compaction controller is a closure-backed object literal with no `this`.
            onProviderPromptTokens: fallbackCompaction.observeProviderPromptTokens, // secret-scan-ok -- token callback
            preDispatchFallbackTransition:
              isFirstDispatchedCandidate && !wayRoundAlreadyTold ? preDispatchFallbackTransition : undefined,
            fallbackTransition: runOptions?.fallbackTransition,
            // An agent's mid-turn switch may have set this candidate's effort.
            resolvedThinkLevel:
              runOptions?.thinkLevel ?? thinkingFor(providerOverride, modelOverride, runOptions?.standIn).level,
            fast: fastModeOfAttempt({
              chat: chatFastMode,
              turn: { provider, model },
              provider: providerOverride,
              model: modelOverride,
              fallback:
                runOptions?.fallbackTransition !== undefined || runOptions?.standIn === true || poolChangedOnSwitch,
            }),
            timeoutMs,
            runId,
            opts,
            runContext,
            spawnedBy,
            messageChannel,
            skillsSnapshot,
            resolvedVerboseLevel,
            agentDir,
            authProfileProvider,
            sessionStore,
            storePath,
            sessionGenerationWriteGuard,
            allowTransientCooldownProbe: runOptions?.allowTransientCooldownProbe,
            ...(runOptions?.hasNextCandidate ? { callerHasNextCandidate: true } : {}),
            ...(runOptions?.onModelRefusal ? { onModelRefusal: runOptions.onModelRefusal } : {}),
            callerHasFallbacks: effectiveFallbacksOverride.length > 0,
            ...(runOptions?.allowedProfileIds !== undefined ? { allowedProfileIds: runOptions.allowedProfileIds } : {}),
            ...(runOptions?.allowedInOrder ? { allowedInOrder: true } : {}),
            ...(runOptions?.routeAccount ? { routeAccount: runOptions.routeAccount } : {}),
            ...(runOptions?.pickedAccountId ? { pickedAccountId: runOptions.pickedAccountId } : {}),
            ...(runOptions?.operatorPickedModel ? { operatorPickedModel: true } : {}),
            ...(!poolChangedOnSwitch && activePinnedProfileId && !standsInFor(modelOverride)
              ? { pinnedProfileId: activePinnedProfileId }
              : {}),
            ...(!poolChangedOnSwitch && hasRemovedUserPin ? { hasRemovedUserPin: true } : {}),
            ...(savesNoChoice || onVoiceRouteAccount ? { keepSessionAccount: true as const } : {}),
            ...(attemptPoolId ? { poolId: attemptPoolId } : {}),
            ...(!poolChangedOnSwitch && effectiveResolvedPool.storeUnavailableFenced
              ? { poolStoreUnavailableFenced: true as const }
              : {}),
            ...(!runStarted && opts.withdrawSignal ? { withdrawSignal: opts.withdrawSignal } : {}),
            onRunStarted: markTurnStarted,
            onAgentEvent: (evt) => {
              if (evt.stream === "lifecycle" && evt.data?.phase === "start") {
                markTurnStarted();
              }
              // Track lifecycle end for fallback emission below.
              if (
                evt.stream === "lifecycle" &&
                typeof evt.data?.phase === "string" &&
                (evt.data.phase === "end" || evt.data.phase === "error") &&
                evt.data.fallbackPending !== true
              ) {
                lifecycleEnded = true;
              }
            },
          });
        },
      });
      result = withFallbackCompactions(fallbackResult.result, fallbackCompaction.compactionsBeforeCandidates());
      fallbackProvider = fallbackResult.provider;
      fallbackModel = fallbackResult.model;
      if (pickedByAuto && !savesNoChoice) {
        await settleAutoWayRound({
          entry: sessionEntry,
          storePath,
          sessionKey,
          asked: modelKey(provider, model),
          served: modelKey(fallbackProvider, fallbackModel),
          attempts: fallbackResult.attempts,
        });
      }
      await assertCurrentPassthroughGeneration();
      const resolvedTerminalFailure = !didAgentRunAnswerSuccessfully(result);
      // A model that runs as a program here was refused for this turn, and the model that took over failed with its
      // error as the reply: the caller reads the one neutral sentence instead (`agents/cli-owner-turn.ts`).
      if (resolvedTerminalFailure && cliRunWasRefused(runId)) {
        result = { ...result, payloads: [{ text: OUTSIDE_TURN_NO_ANSWER_MESSAGE, isError: true }] };
      }
      if (terminalError.hasPending()) {
        if (resolvedTerminalFailure) {
          const held = await reclaimRefusedTurn(readAgentRunRefusedBeforeWork(runId)?.reason);
          try {
            await ensureFailedTurnPersisted();
          } catch (persistErr) {
            log.warn(`failed to persist pre-prompt user turn before terminal event: ${String(persistErr)}`);
          }
          lifecycleEnded = terminalError.flush() || lifecycleEnded;
          if (held) {
            return { payloads: [], meta: result.meta };
          }
        } else {
          // A failed candidate recovered under the same runId. Keep its
          // attempt/fallback diagnostics without ending the successful run.
          terminalError.cancel();
        }
      }
      // Sticky fallback promotion. If the run fell back off the selected model
      // because it was durably unavailable (rate limit / overloaded / billing /
      // auth / model_not_found) and a fallback model answered, promote that
      // model to the session selection -- the same write the picker makes for a
      // manual /model switch -- so the next turn starts there instead of
      // re-running the dead chain, and the picker reflects it. A voice-specific
      // route is temporary and must never rewrite the chat's stored selection.
      let fallbackPromoted = false;
      if (
        !voiceRouteOverridesSessionModel &&
        !savesNoChoice &&
        sessionStore &&
        sessionKey &&
        sessionEntry &&
        !resolvedTerminalFailure &&
        (fallbackProvider !== provider || fallbackModel !== model) &&
        shouldPromoteFallback(fallbackResult.attempts)
      ) {
        const promotion = await promoteSessionFallbackModel({
          sessionKey,
          storePath,
          sessionStore,
          agentDir,
          expectedSelection: fallbackPromotionExpectedSelection,
          provider: fallbackProvider,
          model: fallbackModel,
          // The model that failed, so the chat's chip says the fallback chose.
          ...(provider && model ? { failedModel: `${provider}/${model}` } : {}),
          // Only a level typed on THIS turn survives the move.
          turnThinkingLevel: thinkOnce ?? thinkOverride,
        });
        fallbackPromoted = promotion.promoted;
        if (promotion.entry) {
          sessionEntry = promotion.entry;
          if (promotion.promoted) {
            postRunExpectedSelection = captureSessionSelectionSnapshot(promotion.entry);
          }
        }
      }
      // The run recovered on a fallback candidate: emit the "fallback"
      // lifecycle phase so the UI hears about it live -- the picker follows
      // promoted=true (sticky), transient fallbacks render a notice -- and
      // server-chat records the durable "model fell back" entry that stands in
      // for the attempt-level error card the fallbackPending suppression
      // withheld. The auto-reply runner (agent-runner.ts) emits the same
      // event for channel turns; this is the webchat/agent-RPC leg.
      // A turn that started on the provider's next model, because the connection doesn't offer the recommended one,
      // says the same, once per chat: the chat's row remembers what it was told.
      const movedOnTheWay = fallbackProvider !== provider || fallbackModel !== model;
      const notOffered =
        followsRecommendation && !movedOnTheWay && !resolvedTerminalFailure
          ? recommendationNotOffered({ cfg, context: routingContext, ref: { provider, model } })
          : undefined;
      const askedFor = notOffered ?? { provider, model };
      const fallbackAttempts = notOffered ? [notOfferedAttempt(notOffered)] : fallbackResult.attempts;
      const recommendationMoved = fallbackAttempts.some((attempt) => attempt.recommendationMoved);
      const askedRef = `${askedFor.provider}/${askedFor.model}`;
      const servedRef = `${fallbackProvider}/${fallbackModel}`;
      const alreadyTold =
        sessionEntry?.fallbackNoticeSelectedModel === askedRef && sessionEntry.fallbackNoticeActiveModel === servedRef;
      if (
        recommendationMoved &&
        !savesNoChoice &&
        !resolvedTerminalFailure &&
        !alreadyTold &&
        sessionKey &&
        storePath
      ) {
        const told: Partial<SessionEntry> = {
          fallbackNoticeSelectedModel: askedRef,
          fallbackNoticeActiveModel: servedRef,
          fallbackNoticeReason: buildFallbackReasonSummary(fallbackAttempts),
          ...(isInternalMessageChannel(messageChannel)
            ? {}
            : {
                repinNotice: notOfferedNotice({
                  asked: askedFor,
                  served: { provider: fallbackProvider, model: fallbackModel },
                }),
              }),
        };
        // Auto's pin follows the model its provider answered with, so the next turn doesn't ask for the refused one again.
        const movePin = (entry: SessionEntry): boolean =>
          pickedByAuto !== undefined &&
          moveAutoModelPin(entry, askedFor, { provider: fallbackProvider, model: fallbackModel });
        let pickedSince = false;
        await mutateSessionStoreEntry({
          storePath,
          sessionKey,
          mutate: (current) => {
            if (!current) {
              return undefined;
            }
            // Someone picked another model while the turn ran on Auto's: there is nothing to tell the chat now.
            pickedSince = pickedByAuto !== undefined && !isAutoPinOn(current, askedFor);
            if (pickedSince) {
              return current;
            }
            const next = { ...current, ...told };
            movePin(next);
            return next;
          },
        });
        if (sessionEntry && !pickedSince) {
          Object.assign(sessionEntry, told);
          if (movePin(sessionEntry)) {
            postRunExpectedSelection = captureSessionSelectionSnapshot(sessionEntry);
          }
        }
      }
      if (
        !resolvedTerminalFailure &&
        (movedOnTheWay || (notOffered !== undefined && !alreadyTold)) &&
        fallbackAttempts.length > 0
      ) {
        emitAgentEvent({
          runId,
          sessionKey,
          stream: "lifecycle",
          data: {
            phase: "fallback",
            selectedProvider: askedFor.provider,
            selectedModel: askedFor.model,
            activeProvider: fallbackProvider,
            activeModel: fallbackModel,
            promoted: fallbackPromoted,
            reasonSummary: buildFallbackReasonSummary(fallbackAttempts),
            attemptSummaries: buildFallbackAttemptSummaries(fallbackAttempts, {
              chosenRef: askedRef,
              priorTrace: routeDroppedTraceSteps(route.dropped),
            }),
            attempts: fallbackAttempts,
          },
        });
      }
      if (result.meta.stoppedBeforePrompt) {
        // Before the end is told: the input queue reads the message in the transcript as proof of delivery, and a
        // second try under this run id would be answered from the first one's record without running. A write that
        // fails ends the turn as failed, so the queue keeps the message. When the gateway's shutdown stopped it, not a
        // person, a message the queue holds stays there unwritten, and the next process runs it.
        const cutByShutdown = isGatewayDraining() && opts.abortSignal?.aborted !== true;
        await ensureFailedTurnPersisted(cutByShutdown ? new GatewayDrainingError() : undefined, {
          stopped: !cutByShutdown,
        });
      }
      if (!lifecycleEnded) {
        const stopReason = result.meta.stopReason;
        if (stopReason && stopReason !== "end_turn") {
          console.error(`[agent] run ${runId} ended with stopReason=${stopReason}`);
        }
        emitAgentEvent({
          runId,
          stream: "lifecycle",
          data: {
            phase: "end",
            startedAt,
            endedAt: Date.now(),
            aborted: result.meta.aborted ?? false,
            stopReason,
            abortReason: result.meta.abortReason,
          },
        });
      }
    } catch (err) {
      if (
        // An Engram run's admission is spent by its first try.
        !opts.engramAdmission &&
        isTurnGivenBack({
          failure: err,
          started: runStarted,
          stopped: opts.abortSignal?.aborted === true,
          withdrawnForOperator: opts.withdrawSignal?.aborted === true,
          sessionKey,
          clientMessageId: opts.clientMessageId,
        })
      ) {
        // Nothing is written and no end is told: the same run comes again from the queue.
        throw new TurnGivenBackError(err);
      }
      if (!passthroughGenerationInvalidated) {
        const errReason = isModelFallbackFailureError(err) ? err.presentation.reason : undefined;
        const ok = !errReason || (errReason !== "unknown" && OUTAGE_FAILOVER_REASONS.has(errReason));
        await reclaimRefusedTurn(ok ? readAgentRunRefusedBeforeWork(runId)?.reason : undefined);
        try {
          await assertCurrentPassthroughGeneration();
          await ensureFailedTurnPersisted(err);
        } catch (persistErr) {
          log.warn(`failed to persist pre-prompt user turn before terminal event: ${String(persistErr)}`);
        }
      }
      const emittedDeferredError = passthroughGenerationInvalidated
        ? (terminalError.cancel(), false)
        : terminalError.flush();
      if (!passthroughGenerationInvalidated && !emittedDeferredError && !lifecycleEnded) {
        const nowEnded = Date.now();
        const cooldownResetAt = isModelFallbackFailureError(err)
          ? resolveCooldownWaitResetAt(err, nowEnded)
          : undefined;
        emitAgentEvent({
          runId,
          stream: "lifecycle",
          data: storedTurnEndsUnsent(opts, err)
            ? { phase: "end", startedAt, endedAt: nowEnded }
            : {
                phase: "error",
                startedAt,
                endedAt: nowEnded,
                error: isModelFallbackFailureError(err)
                  ? formatTerminalModelFailureForUser(err)
                  : isCommandLaneCancelled(err)
                    ? CANCELLED_TURN_MESSAGE
                    : String(err),
                ...(isModelFallbackFailureError(err) ? { modelFailure: serializeTerminalModelFailure(err) } : {}),
                ...(cooldownResetAt !== undefined ? { cooldownResetAt } : {}),
              },
        });
      }
      throw err;
    } finally {
      turnWork.release();
      terminalError.cancel();
    }

    // Update token+model fields in the session store (a superseded CLI turn
    // already persisted its session id and abortedLastRun before releasing).
    const supersededCliTurn =
      isCliProvider(fallbackProvider, cfg) && result.meta.aborted === true && result.meta.abortReason === "superseded";
    if (sessionStore && sessionKey && !supersededCliTurn) {
      const incrementMemoryReminderReply =
        !opts.inputSystemEntry &&
        didAgentRunAnswerSuccessfully(result) &&
        shouldTrackMemoryReminderReplies({
          cfg,
          provider: fallbackProvider,
          isSentry: false,
        });
      await updateSessionStoreAfterAgentRun({
        cfg,
        contextTokensCap: agentCfg?.contextTokens,
        sessionId,
        sessionKey,
        storePath,
        sessionStore,
        expectedSelection: postRunExpectedSelection,
        defaultProvider: provider,
        defaultModel: model,
        fallbackProvider,
        fallbackModel,
        result,
        incrementMemoryReminderReply,
        senderIsOwner: opts.senderIsOwner,
        ownerAuthoritySource: opts.ownerAuthoritySource,
      });
    }

    const payloads = result.payloads ?? [];
    return await deliverAgentCommandResult({
      cfg,
      deps,
      runtime,
      opts,
      outboundSession,
      sessionEntry,
      result,
      payloads,
      storePath,
      sessionKey,
    });
  } finally {
    if (runId !== sessionId) {
      clearOperatorAnswerRunGate(runId); // Several turns can share the session id, so it is not one turn's to clear.
    }
    clearAgentRunContext(runId);
  }
}

async function agentCommandInternal(
  opts: AgentCommandOpts & { senderIsOwner: boolean },
  runtime: RuntimeEnv = defaultRuntime,
  deps: CliDeps = createDefaultDeps(),
) {
  const requestedAgentId = opts.agentId
    ? normalizeAgentId(opts.agentId)
    : opts.sessionKey
      ? resolveAgentIdFromSessionKey(opts.sessionKey)
      : undefined;
  if (opts.lane?.trim() === "engram" && !isEngramAgentId(requestedAgentId)) {
    throw new Error("The Engram execution lane is reserved for coordinator-admitted Engram runs.");
  }
  return await withEngramRunAdmission(
    {
      agentId: requestedAgentId,
      sessionKey: opts.sessionKey,
      capability: opts.engramAdmission,
    },
    () => agentCommandInternalAdmitted(opts, runtime, deps),
  );
}

export async function agentCommand(
  opts: AgentCommandOpts,
  runtime: RuntimeEnv = defaultRuntime,
  deps: CliDeps = createDefaultDeps(),
) {
  return await agentCommandInternal(
    {
      ...opts,
      // agentCommand is the trusted-operator entrypoint used by CLI/local flows.
      // Ingress callers must opt into owner semantics explicitly via
      // agentCommandFromIngress so network-facing paths cannot inherit this default by accident.
      senderIsOwner: opts.senderIsOwner ?? true,
      // Local/CLI callers are trusted by default for one-run model overrides.
      allowModelOverride: opts.allowModelOverride ?? true,
    },
    runtime,
    deps,
  );
}

export async function agentCommandFromIngress(
  opts: AgentCommandIngressOpts,
  runtime: RuntimeEnv = defaultRuntime,
  deps: CliDeps = createDefaultDeps(),
) {
  if (typeof opts.senderIsOwner !== "boolean") {
    // HTTP/WS ingress must declare the trust level explicitly at the boundary.
    // This keeps network-facing callers from silently picking up the local trusted default.
    throw new Error("senderIsOwner must be explicitly set for ingress agent runs.");
  }
  if (typeof opts.allowModelOverride !== "boolean") {
    throw new Error("allowModelOverride must be explicitly set for ingress agent runs.");
  }
  return await agentCommandInternal(
    {
      ...opts,
      senderIsOwner: opts.senderIsOwner,
      allowModelOverride: opts.allowModelOverride,
      // Ingress runs inside the gateway, whose stdout is the tenant log: never print a reply there.
      printReply: false,
    },
    runtime,
    deps,
  );
}
